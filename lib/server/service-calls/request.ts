/**
 * For a page's route that calls a service while it answers: whom the call is
 * for, and the answer when the host refuses it.
 */
import { apiError } from '@/lib/server/api-response';
import { withoutCredentials } from '@/lib/server/generation-run-hooks/admission';
import { resolveRequestOwner } from '@/lib/server/identity/resolve';
import type { OwnerAuthRequest } from '@/lib/server/identity/types';
import {
  attachOwnerCookies,
  invalidOwnerCredentialResponse,
} from '@/lib/server/identity/with-owner';
import { courseNamedBy } from '@/lib/service-course';
import { hostErrorCode } from '@/runtime/contract/schema/error-codes';

import type { ServiceCallRefusedError } from './refusal';
import { getServiceCallHooks } from './registry';
import { callerScope, withServiceCaller } from './scope';

function serviceCallRefusalResponse(refusal: ServiceCallRefusedError): Response {
  const response = apiError(hostErrorCode(refusal.code), refusal.status, refusal.message);
  refusal.headers.forEach((value, name) => response.headers.append(name, value));
  return response;
}

/**
 * Run a route's handler with its service calls attributed to the request's
 * owner. When a refused call made the route fail, the answer is the refusal
 * rather than what the route makes of a failed service. Without a registered
 * hook this is only the handler.
 *
 * An owner minted for this request is sent back as a cookie, as the
 * owner-scoped routes do, so that a visitor's next call has the same owner.
 */
export async function withRequestServiceCaller(
  req: OwnerAuthRequest,
  handler: () => Promise<Response>,
): Promise<Response> {
  if (!getServiceCallHooks()) return handler();
  const owner = await resolveRequestOwner(req);
  if (!owner.ok) return invalidOwnerCredentialResponse();
  const response = await answerForOwner(req, owner.principal.ownerId, handler);
  return attachOwnerCookies(response, owner.setCookies);
}

/** {@link withRequestServiceCaller} for a route that resolved the owner itself. */
export function answerForOwner(
  req: OwnerAuthRequest,
  ownerId: string,
  handler: () => Promise<Response>,
): Promise<Response> {
  const courseId = courseNamedBy(req.headers);
  const caller = {
    ownerId,
    ...(courseId ? { courseId } : {}),
    headers: withoutCredentials(req.headers),
  };
  return withServiceCaller(caller, async () => {
    const answer = await handler();
    const refused = callerScope()?.refused;
    return refused && answer.status >= 400 ? serviceCallRefusalResponse(refused) : answer;
  });
}
