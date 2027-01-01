/**
 * /api/stages/[id]/issues — the course's current problems, derived on the
 * server from the saved document.
 *
 * The editor's issues list reads this, and the agent's `list_course_issues`
 * runs the same derivation (`collectServerCourseIssues`), so the two never
 * disagree about what is wrong with a course. An entry is gone once its fix
 * is saved.
 *
 * Narration the server cannot vouch for is listed and marked (`evidence:
 * 'local-audio-unchecked'`): its audio may still be on the owner's device,
 * which only the editor's browser can check. Whether narration counts at all
 * is the request's own workspace's call (its tts slot).
 *
 * Reads follow the course itself. They go through the owner-bound document
 * store, where a course id is the capability to read it (`GET
 * /api/persistence/documents/[id]` answers whoever has the id), and a course the store
 * refuses — missing, deleted, an id no course can have — answers its plain
 * 404. Server persistence gates the route like the rest of `/api/stages/**`:
 * without a DATABASE_URL it answers the same.
 */
import type { NextRequest } from 'next/server';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { createCapabilityMap } from '@/lib/server/agent-runtime/capability-tools';
import { collectServerCourseIssues } from '@/lib/server/agent-runtime/course-issues';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { ownerJson, ownerNotFound } from '@/lib/server/agent-runtime/route-response';
import { hasConfiguredTtsCapability } from '@/lib/server/agent-runtime/scene-tts';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { serverMediaConnection } from '@/lib/server/model-config/media';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

/**
 * Whether this workspace can synthesize narration, decided as the agent
 * runner decides it for `list_course_issues` (`resolveRunnerCapabilities`).
 */
async function narrationCapabilities(ownerId: string) {
  // A slot that cannot be read is one that cannot synthesize, as for the runner.
  const tts = await serverMediaConnection('tts', ownerId, { forward: false }).catch(() => null);
  return createCapabilityMap({ tts: hasConfiguredTtsCapability(tts) });
}

// GET /api/stages/[id]/issues — every issue in the saved document.
export async function GET(req: NextRequest, { params }: Params) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { ownerId } = principal;
    const { id } = await params;
    const store = await getOwnerScopedDocumentStore(principal);
    const document = await store.loadDocument(id);
    if (!document) return ownerNotFound(responseHeaders);
    const issues = collectServerCourseIssues(
      [...document.scenes].sort((left, right) => left.order - right.order),
      await narrationCapabilities(ownerId),
    );
    return ownerJson({ issues }, 200, responseHeaders);
  });
}
