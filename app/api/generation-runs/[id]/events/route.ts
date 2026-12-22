/**
 *   GET /api/generation-runs/:id/events?after=<seq>
 *     The run's ordered event log over SSE: every event with a `seq` above
 *     `after` (or `Last-Event-ID`, which a reconnecting `EventSource` sends),
 *     one `caught_up` frame when the backlog is drained, then each event as
 *     it commits (outline items stream as the model writes them). Frames
 *     carry `id: <seq>`. The stream stays open with a heartbeat; a client that
 *     cannot hold one polls `GET /api/generation-runs/:id` instead. A
 *     finished run keeps only its final events: a cursor behind them gets a
 *     `resync` frame (reload the snapshot), then the events it keeps.
 *
 * Another owner's run answers the same 404 as an unknown one; an owner
 * holding too many run streams gets 429. The stream only reads: closing it
 * never affects the run.
 *
 * Transitional: forwards to the Runtime contract, see
 * `lib/server/runtime-forward/legacy-runs.ts`. The web app uses `/api/v1/*`.
 */
import type { NextRequest } from 'next/server';

import { isRunId } from '@/lib/server/generation/run/store';
import { authenticateRequestOwner } from '@/lib/server/identity/with-owner';
import { forwardStream, runEventFrames } from '@/lib/server/runtime-forward/legacy-runs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function parseCursor(value: string | null): number {
  return value && /^\d{1,15}$/.test(value) ? Number(value) : 0;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const owner = await authenticateRequestOwner(req);
  if (!owner.ok) return owner.response;
  const { principal, responseHeaders } = owner;
  if (!isRunId(id)) return new Response('Not found', { status: 404, headers: responseHeaders });
  const url = new URL(req.url);
  const afterSeq = parseCursor(req.headers.get('last-event-id') ?? url.searchParams.get('after'));
  return forwardStream(
    {
      operationId: 'streamGenerationEvents',
      principal,
      input: { id, afterSeq },
      signal: req.signal,
    },
    responseHeaders,
    (answer) => runEventFrames(id, answer),
  );
}
