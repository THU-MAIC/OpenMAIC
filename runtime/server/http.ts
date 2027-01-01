/**
 * The HTTP transport: a Node `http` server that authenticates every request,
 * routes it by the contract's operation table and hands it to a handler.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  AUDIO_BODY_BYTES,
  operations,
  PRINCIPAL_HEADER,
  type ErrorBody,
  type OperationDefinition,
} from '@/runtime/contract';
import type { RuntimeCredentials } from '@/runtime/extensions';
import { createLogger } from '@/lib/logger';
import { httpCloseGraceMs } from '@/lib/server/request-drain';
import { serviceCallRefusal } from '@/lib/server/service-calls/refusal';
import { withServiceCaller } from '@/lib/server/service-calls/scope';

import { authenticate, type Authenticator } from './auth';
import { BodyBudget } from './body-budget';
import { readBearer } from './credentials';
import type { ErrorResult, HandlerTable, OperationHandler, RuntimeRequestContext } from './handler';
import { readBody, readCursor, readIdempotencyKey, readQuery } from './request';
import { matchRoute } from './router';
import { sendSse } from './sse';

const log = createLogger('Runtime');

/**
 * The recordings this process holds at once, from before a body is read until
 * its handler is done: four of the largest, and hundreds of the usual ones.
 */
const RECORDING_BUDGET_BYTES = 4 * AUDIO_BODY_BYTES;

function headersOf(req: IncomingMessage): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    // A repeated credential or principal header is ambiguous: treat it as absent.
    headers[name] = Array.isArray(value) ? undefined : value;
  }
  return headers;
}

/** The headers a handler sees: without what authenticated the request. */
function withoutCredentials(headers: Record<string, string | undefined>) {
  const {
    authorization: _authorization,
    'proxy-authorization': _proxyAuthorization,
    [PRINCIPAL_HEADER]: _principal,
    ...rest
  } = headers;
  return rest;
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: ErrorResult['headers'] = {},
) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    // First: a host's refusal may add headers, not replace these.
    ...extra,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: ErrorResult['headers'],
) {
  send(res, status, { error: { code, message } } satisfies ErrorBody, extra);
}

function sendRefusal(res: ServerResponse, { status, error, headers }: ErrorResult) {
  const { code, message, reason, messageKey } = error;
  send(res, status, { error: { code, message, reason, messageKey } } satisfies ErrorBody, headers);
}

export interface RuntimeHttpOptions {
  readonly authenticator: Authenticator;
  readonly handlers: HandlerTable;
}

/**
 * `streams` holds the open streams: aborting one ends it. One that opens while
 * the runtime is `stopping` ends at once.
 */
export function createRuntimeRequestListener(
  { authenticator, handlers }: RuntimeHttpOptions,
  streams = new Set<AbortController>(),
  stopping = () => false,
) {
  const recordings = new BodyBudget(RECORDING_BUDGET_BYTES);
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const abort = new AbortController();
    const { signal } = abort;
    res.once('close', () => {
      streams.delete(abort);
      abort.abort();
    });
    let release: (() => void) | undefined;
    try {
      const headers = headersOf(req);
      const credentials: RuntimeCredentials = {
        bearer: readBearer(headers.authorization),
        headers,
      };
      // Before routing, so an unauthenticated caller learns nothing, not even
      // which paths exist.
      const auth = await authenticate(authenticator, credentials);
      if (!auth.ok) {
        log.debug(`Refused ${req.method} ${req.url}: ${auth.reason}`);
        sendError(res, 401, 'UNAUTHENTICATED', 'Authentication required', {
          'www-authenticate': 'Bearer',
        });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://runtime.invalid');
      const route = matchRoute(req.method ?? 'GET', url.pathname);
      if (route.kind === 'not-found') {
        sendError(res, 404, 'NOT_FOUND', 'Not found');
        return;
      }
      if (route.kind === 'method-not-allowed') {
        sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', {
          allow: route.allow.join(', '),
        });
        return;
      }
      const handler = handlers[route.operationId] as OperationHandler<typeof route.operationId>;
      if (!handler) {
        sendError(res, 501, 'NOT_IMPLEMENTED', 'This runtime does not serve this operation yet');
        return;
      }
      const operation: OperationDefinition = operations[route.operationId];
      const key = readIdempotencyKey(headers, operation);
      if ('refusal' in key) return sendRefusal(res, key.refusal);
      const cursor = readCursor(headers, url.searchParams, operation);
      if ('refusal' in cursor) return sendRefusal(res, cursor.refusal);
      const query = readQuery(url.searchParams, operation);
      if ('refusal' in query) return sendRefusal(res, query.refusal);
      if ((operation.maxBodyBytes ?? 0) >= AUDIO_BODY_BYTES) {
        // A body over the limit is refused unread.
        const length = Number(headers['content-length'] ?? AUDIO_BODY_BYTES);
        if (length <= AUDIO_BODY_BYTES) release = await recordings.hold(length, signal);
      }
      const body = await readBody(req, operation);
      if ('refusal' in body) return sendRefusal(res, body.refusal);
      // The service calls the operation makes while it answers are the caller's.
      await withServiceCaller({ ownerId: auth.caller.principal.ownerId }, async () => {
        const result = await handler({
          caller: auth.caller,
          params: route.params,
          body: body.value,
          query: query.value,
          idempotencyKey: key.value,
          afterSeq: cursor.value,
          headers: withoutCredentials(headers),
          signal,
        } as RuntimeRequestContext<typeof route.operationId>);
        if (result.kind === 'error') return sendRefusal(res, result);
        if (result.kind === 'json') return send(res, result.status, result.body);
        if (result.kind === 'bytes') {
          const { bytes, headers } = result;
          res.statusCode = result.status ?? 200;
          res.setHeaders(headers);
          if (bytes instanceof Uint8Array) return void res.end(bytes);
          // Without a buffer of its own, which would hold several pieces.
          await pipeline(Readable.from(bytes, { objectMode: false, highWaterMark: 1 }), res);
          return;
        }
        streams.add(abort);
        if (stopping()) abort.abort();
        await sendSse(res, result.frames, signal);
      });
    } catch (error) {
      // The caller went away: nobody is left to answer.
      if (signal.aborted) return void res.destroy();
      const refusal = serviceCallRefusal(error);
      if (refusal && !res.headersSent) {
        const { status, code, message, headers } = refusal;
        return sendError(res, status, code, message, Object.fromEntries(headers));
      }
      log.error(`${req.method} ${req.url} failed:`, error);
      if (res.headersSent) {
        res.destroy();
      } else {
        sendError(res, 500, 'INTERNAL_ERROR', 'Internal error');
      }
    } finally {
      release?.();
    }
  };
}

/**
 * Node's default is 16 KiB for a browser's whole request. The web server
 * forwards a start with the browser's headers and adds its key and principal.
 */
const MAX_HEADER_BYTES = 32 * 1024;

/**
 * Stop listening: the open streams end (their clients see the end of the
 * stream and reconnect with their cursor), other answers get `graceMs` to
 * finish, and what is left is cut: a caller that lost its connection sends the
 * request again, one that got an error would not.
 */
function closeListener(
  server: Server,
  streams: ReadonlySet<AbortController>,
  answers: ReadonlySet<ServerResponse>,
  graceMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    const cut = setTimeout(() => server.closeAllConnections(), graceMs);
    server.close(() => {
      clearTimeout(cut);
      resolve();
    });
    for (const stream of streams) stream.abort();
    // A connection kept for a next request would hold the listener for seconds.
    for (const answer of answers) answer.shouldKeepAlive = false;
    server.closeIdleConnections();
  });
}

export interface RuntimeListener {
  readonly server: Server;
  readonly address: AddressInfo;
  /** `graceMs`: how long open requests may finish; by default as long as the web server's. */
  close(graceMs?: number): Promise<void>;
}

/** Listen and resolve once bound; rejects when the address cannot be bound. */
export function listen(
  options: RuntimeHttpOptions,
  host: string,
  port: number,
): Promise<RuntimeListener> {
  const streams = new Set<AbortController>();
  const answers = new Set<ServerResponse>();
  const listener = createRuntimeRequestListener(options, streams, () => !server.listening);
  const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    answers.add(res);
    res.once('close', () => answers.delete(res));
    if (!server.listening) res.shouldKeepAlive = false;
    void listener(req, res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port }, () => {
      server.off('error', reject);
      resolve({
        server,
        address: server.address() as AddressInfo,
        close: (graceMs = httpCloseGraceMs()) => closeListener(server, streams, answers, graceMs),
      });
    });
  });
}
