/**
 *   POST /api/generate-classroom
 *     Start a classroom generation job: `{ requirement, materialIds? }`. The
 *     job is a generation of the request owner, started at the Runtime
 *     (`lib/server/generate-classroom-job.ts`) with the outline confirmed
 *     automatically. 202 with the job; 400 for a body it cannot generate
 *     from, or when a model the run needs (outline, actions, content for some
 *     scene type) is not configured or cannot be built; 429
 *     `ACTIVE_RUN_LIMIT` when the owner already has the configured number of
 *     runs in progress; a host's `authorizeStart` hook may refuse it last,
 *     with its own status and code. 403 `OWNER_RETIRED` for a claimed identity.
 *     503 `RUNTIME_UNAVAILABLE` while the
 *     Runtime cannot be reached.
 */
import { randomUUID } from 'node:crypto';

import { type NextRequest } from 'next/server';
import { apiSuccess } from '@/lib/server/api-response';
import { ownerRetiredResponseIfRetired } from '@/lib/persistence/owner-merges';
import { buildRequestOrigin } from '@/lib/server/classroom-storage';
import {
  classroomJobView,
  requiredModelRefusal,
  parseClassroomJobBody,
  runtimeRefusal,
  runtimeUnavailable,
  startedRun,
} from '@/lib/server/generate-classroom-job';
import { MAX_START_BODY_BYTES, readJsonBody } from '@/lib/server/generation/run/input';
import { ownerApiError, withOwnerResponseHeaders } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { callRuntime, RuntimeUnavailableError } from '@/lib/server/runtime-forward/forward';
import { IDEMPOTENCY_KEY_HEADER } from '@/runtime/contract';
import type { CommandReceipt } from '@/runtime/contract/generated/sdk';
import { createLogger } from '@/lib/logger';

const log = createLogger('GenerateClassroom API');

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  // Materials are owner-scoped, so the run is the request owner's: the same
  // owner that uploaded them. The owner is resolved before anything else so
  // every response, including a 400, carries its cookies (see
  // `withRequestOwner`).
  return withRequestOwner(req, async (principal, responseHeaders) => {
    const body = await readJsonBody(req, MAX_START_BODY_BYTES);
    if (!body.ok) {
      return ownerApiError('INVALID_REQUEST', body.status, body.message, responseHeaders);
    }
    const parsed = parseClassroomJobBody(body.value);
    if (!parsed.ok) return ownerApiError(parsed.code, 400, parsed.message, responseHeaders);
    const input = parsed.input;

    try {
      const retired = await ownerRetiredResponseIfRetired(principal.ownerId, responseHeaders);
      if (retired) return retired;
      const refused = await requiredModelRefusal(principal.ownerId);
      if (refused) return ownerApiError(refused.code, 400, refused.message, responseHeaders);

      const answer = await callRuntime({
        operationId: 'startGeneration',
        principal,
        // This route has no key: every request is a start of its own.
        headers: { [IDEMPOTENCY_KEY_HEADER]: `start-${randomUUID()}` },
        caller: req.headers,
        body: JSON.stringify(input),
      });
      if (!answer.ok) return await runtimeRefusal(answer, responseHeaders);
      const { resource } = (await answer.json()) as CommandReceipt;
      return withOwnerResponseHeaders(
        apiSuccess(classroomJobView(startedRun(resource.id, input), buildRequestOrigin(req)), 202),
        responseHeaders,
      );
    } catch (error) {
      if (error instanceof RuntimeUnavailableError) {
        return runtimeUnavailable(error, responseHeaders);
      }
      // `withRequestOwner` answers it.
      if (error instanceof ModelAuthorizationError) throw error;
      log.error(
        `Classroom generation job creation failed [requirement="${input.requirement.substring(0, 60)}..."]:`,
        error,
      );
      // The error is logged above; its text (a database error, say) stays off the wire.
      return ownerApiError(
        'INTERNAL_ERROR',
        500,
        'Failed to create classroom generation job',
        responseHeaders,
      );
    }
  });
}
