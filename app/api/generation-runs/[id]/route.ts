/**
 *   GET /api/generation-runs/:id
 *     The run's snapshot, with the `seq` of its last event: follow it with
 *     `GET …/events?after=<seq>`, or poll this snapshot. `media` holds the
 *     state of every image and video the run has reached, by element id. A
 *     failure (the paused run's `error`, a failed or skipped media item)
 *     carries `failureSeq`, the seq of the event that reported it: its
 *     identity, which a Retry command's id is derived from. `materialKinds`
 *     and `materialTruncated` repeat what the material analysis reported.
 *     A `countdown` run waiting for its outline carries `outlineAutoConfirmAt`
 *     (ISO), when the run confirms the outline itself unless held.
 *
 *   DELETE /api/generation-runs/:id
 *     Discard a run that has no course yet (its course card is the pending
 *     course): the run ends. A run whose course exists answers 409
 *     `RUN_STATE_CONFLICT`; deleting the course ends it instead. Repeating a
 *     discard answers the same. An optional `Idempotency-Key` header makes it
 *     a keyed command, as the Runtime contract's cancel: the repeat answers
 *     what the first one did, and a key used for another command answers 409.
 *
 * Another owner's run answers the same 404 as an unknown one.
 */
import type { NextRequest } from 'next/server';

import { apiSuccess } from '@/lib/server/api-response';
import {
  ownerApiError,
  ownerNotFound,
  withOwnerResponseHeaders,
} from '@/lib/server/agent-runtime/route-response';
import { parseCommandId } from '@/lib/server/generation/run/input';
import { readGenerationRunDetails } from '@/lib/server/generation/run/snapshot';
import {
  discardGenerationRun,
  isRunId,
  RunCommandConflictError,
} from '@/lib/server/generation/run/store';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    const run = isRunId(id) ? await readGenerationRunDetails(id, ownerId) : null;
    if (!run) return ownerNotFound(responseHeaders);
    return withOwnerResponseHeaders(apiSuccess({ run }), responseHeaders);
  });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    if (!isRunId(id)) return ownerNotFound(responseHeaders);
    const header = req.headers.get('idempotency-key');
    const key = header === null ? null : parseCommandId(header);
    if (key && !key.ok) {
      return ownerApiError(
        'INVALID_REQUEST',
        400,
        'Idempotency-Key must be 1 to 128 characters of letters, digits and ._:-',
        responseHeaders,
      );
    }
    try {
      const result = await discardGenerationRun(
        id,
        ownerId,
        key ? { commandId: key.value, ownerWide: true } : undefined,
      );
      if (!result) return ownerNotFound(responseHeaders);
      return withOwnerResponseHeaders(apiSuccess({ ...result }), responseHeaders);
    } catch (error) {
      if (error instanceof RunCommandConflictError) {
        return ownerApiError('RUN_STATE_CONFLICT', 409, error.message, responseHeaders);
      }
      throw error;
    }
  });
}
