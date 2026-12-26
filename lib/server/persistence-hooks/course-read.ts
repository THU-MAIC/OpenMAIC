/**
 * How a course read asks the registered `courses.authorizeRead`: the one
 * question every way of reading a course goes through. The owner-bound
 * document store asks it for every document it returns, `authorizeCourseRead`
 * for what a reader does in a course, `resolveStageAccess` for the course's
 * state, and the media routes for its files. A caller answers a refusal
 * exactly as it answers a course that does not exist.
 */
import { principalFromStoredOwner } from '@/lib/server/identity/stored-owner';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { withinAdmissionTimeout } from '@/lib/server/host-hook-admission';

import { getPersistenceHooks } from './registry';

/** Whether a host decides who may read a course. */
export function hostAuthorizesCourseReads(): boolean {
  return getPersistenceHooks().courses?.authorizeRead !== undefined;
}

/**
 * Whether the host lets `reader` read a live course. Without a hook, everyone
 * who names the course may; its owner always may, and is not asked about. A
 * reader known only by its owner id (work without a request) is described from
 * that id. A host that throws, answers something else or does not answer in
 * time fails the read.
 */
export async function hostAllowsCourseRead(
  reader: OwnerPrincipal | string | undefined,
  course: { readonly courseId: string; readonly ownerId: string },
): Promise<boolean> {
  const hooks = getPersistenceHooks();
  const authorizeRead = hooks.courses?.authorizeRead;
  if (!authorizeRead) return true;
  if (reader === undefined) return false;
  const principal = typeof reader === 'string' ? principalFromStoredOwner(reader) : reader;
  if (principal.ownerId === course.ownerId) return true;
  const hook = `Persistence hooks ${hooks.name}: courses.authorizeRead`;
  const decision: unknown = await withinAdmissionTimeout(
    async () => authorizeRead({ principal, courseId: course.courseId, ownerId: course.ownerId }),
    hook,
  );
  const allow = (decision as { allow?: unknown } | null | undefined)?.allow;
  if (typeof allow !== 'boolean') {
    throw new Error(`${hook} must resolve { allow: true } or { allow: false }`);
  }
  return allow;
}
