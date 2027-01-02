/**
 *   POST /api/generate-classroom
 *     Two modes of one endpoint. Without a `mode` field (or `mode: "classic"`)
 *     it starts a generation job: `{ requirement, materialIds? }`. The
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
 *
 *     With `mode: "agent-loop"` the body is
 *     `{ mode, requirement, operationId, stageId?, timeBudgetMs? }`: a
 *     single-course operation created by the API layer (the job id is the
 *     operation id). 202 with the agent-loop job view; 400 for a body it
 *     cannot accept; 403 `FORBIDDEN` when the host grant refuses it; 409
 *     `CONFLICT` for a reused operation or course id; 503 when the runtime or
 *     the host authorization check is unavailable. See
 *     `lib/server/agent-loop-job.ts`.
 */
import { randomUUID } from 'node:crypto';

import { type NextRequest } from 'next/server';
import { apiSuccess } from '@/lib/server/api-response';
import {
  ownerRetiredResponseIfRetired,
  ownerWriteErrorResponse,
} from '@/lib/persistence/owner-merges';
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
import { apiError } from '@/lib/server/api-response';
import {
  agentLoopJobView,
  agentLoopRefusal,
  parseAgentLoopBody,
  submitAgentLoopJob,
} from '@/lib/server/agent-loop-job';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { HostRefusedError } from '@/lib/server/generation-run-hooks/admission';
import { callRuntime, RuntimeUnavailableError } from '@/lib/server/runtime-forward/forward';
import { hostErrorCode, IDEMPOTENCY_KEY_HEADER } from '@/runtime/contract';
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
    const mode =
      typeof body.value === 'object' && body.value !== null
        ? (body.value as Record<string, unknown>).mode
        : undefined;
    if (mode === 'agent-loop') {
      return submitAgentLoop(req, principal, body.value, responseHeaders);
    }
    if (mode !== undefined && mode !== 'classic') {
      return ownerApiError('INVALID_REQUEST', 400, 'Unknown mode', responseHeaders);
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

async function submitAgentLoop(
  req: NextRequest,
  principal: OwnerPrincipal,
  raw: unknown,
  responseHeaders: Headers,
) {
  const parsed = parseAgentLoopBody(raw);
  if (!parsed.ok) return ownerApiError(parsed.code, 400, parsed.message, responseHeaders);
  const { requirement, operationId, stageId, timeBudgetMs } = parsed.input;
  try {
    const retired = await ownerRetiredResponseIfRetired(principal.ownerId, responseHeaders);
    if (retired) return retired;
    const receipt = await submitAgentLoopJob(
      principal,
      {
        ownerId: principal.ownerId,
        operationId,
        mode: 'create',
        text: requirement,
        ...(stageId !== undefined ? { stageId } : {}),
        ...(timeBudgetMs !== undefined ? { timeBudgetMs } : {}),
      },
      req.headers,
    );
    return withOwnerResponseHeaders(
      apiSuccess(agentLoopJobView(receipt, buildRequestOrigin(req)), 202),
      responseHeaders,
    );
  } catch (error) {
    if (error instanceof ModelAuthorizationError) throw error;
    const refused = ownerWriteErrorResponse(error, responseHeaders);
    if (refused) return refused;
    if (error instanceof HostRefusedError) {
      const response = apiError(hostErrorCode(error.code), error.status, error.message);
      for (const [key, value] of error.headers) response.headers.append(key, value);
      return withOwnerResponseHeaders(response, responseHeaders);
    }
    const refusal = agentLoopRefusal(error);
    if (refusal) {
      return withOwnerResponseHeaders(
        apiError(refusal.code, refusal.status, refusal.message),
        responseHeaders,
      );
    }
    log.error(`Agent-loop course creation failed [operationId=${operationId}]:`, error);
    return ownerApiError(
      'INTERNAL_ERROR',
      500,
      'Failed to create classroom generation job',
      responseHeaders,
    );
  }
}
