/**
 * What a handler sees and answers, independent of the transport: the HTTP
 * listener (`./http.ts`) adapts Node requests to this, and another transport
 * can do the same without touching a handler.
 */
import type { Static, TSchema } from 'typebox';

import type { OperationId, operations } from '@/runtime/contract';

import type { AuthenticatedCaller } from './auth';

export interface RuntimeRequestContext {
  readonly caller: AuthenticatedCaller;
  /** Path parameters, decoded and checked against the operation's schema. */
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  /** Lower-case names. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Aborted when the caller goes away. */
  readonly signal: AbortSignal;
}

/** The JSON body an operation answers, from its contract schema. */
export type OperationAnswer<Id extends OperationId> = (typeof operations)[Id]['response'] extends {
  kind: 'json';
  schema: infer Schema extends TSchema;
}
  ? Static<Schema>
  : never;

export type HandlerResult<Id extends OperationId> = {
  readonly kind: 'json';
  readonly status: number;
  readonly body: OperationAnswer<Id>;
};

export type OperationHandler<Id extends OperationId> = (
  context: RuntimeRequestContext,
) => Promise<HandlerResult<Id>>;

/** The implemented operations. The others answer 501 until their handler lands. */
export type HandlerTable = { readonly [Id in OperationId]?: OperationHandler<Id> };

export function json<Id extends OperationId>(
  status: number,
  body: OperationAnswer<Id>,
): HandlerResult<Id> {
  return { kind: 'json', status, body };
}
