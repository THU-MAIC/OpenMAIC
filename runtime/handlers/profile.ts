/**
 * The `profile` and `preferences` resources: what the owner tells about
 * themselves and how they like their courses, on every device.
 *
 * An owner that several people share has neither, so each client keeps its own
 * person's. Nor has one that the web server created for this very request: its
 * client does not hold that identity yet.
 */
import { json, refuse, type HandlerTable } from '@/runtime/server/handler';
import type { AuthenticatedCaller } from '@/runtime/server/auth';
import { isOwnerRetired } from '@/lib/persistence/owner-merges';
import {
  readOwnerProfilePart,
  type OwnerProfileChange,
  type OwnerProfilePart,
} from '@/lib/persistence/owner-profiles';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { OwnerProfileConflictError, updateOwnerProfileOnce } from '@/lib/server/owner-profile';

import { notFound, ownerCommand, ownerRetired, unstorable } from './owner-command';

const hasNone = ({ principal }: AuthenticatedCaller) =>
  principal.kind === 'shared' || principal.assurance === 'minted';

async function read<Part extends OwnerProfilePart>(caller: AuthenticatedCaller, part: Part) {
  if (hasNone(caller)) return { refusal: notFound() };
  const { ownerId } = caller.principal;
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  if (await isOwnerRetired(pool, ownerId)) return { refusal: ownerRetired() };
  return { stored: await readOwnerProfilePart(pool, ownerId, part) };
}

async function update<Part extends OwnerProfilePart>(
  caller: AuthenticatedCaller,
  idempotencyKey: string,
  part: Part,
  { expectedSeq, ...change }: OwnerProfileChange<Part> & { expectedSeq?: number },
) {
  if (hasNone(caller)) return notFound();
  return ownerCommand(
    part,
    idempotencyKey,
    () =>
      updateOwnerProfileOnce(
        caller.principal,
        idempotencyKey,
        part,
        change as OwnerProfileChange<Part>,
        expectedSeq,
      ),
    (error) =>
      error instanceof OwnerProfileConflictError
        ? refuse(409, 'CONFLICT', error.message)
        : undefined,
  );
}

export const profileHandlers = {
  getProfile: async ({ caller }) => {
    const { refusal, stored } = await read(caller, 'profile');
    if (refusal) return refusal;
    return json(200, { nickname: '', avatar: '', bio: '', ...stored.value, seq: stored.seq });
  },
  updateProfile: async ({ caller, idempotencyKey, body }) =>
    unstorable(body.nickname, body.avatar, body.bio) ??
    update(caller, idempotencyKey, 'profile', body),
  getPreferences: async ({ caller }) => {
    const { refusal, stored } = await read(caller, 'preferences');
    return refusal ?? json(200, { ...stored.value, seq: stored.seq });
  },
  updatePreferences: async ({ caller, idempotencyKey, body }) =>
    update(caller, idempotencyKey, 'preferences', body),
} satisfies HandlerTable;
