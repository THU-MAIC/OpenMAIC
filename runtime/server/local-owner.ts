/**
 * The owner a local-token request acts for: the owner of this installation.
 *
 * This reuses the existing installation-wide owner of `lib/server/identity`
 * instead of adding a new one:
 *
 * - single-user mode (`OWNER_SINGLE_USER=true`): the single owner
 *   (`OWNER_SINGLE_USER_ID`, default `local`), so the CLI and the web app
 *   share one library;
 * - shared-team mode (`PERSISTENCE_SHARED_OWNER_ID`): the shared owner, which
 *   is also what every web request resolves to;
 * - otherwise (per-browser anonymous owners, or a host's own accounts):
 *   `local`, the single-user default id. That owner is the person who runs
 *   this process and can read its data directory; turning single-user mode on
 *   later shows the same library on the web.
 *
 * The kind and roles are what the matching identity method describes for that
 * id; `local` is a `user` with `course:publish`, as in single-user mode.
 */
import { describeStoredOwnerId, resolveFixedOwnerId } from '@/lib/server/identity/registry';
import { DEFAULT_SINGLE_USER_OWNER_ID } from '@/lib/server/identity/single-user';
import { OWNER_ROLES, type OwnerPrincipal } from '@/lib/server/identity/types';

export function resolveLocalOwner(): OwnerPrincipal {
  const ownerId = resolveFixedOwnerId() ?? DEFAULT_SINGLE_USER_OWNER_ID;
  const described = describeStoredOwnerId(ownerId);
  return {
    ownerId,
    kind: described?.kind ?? 'user',
    roles: described?.roles ?? new Set([OWNER_ROLES.coursePublish]),
    // The local token is a secret the runtime generated and checked.
    assurance: 'verified',
    channel: 'runtime-local',
  };
}
