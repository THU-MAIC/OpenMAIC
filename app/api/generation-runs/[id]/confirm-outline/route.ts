/**
 *   POST /api/generation-runs/:id/confirm-outline
 *     `{ outlineRevision, outlines?, commandId }`: confirm the outline the run
 *     waits on, at the revision the caller saw (409 `RUN_STATE_CONFLICT` when
 *     it moved on), optionally replacing it with the caller's edit. The run
 *     then generates the course to completion. Confirming puts the run in
 *     progress again, so the per-owner limit applies (429 `ACTIVE_RUN_LIMIT`). Idempotent by `commandId`: a
 *     repeated command answers what the first one did.
 *
 * Transitional: forwards to the Runtime contract, see
 * `lib/server/runtime-forward/legacy-runs.ts`. The web app uses `/api/v1/*`.
 */
import type { NextRequest } from 'next/server';

import { apiSuccess } from '@/lib/server/api-response';
import {
  ownerApiError,
  ownerNotFound,
  withOwnerResponseHeaders,
} from '@/lib/server/agent-runtime/route-response';
import {
  MAX_COMMAND_BODY_BYTES,
  parseConfirmOutline,
  readJsonBody,
} from '@/lib/server/generation/run/input';
import { isRunId } from '@/lib/server/generation/run/store';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { forwardCommand } from '@/lib/server/runtime-forward/legacy-runs';

export const runtime = 'nodejs';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withRequestOwner(req, async (principal, responseHeaders) => {
    if (!isRunId(id)) return ownerNotFound(responseHeaders);
    const body = await readJsonBody(req, MAX_COMMAND_BODY_BYTES);
    if (!body.ok) {
      return ownerApiError('INVALID_REQUEST', body.status, body.message, responseHeaders);
    }
    const raw = body.value;
    const parsed = parseConfirmOutline(raw);
    if (!parsed.ok) return ownerApiError('INVALID_REQUEST', 400, parsed.message, responseHeaders);
    const { commandId, outlineRevision, outlines } = parsed.value;
    const confirmed = await forwardCommand(
      'confirmGenerationOutline',
      principal,
      id,
      commandId,
      { outlineRevision, outlines },
      responseHeaders,
    );
    if (!confirmed.ok) return confirmed.response;
    return withOwnerResponseHeaders(
      apiSuccess({
        ...confirmed.value,
        // An edit is a new revision.
        outlineRevision: outlines ? outlineRevision + 1 : outlineRevision,
      }),
      responseHeaders,
    );
  });
}
