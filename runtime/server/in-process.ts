/**
 * The contract's operations answered as a `Response`, for the listener that
 * serves browsers (`./gateway.ts`): the same operations as `./http.ts`,
 * without a second HTTP request.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { ErrorBody, OperationId } from '@/runtime/contract';
import { operationUrl, OPERATIONS } from '@/runtime/contract/generated/sdk';
import { createLogger } from '@/lib/logger';
import { jsonResponse } from '@/lib/server/http';
import { operationHeaders, type CallRuntime } from '@/lib/server/runtime-forward/forward';
import { serviceCallRefusal } from '@/lib/server/service-calls/refusal';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

import { authenticate, type Authenticator } from './auth';
import { readBearer } from './credentials';
import type { HandlerResult, HandlerTable } from './handler';
import { withoutCredentials } from './http';
import { createOperationRunner, type OperationRequest } from './operation';
import { readCappedStream } from './request';
import { sseBody } from './sse';

const log = createLogger('Runtime');

function answerJson(status: number, body: unknown, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  // A host's refusal may add headers, not describe this body.
  for (const name of ['content-length', 'content-encoding', 'content-type']) headers.delete(name);
  headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  return jsonResponse(body, { status, headers });
}

export function answerError(
  status: number,
  error: ErrorBody['error'],
  extra?: HeadersInit,
): Response {
  return answerJson(status, { error } satisfies ErrorBody, extra);
}

/** A large file in pieces: the next one is read only when it can be sent. */
function bytesBody(bytes: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const inScope = AsyncLocalStorage.snapshot();
  const iterator = bytes[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await inScope(() => iterator.next());
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel() {
        await inScope(() => iterator.return?.());
      },
    },
    { highWaterMark: 0 },
  );
}

function headersInit(headers: Readonly<Record<string, string | string[]>> = {}): Headers {
  const all = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    for (const one of [value].flat()) all.append(name, one);
  }
  return all;
}

export interface InProcessRuntime {
  /** `/v1/*`: a client with a credential of its own. */
  answer(request: Request): Promise<Response>;
  /** An operation for an owner this process resolved. */
  readonly call: CallRuntime;
}

/** `streams` and `stopping` are the listener's: see `createRuntimeRequestListener()`. */
export function createInProcessRuntime(
  {
    authenticator,
    handlers,
    recordingReadMs,
  }: { authenticator: Authenticator; handlers: HandlerTable; recordingReadMs?: number },
  streams: Set<AbortController>,
  stopping: () => boolean,
): InProcessRuntime {
  const run = createOperationRunner(handlers, recordingReadMs);

  async function perform(request: OperationRequest): Promise<Response> {
    const abort = new AbortController();
    const signal = AbortSignal.any([request.signal, abort.signal]);
    try {
      return await run({ ...request, signal }, (result: HandlerResult<OperationId>) => {
        if (result.kind === 'error') {
          const { code, message, reason, messageKey } = result.error;
          const error = { code, message, reason, messageKey };
          return answerError(result.status, error, headersInit(result.headers));
        }
        if (result.kind === 'json') return answerJson(result.status, result.body);
        if (result.kind === 'bytes') {
          const { bytes, headers, status = 200 } = result;
          const body = bytes instanceof Uint8Array ? new Uint8Array(bytes) : bytesBody(bytes);
          return new Response(body, { status, headers });
        }
        if (stopping()) abort.abort();
        if (!signal.aborted) {
          streams.add(abort);
          signal.addEventListener('abort', () => streams.delete(abort), { once: true });
        }
        return new Response(
          sseBody(result.frames, signal, () => abort.abort()),
          {
            headers: {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache, no-transform',
              'x-accel-buffering': 'no',
              'x-content-type-options': 'nosniff',
            },
          },
        );
      });
    } catch (error) {
      // The caller went away: nobody is left to read this.
      if (request.signal.aborted) return new Response(null, { status: 499 });
      const refusal = serviceCallRefusal(error);
      if (refusal) {
        const { status, code, message, headers } = refusal;
        return answerError(status, { code: code as ErrorBody['error']['code'], message }, headers);
      }
      log.error(`${request.method} ${request.pathname} failed:`, error);
      return answerError(500, { code: 'INTERNAL_ERROR', message: 'Internal error' });
    }
  }

  return {
    async answer(request) {
      const headers = Object.fromEntries(request.headers);
      const auth = await authenticate(authenticator, {
        bearer: readBearer(headers.authorization),
        headers,
      });
      const { pathname, searchParams } = new URL(request.url);
      if (!auth.ok) {
        log.debug(`Refused ${request.method} ${pathname}: ${auth.reason}`);
        return answerError(
          401,
          { code: 'UNAUTHENTICATED', message: 'Authentication required' },
          { 'www-authenticate': 'Bearer' },
        );
      }
      return perform({
        method: request.method,
        pathname,
        searchParams,
        caller: auth.caller,
        headers: withoutCredentials(headers),
        readBytes: (maxBytes, deadline) => readCappedStream(request, maxBytes, deadline),
        signal: request.signal,
      });
    },

    async call(call) {
      const { pathname, searchParams } = new URL(
        operationUrl('http://runtime.invalid', call.operationId, call.input),
      );
      const { ownerId, kind, roles, assurance } = call.principal;
      const principal: OwnerPrincipal = {
        ownerId,
        kind,
        roles: new Set(roles),
        assurance,
        channel: 'runtime-service',
      };
      const headers = operationHeaders(call);
      // What a recording reserves before it is read.
      const length = call.caller?.get('content-length');
      if (length) headers.set('content-length', length);
      return perform({
        method: OPERATIONS[call.operationId].method,
        pathname,
        searchParams,
        caller: { principal, channel: 'service' },
        headers: withoutCredentials(Object.fromEntries(headers)),
        readBytes: call.readBytes ?? (async () => Buffer.alloc(0)),
        signal: call.signal ?? new AbortController().signal,
      });
    },
  };
}
