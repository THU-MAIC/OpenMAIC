/**
 * POST /api/stages/[id]/publish — make a document-backed course public.
 *
 * Owner-only, and only for a principal holding the `course:publish` role. An
 * anonymous owner is refused with the reference's `login_required` (a
 * published course is a durable public artifact, so it needs a real account,
 * not an anonymous cookie partition); any other principal without the role is
 * refused with `forbidden`.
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

      if (access.isPublic) {
        return Response.json(
          { success: true, publishedAt: access.publishedAt, name: access.name },
          { status: 200, headers: responseHeaders },
        );
      }

      const publishedAt = Date.now();
      const db = await getStageAccessDb();
      await setStagePublished(db, stageId, true, publishedAt);

      console.info('Stage published', { stageId, ownerId });
      return Response.json(
        { success: true, publishedAt, name: access.name },
        { status: 200, headers: responseHeaders },
      );
    } catch (error) {
      console.error('Failed to publish stage', {
        stageId,
        error: error instanceof Error ? error.message : String(error),
      });
      return Response.json({ error: 'internal_error' }, { status: 500, headers: responseHeaders });
    }
  });
}
