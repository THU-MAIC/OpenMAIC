/**
 *   GET /api/generate-classroom/:jobId
 *     The job, read from the Runtime's snapshot of its generation (the job id
 *     is the run id); see `lib/server/generate-classroom-job.ts` for how run
 *     states map onto job statuses. Only the owner that created the job (or
 *     the account it was claimed into) may poll it; for anyone else it is the
 *     same 404 as an unknown id. 503 `RUNTIME_UNAVAILABLE` while the Runtime
 *     cannot be reached.
 */
import { type NextRequest } from 'next/server';
import { apiError, apiSuccess } from '@/lib/server/api-response';
import { buildRequestOrigin } from '@/lib/server/classroom-storage';
import { classroomJobView, runtimeUnavailable } from '@/lib/server/generate-classroom-job';
import { isRunId, readGenerationRun } from '@/lib/server/generation/run/store';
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
      // What a completed run left out is not all in the contract's snapshot.
      const omissions =
        run.state === 'completed' ? await readGenerationRun(jobId, principal.ownerId) : null;
      return withOwnerResponseHeaders(
        apiSuccess(classroomJobView(run, buildRequestOrigin(req), omissions)),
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
