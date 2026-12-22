/**
 *   POST /api/generation-runs/:id/retry
 *     `{ commandId }`: re-run the step a paused run stopped at (409
 *     `RUN_STATE_CONFLICT` for a run that is not paused; 429 `ACTIVE_RUN_LIMIT`
 *     when the owner already has the limit of runs in progress, since a paused
 *     run does not count and a retried one does).
 *     `{ commandId, media: { elementId } }`: generate one failed image or
 *     video again, in a run that is generating, paused or completed; nothing
 *     else of the run runs again (409 `RUN_STATE_CONFLICT` for an element
 *     that has not failed, or failed for a reason Retry cannot change).
 *     Idempotent by `commandId`.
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
  parseRetry,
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
    const command = parseRetry(body.value);
    if (!command.ok) {
      return ownerApiError('INVALID_REQUEST', 400, command.message, responseHeaders);
    }
    const { commandId, media } = command.value;
    const retried = await forwardCommand(
      'retryGeneration',
      principal,
      id,
      commandId,
      { media },
      responseHeaders,
    );
    if (!retried.ok) return retried.response;
    return withOwnerResponseHeaders(apiSuccess(retried.value), responseHeaders);
  });
}
