/**
 *   GET /api/generation-runs/events
 *     The owner's run changes over SSE, for course lists: one `runs` frame
 *     with every active run at attach, then a `run` frame with a run's
 *     snapshot each time it changes (state, progress, its course appearing),
 *     including the change that completes or ends it. Woken by the same
 *     `NOTIFY` as the run's own commits, with a fallback poll.
 *
 * Transitional: forwards to the Runtime contract, see
 * `lib/server/runtime-forward/legacy-runs.ts`. The web app uses `/api/v1/*`.
 */
import type { NextRequest } from 'next/server';

import { authenticateRequestOwner } from '@/lib/server/identity/with-owner';
import { forwardStream, ownerRunFrames } from '@/lib/server/runtime-forward/legacy-runs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const owner = await authenticateRequestOwner(req);
  if (!owner.ok) return owner.response;
  const { principal, responseHeaders } = owner;
  return forwardStream(
    { operationId: 'streamNotifications', principal, input: { tail: true }, signal: req.signal },
    responseHeaders,
    ownerRunFrames(principal),
  );
}
