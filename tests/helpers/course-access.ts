import { DocumentNotFoundError } from '@openmaic/storage';
import { vi } from 'vitest';

type CourseAccess = typeof import('@/lib/server/courses/access');

let refuses: ((ownerId: string, assurance: string) => boolean) | undefined;

/**
 * For `vi.mock('@/lib/server/courses/access', …)`: the real rule, until a test
 * takes a course away from a reader at the moment it chooses.
 */
export async function revocableCourseAccess(original: () => Promise<unknown>) {
  const access = (await original()) as CourseAccess;
  const authorizeCourseRead: CourseAccess['authorizeCourseRead'] = async (db, reader, id) => {
    if (refuses?.(reader.ownerId, reader.assurance)) throw new DocumentNotFoundError(id, 'gone');
    return access.authorizeCourseRead(db, reader, id);
  };
  return { ...access, authorizeCourseRead: vi.fn(authorizeCourseRead) };
}

/** Refuse the reads `when` names from now on; with nothing given, none. */
export function refuseCourseReads(when?: typeof refuses): void {
  refuses = when;
}
