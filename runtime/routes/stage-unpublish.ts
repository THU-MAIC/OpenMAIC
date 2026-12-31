/**
 * POST /api/stages/[id]/unpublish — make a document-backed course private.
 *
 * Owner-only, and only for a principal holding the `course:publish` role, with
 * the same refusals as publish.
 */

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { setStagePublished } from '@/lib/persistence/stage-meta';
import { getStageAccessDb, resolveStageAccess } from '@/lib/server/stage-access';
import { OWNER_ROLES, principalHasRole } from '@/lib/server/identity/types';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

export async function POST(req: Request, { id }: { id: string }) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const stageId = id;
    const { ownerId } = principal;
    try {
      if (!principalHasRole(principal, OWNER_ROLES.coursePublish)) {
        // An anonymous owner is asked to sign in; any other principal was
        // identified and simply lacks the role.
        return principal.kind === 'anonymous'
          ? Response.json({ error: 'login_required' }, { status: 401, headers: responseHeaders })
          : Response.json({ error: 'forbidden' }, { status: 403, headers: responseHeaders });
      }

      const access = await resolveStageAccess(stageId, principal);
      if (!access) {
        return Response.json({ error: 'not_found' }, { status: 404, headers: responseHeaders });
      }
      if (access.ownerId !== ownerId) {
        return Response.json({ error: 'forbidden' }, { status: 403, headers: responseHeaders });
      }

      const db = await getStageAccessDb();
      await setStagePublished(db, stageId, false, null);

      console.info('Stage unpublished', { stageId, ownerId });
      return Response.json({ success: true }, { status: 200, headers: responseHeaders });
    } catch (error) {
      console.error('Failed to unpublish stage', {
        stageId,
        error: error instanceof Error ? error.message : String(error),
      });
      return Response.json({ error: 'internal_error' }, { status: 500, headers: responseHeaders });
    }
  });
}
