/**
 * The Runtime's `model-settings` handlers without its HTTP entry: a call as an
 * owner, answered as the entry would answer it. What the entry adds (who may
 * call, the checks of the contract) is covered over HTTP by
 * `tests/kernel/server/model-settings.pg.test.ts`.
 */
import { randomUUID } from 'node:crypto';

import type { OwnerPrincipal } from '@/lib/server/identity/types';

type Handlers = typeof import('@/runtime/handlers/model-settings');

export interface Call {
  id?: string;
  body?: unknown;
  key?: string;
  ownerId?: string;
  assurance?: OwnerPrincipal['assurance'];
  headers?: Record<string, string>;
}

export async function callModelSettings(
  operation: keyof Handlers,
  {
    id,
    body,
    key = randomUUID(),
    ownerId = 'user:alice',
    assurance = 'verified',
    headers = {},
  }: Call = {},
): Promise<Response> {
  const handlers = await import('@/runtime/handlers/model-settings');
  const principal: OwnerPrincipal = { ownerId, kind: 'user', roles: new Set(), assurance };
  const handler = handlers[operation] as (context: unknown) => Promise<{
    status: number;
    body?: unknown;
    error?: unknown;
  }>;
  const answer = await handler({
    caller: { principal },
    params: id === undefined ? {} : { id },
    body,
    idempotencyKey: key,
    headers,
  });
  const { status, error } = answer;
  return Response.json(error ? { error } : answer.body, { status });
}

/** Check a provider; the contract's request, for the provider `id`. */
export const check = (id: string, capability: string, model?: string) =>
  callModelSettings('checkProvider', { id, body: { capability, ...(model ? { model } : {}) } });

export const listModels = (id: string) => callModelSettings('listProviderModels', { id });
