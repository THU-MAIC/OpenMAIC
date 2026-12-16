/**
 * Server-side runner queue probe for the workbench request preview.
 *
 *   GET /api/agent/queue
 *     -> { saturated: boolean }
 *
 * `saturated` reports whether every runner slot of this application instance
 * is busy: sessions running under a live lease (a heartbeat within the lease
 * TTL) reach the runner's `maxConcurrent`. A queued request can then say
 * truthfully that it waits behind other work — including work of OTHER owners
 * on a shared runner, which the owner-scoped session list its rail reads never
 * shows (#2557). The runner claims queued sessions globally, so a free slot
 * means the next scan (~1 s) picks the request up and no copy is owed; a full
 * runner means the request genuinely sits in the queue.
 *
 * One runner runs per application instance (instrumentation.ts), so capacity
 * is per instance: a scaled-out deployment may read saturated while a spare
 * slot exists on another instance. That errs toward showing the queued copy a
 * moment early under real global pressure — never toward hiding a real wait —
 * and the preview holds the copy once shown, so the scene cannot flip back.
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  if (!isAgentRuntimeConfigured()) {
    return new Response('Not found', { status: 404 });
  }

  return withRequestOwner(req, async (_owner, responseHeaders) => {
    const store = await getAgentSessionStore();
    const liveLeases = await store.countLiveLeases(Date.now() - agentRuntimeConfig.leaseTtlMs);
    return NextResponse.json(
      { saturated: liveLeases >= agentRuntimeConfig.maxConcurrent },
      { headers: responseHeaders },
    );
  });
}
