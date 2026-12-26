/**
 * The skill commands of the Runtime contract, each applied once per idempotency
 * key: the key's record and the change share one transaction of the owner
 * (`lib/persistence/runtime-commands.ts`), so every refusal throws, and gives
 * the key back. Refusals: `UserSkillError` and `CommandKeyReusedError`.
 */
import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

import { getUserSkillStore, userSkillWritesIn } from './user-skill-store';

type Writes = ReturnType<typeof userSkillWritesIn>;

async function once(
  principal: OwnerPrincipal,
  command: { action: string; target?: string; key: string; request?: unknown },
  apply: (writes: Writes) => Promise<{ id: string; seq: number }>,
): Promise<AcceptedCommand> {
  // The first use creates the table, on a connection of its own.
  await getUserSkillStore();
  const { ownerId } = principal;
  return withOwnerTransaction({ source: 'request', ownerId, principal }, (tx: OwnerTransaction) =>
    acceptCommandIn(tx, { type: 'skill', ...command }, () =>
      apply(userSkillWritesIn(tx.db, ownerId)),
    ),
  );
}

export function addUserSkillOnce(
  principal: OwnerPrincipal,
  key: string,
  input: Parameters<Writes['create']>[0],
): Promise<AcceptedCommand> {
  return once(principal, { action: 'add', key, request: input }, async (writes) => {
    const { skill, seq } = await writes.create(input);
    return { id: skill.id, seq };
  });
}

export function deleteUserSkillOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(principal, { action: 'delete', target: id, key }, (writes) => writes.delete(id));
}
