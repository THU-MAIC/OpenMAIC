/**
 * What a handler sees and answers, independent of the transport: the HTTP
 * listener (`./http.ts`) adapts Node requests to this, and another transport
 * can do the same without touching a handler.
 */
import type { Static, TSchema } from 'typebox';

import type {
  ErrorBody,
  ErrorCode,
  HostErrorCode,
  OperationId,
  operations,
} from '@/runtime/contract';

import type { AuthenticatedCaller } from './auth';

type Operation<Id extends OperationId> = (typeof operations)[Id];

export interface RuntimeRequestContext<Id extends OperationId = OperationId> {
  readonly caller: AuthenticatedCaller;
  /** Path parameters, decoded and checked against the operation's schema. */
  readonly params: Readonly<Record<string, string>>;
  /** Checked against the operation's schema; the bytes of a `PUT` without one; else undefined. */
  readonly body: Operation<Id> extends { body: infer Schema extends TSchema }
    ? Static<Schema>
    : Operation<Id> extends { method: 'PUT' }
      ? Buffer
      : undefined;
  /** The operation's query parameters, converted and checked against its schema. */
  readonly query: Operation<Id> extends { query: infer Schema extends TSchema }
    ? Static<Schema>
    : undefined;
  /** A command's key, checked against its schema. */
  readonly idempotencyKey: Operation<Id> extends { command: true } ? string : undefined;
  /** Where a stream operation starts: the frames after this seq. 0 is the beginning. */
  readonly afterSeq: number;
  /** Lower-case names, without the credentials the runtime itself reads. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  /**
   * Aborted once the exchange is over, however it ended: the answer was sent,
   * the caller went away, or the runtime is stopping. What a stream holds is
   * released on it.
   */
  readonly signal: AbortSignal;
}

/** The JSON body an operation answers, from its contract schema. */
export type OperationAnswer<Id extends OperationId> = Operation<Id>['response'] extends {
  kind: 'json';
  schema: infer Schema extends TSchema;
}
  ? Static<Schema>
  : never;

/** One frame of a stream operation, from its contract schema. */
export type OperationFrame<Id extends OperationId> = Operation<Id>['response'] extends {
  kind: 'sse';
  frame: infer Schema extends TSchema;
}
  ? Static<Schema>
  : never;

export interface StreamItem<Frame> {
  readonly frame: Frame;
  /** The cursor a client resumes after this frame with; none for a control frame. */
  readonly cursor?: number;
}

export interface JsonResult<Id extends OperationId> {
  readonly kind: 'json';
  readonly status: number;
  readonly body: OperationAnswer<Id>;
}

export type HandlerResult<Id extends OperationId> =
  | JsonResult<Id>
  | {
      readonly kind: 'bytes';
      /** 200 unless it is a part of the file. */
      readonly status?: 206;
      /** In pieces for a large file: the next one is read only when it can be sent. */
      readonly bytes: Uint8Array | AsyncIterable<Uint8Array>;
      /** All of the answer's headers: the transport adds none. */
      readonly headers: Headers;
    }
  | {
      readonly kind: 'stream';
      /**
       * In order; the transport takes the next frame only when it can send it.
       * Ends when the context's signal aborts.
       */
      readonly frames: AsyncIterable<StreamItem<OperationFrame<Id>>>;
    }
  | ErrorResult;

export interface ErrorResult {
  readonly kind: 'error';
  readonly status: number;
  readonly error: ErrorBody['error'];
  readonly headers?: Readonly<Record<string, string | string[]>>;
}

export type OperationHandler<Id extends OperationId> = (
  context: RuntimeRequestContext<Id>,
) => Promise<HandlerResult<Id>>;

/** The implemented operations. The others answer 501 until their handler lands. */
export type HandlerTable = { readonly [Id in OperationId]?: OperationHandler<Id> };

export function json<Id extends OperationId>(
  status: number,
  body: OperationAnswer<Id>,
): JsonResult<Id> {
  return { kind: 'json', status, body };
}

export function refuse(
  status: number,
  code: ErrorCode | HostErrorCode,
  message: string,
  headers?: ErrorResult['headers'],
): ErrorResult {
  return { kind: 'error', status, error: { code, message }, ...(headers ? { headers } : {}) };
}
