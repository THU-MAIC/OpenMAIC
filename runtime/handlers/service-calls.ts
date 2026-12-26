/** Operations that call a service while the page waits, as the host's service call hook sees them. */
import { callerScope, updateServiceCaller } from '@/lib/server/service-calls/scope';
import { courseNamedBy } from '@/lib/service-course';
import type { OperationId } from '@/runtime/contract';
import type { HandlerResult, RuntimeRequestContext } from '@/runtime/server/handler';

import { requestHeaders } from './hook-headers';

/**
 * Tell the hook the page's headers and the course it shows. When a refused call
 * made the operation fail, the answer is the refusal rather than what the
 * operation makes of a failed service.
 */
export async function whileThePageWaits<Id extends OperationId>(
  headers: RuntimeRequestContext['headers'],
  operation: () => Promise<HandlerResult<Id>>,
): Promise<HandlerResult<Id>> {
  const page = requestHeaders(headers);
  const courseId = courseNamedBy(page);
  updateServiceCaller({ headers: page, ...(courseId ? { courseId } : {}) });
  let failure: unknown;
  const answer = await operation().catch((error: unknown) => {
    failure = error;
    return undefined;
  });
  if (answer && answer.kind !== 'error') return answer;
  const refused = callerScope()?.refused;
  if (refused) throw refused;
  if (!answer) throw failure;
  return answer;
}
