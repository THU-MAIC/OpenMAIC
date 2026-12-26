import { resolveResponseSetCookies } from '@/lib/server/identity/set-cookie';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { authenticateRequestOwner } from '@/lib/server/identity/with-owner';
import { hostAuthorizesCourseReads } from '@/lib/server/persistence-hooks/course-read';

/**
 * Run a route that reads a course without needing to know who asks, unless a
 * host decides that: only then is the request's owner resolved (and its
 * cookies set), and `reader` given.
 */
export async function withCourseReader(
  req: Request,
  handler: (reader: OwnerPrincipal | undefined) => Promise<Response>,
): Promise<Response> {
  if (!hostAuthorizesCourseReads()) return handler(undefined);
  const owner = await authenticateRequestOwner(req);
  if (!owner.ok) return owner.response;
  const answer = await handler(owner.principal);
  owner.responseHeaders.forEach((value, name) => answer.headers.append(name, value));
  return resolveResponseSetCookies(answer);
}
