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
 *
 * Transitional: forwards to the Runtime contract, see
 * `lib/server/runtime-forward/legacy-runs.ts`. The web app uses `/api/v1/*`.
 */
import { randomUUID } from 'node:crypto';

import type { NextRequest } from 'next/server';

import { apiSuccess } from '@/lib/server/api-response';
import {
  ownerApiError,
  ownerNotFound,
  withOwnerResponseHeaders,
} from '@/lib/server/agent-runtime/route-response';
import { parseCommandId } from '@/lib/server/generation/run/input';
import { isRunId } from '@/lib/server/generation/run/store';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { forwardJson, readRun } from '@/lib/server/runtime-forward/legacy-runs';
import type { CommandReceipt } from '@/runtime/contract/generated/sdk';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withRequestOwner(req, async (principal, responseHeaders) => {
    if (!isRunId(id)) return ownerNotFound(responseHeaders);
    const run = await readRun(principal, id, responseHeaders);
    if (!run.ok) return run.response;
    return withOwnerResponseHeaders(apiSuccess({ run: run.value }), responseHeaders);
  });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withRequestOwner(req, async (principal, responseHeaders) => {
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
    const ended = await forwardJson<CommandReceipt>(
      {
        operationId: 'cancelGeneration',
        principal,
        input: { id },
        headers: { 'idempotency-key': key ? key.value : `discard-${randomUUID()}` },
      },
      responseHeaders,
    );
    if (!ended.ok) return ended.response;
    const { state, seq, duplicate } = ended.value;
    return withOwnerResponseHeaders(
      apiSuccess({ state, seq, ...(key ? { duplicate } : {}) }),
      responseHeaders,
    );
  });
}
