'use server';

import { requireContextOwner } from '@/lib/server/identity/resolve';
import { isOwnerRetiredError } from '@/lib/persistence/owner-merges';
import { deleteSession, SessionNotFoundError } from '@/lib/server/sessions/commands';

/**
 * Server Action mutation used by the workspace row menu.
 *
 * The owner comes from the same auth methods the routes use, through their
 * Server Action entry point (a Server Action has no `Request`): with the
 * built-ins, the deployment-wide shared owner when one is configured,
 * otherwise the anonymous cookie, minted here when absent. So the workspace
 * list the routes filter and the row actions taken here always agree on one
 * owner.
 */
export async function deleteWorkspaceSession(id: string): Promise<{ deleted: boolean }> {
  const sessionId = id.trim();
  if (!sessionId) return { deleted: false };
  const principal = await requireContextOwner();
  try {
    await deleteSession(principal, sessionId);
    return { deleted: true };
  } catch (error) {
    // The sessions of a retired identity moved with the claim: it has none.
    if (error instanceof SessionNotFoundError || isOwnerRetiredError(error)) {
      return { deleted: false };
    }
    throw error;
  }
}
