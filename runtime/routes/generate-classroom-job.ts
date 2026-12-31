/**
 *   GET /api/generate-classroom/:jobId
 *     The job, read from the Runtime's snapshot of its generation (the job id
 *     is the run id); see `lib/server/generate-classroom-job.ts` for how run
 *     states map onto job statuses. Only the owner that created the job (or
 *     the account it was claimed into) may poll it; for anyone else it is the
 *     same 404 as an unknown id. 403 `OWNER_RETIRED` for a claimed identity.
 */
import { apiError, apiSuccess } from '@/lib/server/api-response';
import { ownerRetiredResponseIfRetired } from '@/lib/persistence/owner-merges';
import { buildRequestOrigin } from '@/lib/server/classroom-storage';
import { classroomJobView } from '@/lib/server/generate-classroom-job';
import { isRunId } from '@/lib/server/generation/run/store';
import { ownerApiError, withOwnerResponseHeaders } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import type { CallRuntime } from '@/lib/server/runtime-forward/forward';
import type { GenerationSnapshot } from '@/runtime/contract/generated/sdk';
import { createLogger } from '@/lib/logger';

const log = createLogger('ClassroomJob API');

export async function GET(req: Request, { jobId }: { jobId: string }, call: CallRuntime) {
  if (!/^[a-zA-Z0-9_-]+$/.test(jobId)) {
    return apiError('INVALID_REQUEST', 400, 'Invalid classroom generation job id');
  }

  return withRequestOwner(req, async (principal, responseHeaders) => {
    try {
      const retired = await ownerRetiredResponseIfRetired(principal.ownerId, responseHeaders);
      if (retired) return retired;
      const answer = isRunId(jobId)
        ? await call({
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
