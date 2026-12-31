/**
 *   GET /api/generate-classroom/:jobId
 *     The job. A `run-…` job id is read from the Runtime's snapshot of its
 *     generation (the job id is the run id); see
 *     `lib/server/generate-classroom-job.ts` for how run states map onto job
 *     statuses. Any other id is an agent-loop operation of the request owner
 *     (`lib/server/agent-loop-job.ts`). Only the owner that created the job (or
 *     the account it was claimed into) may poll it; for anyone else it is the
 *     same 404 as an unknown id. 403 `OWNER_RETIRED` for a claimed identity.
 *     503 `RUNTIME_UNAVAILABLE` while the Runtime
 *     cannot be reached.
 */
import { type NextRequest } from 'next/server';
import { apiError, apiSuccess } from '@/lib/server/api-response';
import { ownerRetiredResponseIfRetired } from '@/lib/persistence/owner-merges';
import { buildRequestOrigin } from '@/lib/server/classroom-storage';
import { classroomJobView, runtimeUnavailable } from '@/lib/server/generate-classroom-job';
import { agentLoopJobView, readAgentLoopJob } from '@/lib/server/agent-loop-job';
import { isRunId } from '@/lib/server/generation/run/store';
import { ownerApiError, withOwnerResponseHeaders } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { callRuntime, RuntimeUnavailableError } from '@/lib/server/runtime-forward/forward';
import type { GenerationSnapshot } from '@/runtime/contract/generated/sdk';
import { createLogger } from '@/lib/logger';

const log = createLogger('ClassroomJob API');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await context.params;
  if (!/^[a-zA-Z0-9_-]+$/.test(jobId)) {
    return apiError('INVALID_REQUEST', 400, 'Invalid classroom generation job id');
  }

  return withRequestOwner(req, async (principal, responseHeaders) => {
    try {
      const retired = await ownerRetiredResponseIfRetired(principal.ownerId, responseHeaders);
      if (retired) return retired;
      if (!isRunId(jobId)) {
        const receipt = await readAgentLoopJob({ ownerId: principal.ownerId, operationId: jobId });
        if (!receipt) {
          return ownerApiError(
            'INVALID_REQUEST',
            404,
            'Classroom generation job not found',
            responseHeaders,
          );
        }
        return withOwnerResponseHeaders(
          apiSuccess(agentLoopJobView(receipt, buildRequestOrigin(req))),
          responseHeaders,
        );
      }
      const answer = isRunId(jobId)
        ? await callRuntime({
            operationId: 'getGenerationSnapshot',
            principal,
            input: { id: jobId },
          })
        : null;
      if (!answer || answer.status === 404) {
        return ownerApiError(
          'INVALID_REQUEST',
          404,
          'Classroom generation job not found',
          responseHeaders,
        );
      }
      if (!answer.ok) throw new Error(`The Runtime answered ${answer.status}`);
      const run = (await answer.json()) as GenerationSnapshot;
      return withOwnerResponseHeaders(
        apiSuccess(classroomJobView(run, buildRequestOrigin(req))),
        responseHeaders,
      );
    } catch (error) {
      if (error instanceof RuntimeUnavailableError) {
        return runtimeUnavailable(error, responseHeaders);
      }
      log.error(`Classroom job retrieval failed [jobId=${jobId}]:`, error);
      return ownerApiError(
        'INTERNAL_ERROR',
        500,
        'Failed to retrieve classroom generation job',
        responseHeaders,
      );
    }
  });
}
