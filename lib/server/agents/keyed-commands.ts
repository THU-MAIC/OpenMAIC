/**
 * The agent commands of the Runtime contract, each applied once per idempotency
 * key: the key's record and the change share one transaction of the owner
 * (`lib/persistence/runtime-commands.ts`), so every refusal throws, and gives
 * the key back. Refusals: those of `./store.ts`, {@link BuiltInAgentError} and
 * `CommandKeyReusedError`.
 */
import type { Queryable } from '@openmaic/storage/document/pg';

import { isBuiltInAgentId } from '@/lib/orchestration/registry/built-in';
import type { CustomAgent } from '@/lib/orchestration/registry/schema';
import { withOwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

import { createOwnerAgent, deleteOwnerAgent, updateOwnerAgent } from './store';

/** The id is a built-in agent's, or one kept for them. */
export class BuiltInAgentError extends Error {
  constructor() {
    super('built-in agents cannot be changed or deleted');
    this.name = 'BuiltInAgentError';
  }
}

async function once(
  principal: OwnerPrincipal,
  id: string,
  command: { action: string; target?: string; key: string; request?: unknown },
  apply: (tx: Queryable, ownerId: string) => Promise<number>,
): Promise<AcceptedCommand> {
  if (isBuiltInAgentId(id)) throw new BuiltInAgentError();
  const { ownerId } = principal;
  return withOwnerTransaction({ source: 'request', ownerId, principal }, (tx) =>
    acceptCommandIn(tx, { type: 'agent', ...command }, async () => ({
      id,
      seq: await apply(tx.db, ownerId),
    })),
  );
}

export function createAgentOnce(
  principal: OwnerPrincipal,
  key: string,
  agent: CustomAgent,
): Promise<AcceptedCommand> {
  const command = { action: 'create', key, request: agent };
  return once(principal, agent.id, command, (tx, ownerId) => createOwnerAgent(tx, ownerId, agent));
}

export function updateAgentOnce(
  principal: OwnerPrincipal,
  key: string,
  agent: CustomAgent,
): Promise<AcceptedCommand> {
  const command = { action: 'update', target: agent.id, key, request: agent };
  return once(principal, agent.id, command, (tx, ownerId) => updateOwnerAgent(tx, ownerId, agent));
}

export function deleteAgentOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  const command = { action: 'delete', target: id, key };
  return once(principal, id, command, (tx, ownerId) => deleteOwnerAgent(tx, ownerId, id));
}
