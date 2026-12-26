/**
 * The profile and the preferences of an owner, as the Runtime contract reads
 * and changes them. One command changes one of the two, once per key.
 */
import { withOwnerTransaction } from '@/lib/persistence/owner-transaction';
import {
  updateOwnerProfilePart,
  type OwnerProfileChange,
  type OwnerProfilePart,
} from '@/lib/persistence/owner-profiles';
import { acceptCommandIn, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

/** It is no longer at the seq the change was made against. */
export class OwnerProfileConflictError extends Error {
  constructor(part: OwnerProfilePart) {
    super(`The ${part} changed since it was read`);
    this.name = 'OwnerProfileConflictError';
  }
}

export function updateOwnerProfileOnce<Part extends OwnerProfilePart>(
  principal: OwnerPrincipal,
  key: string,
  part: Part,
  change: OwnerProfileChange<Part>,
  expectedSeq?: number,
): Promise<AcceptedCommand> {
  const command = { type: part, action: 'update', key, request: { change, expectedSeq } };
  const { ownerId } = principal;
  return withOwnerTransaction({ source: 'request', ownerId, principal }, (tx) =>
    acceptCommandIn(tx, command, async () => {
      const seq = await updateOwnerProfilePart(tx.db, ownerId, part, change, expectedSeq);
      if (seq === null) throw new OwnerProfileConflictError(part);
      return { id: part, seq };
    }),
  );
}
