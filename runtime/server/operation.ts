/**
 * Runs one operation of the contract for a caller that is already known: the
 * same checks and scope however the request arrived, over the listener
 * (`./http.ts`) or from this process (`./in-process.ts`).
 */
import {
  AUDIO_BODY_BYTES,
  operations,
  type OperationDefinition,
  type OperationId,
} from '@/runtime/contract';
import { withServiceCaller } from '@/lib/server/service-calls/scope';

import type { AuthenticatedCaller } from './auth';
import { BodyBudget } from './body-budget';
import {
  refuse,
  type HandlerResult,
  type HandlerTable,
  type OperationHandler,
  type RuntimeRequestContext,
} from './handler';
import { readBody, readCursor, readIdempotencyKey, readQuery, type ReadBytes } from './request';
import { matchRoute } from './router';

/**
 * The recordings this process holds at once, from before a body is read until
 * its handler is done: four of the largest, and hundreds of the usual ones.
 */
const RECORDING_BUDGET_BYTES = 4 * AUDIO_BODY_BYTES;

export interface OperationRequest {
  readonly method: string;
  /** Of the contract: `/v1/…`. */
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly caller: AuthenticatedCaller;
  /** Lower-case names, without credentials. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly readBytes: ReadBytes;
  readonly signal: AbortSignal;
}

/** `answer` runs in the scope of the caller, so a stream's frames have to be read from it. */
export type RunOperation = <T>(
  request: OperationRequest,
  answer: (result: HandlerResult<OperationId>) => T | Promise<T>,
) => Promise<T>;

export function createOperationRunner(
  handlers: HandlerTable,
  recordingReadMs = 300_000,
): RunOperation {
  const recordings = new BodyBudget(RECORDING_BUDGET_BYTES);
  return async (request, answer) => {
    const { method, pathname, searchParams, caller, headers, readBytes, signal } = request;
    const route = matchRoute(method, pathname);
    if (route.kind === 'not-found') return answer(refuse(404, 'NOT_FOUND', 'Not found'));
    if (route.kind === 'method-not-allowed') {
      const allow = route.allow.join(', ');
      return answer(refuse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow }));
    }
    const handler = handlers[route.operationId] as OperationHandler<typeof route.operationId>;
    if (!handler) {
      return answer(
        refuse(501, 'NOT_IMPLEMENTED', 'This runtime does not serve this operation yet'),
      );
    }
    const operation: OperationDefinition = operations[route.operationId];
    const key = readIdempotencyKey(headers, operation);
    if ('refusal' in key) return answer(key.refusal);
    const cursor = readCursor(headers, searchParams, operation);
    if ('refusal' in cursor) return answer(cursor.refusal);
    const query = readQuery(searchParams, operation);
    if ('refusal' in query) return answer(query.refusal);
    let release: (() => void) | undefined;
    try {
      if ((operation.maxBodyBytes ?? 0) >= AUDIO_BODY_BYTES) {
        // A body over the limit is refused unread.
        const length = Number(headers['content-length'] ?? AUDIO_BODY_BYTES);
        if (length <= AUDIO_BODY_BYTES) release = await recordings.hold(length, signal);
      }
      // Start only after admission. Progress resets the idle timeout, never this one.
      const deadline = release ? new AbortController() : undefined;
      const timer =
        deadline &&
        setTimeout(
          () => deadline.abort(new DOMException('Recording read timed out', 'TimeoutError')),
          recordingReadMs,
        ).unref();
      const body = await readBody(readBytes, operation, deadline?.signal).finally(() =>
        clearTimeout(timer),
      );
      if ('refusal' in body) return await answer(body.refusal);
      // The service calls the operation makes while it answers are the caller's.
      return await withServiceCaller({ ownerId: caller.principal.ownerId }, async () =>
        answer(
          (await handler({
            caller,
            params: route.params,
            body: body.value,
            query: query.value,
            idempotencyKey: key.value,
            afterSeq: cursor.value,
            headers,
            signal,
          } as RuntimeRequestContext<typeof route.operationId>)) as HandlerResult<OperationId>,
        ),
      );
    } finally {
      release?.();
    }
  };
}
