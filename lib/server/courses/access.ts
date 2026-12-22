/**
 * Which courses a principal may list and read: the one rule the Runtime's
 * course operations go through.
 *
 * | Who                                      | List | Read | Change |
 * |------------------------------------------|------|------|--------|
 * | The course's owner                       | yes  | yes  | yes    |
 * | A principal the host's library lists it for | yes | yes | no    |
 * | Anyone else                              | no   | no   | no     |
 *
 * A course the principal may not read answers as a missing one. A host's
 * {@link LibraryProvider} only adds courses: an owner keeps listing and
 * reading its own whatever the provider answers. Changes are not decided here
 * but in the write's own transaction, once it holds the course's ownership row
 * (`lib/persistence/owner-bound-document-store.ts`).
 *
 * `GET /api/stages` and the routes that open a course by its id keep their own,
 * older rules.
 */
import { DocumentNotFoundError, type DocumentSummary } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';

import { isQueryableSegment } from '@/lib/persistence/document-access';
import { libraryStageIds, summarizeLibraryStages } from '@/lib/persistence/library';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { getPersistenceHooks } from '@/lib/server/persistence-hooks/registry';

async function ownedCourseIds(db: Queryable, ownerId: string): Promise<string[]> {
  const { rows } = await db.query<{ stage_id: string }>(
    'SELECT stage_id FROM stage_meta WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY stage_id',
    [ownerId],
  );
  return rows.map((row) => row.stage_id);
}

/** The ids the host's library names for `principal`; none without a provider. */
async function hostListedIds(db: Queryable, principal: OwnerPrincipal): Promise<string[]> {
  const provider = getPersistenceHooks().library;
  if (!provider) return [];
  return libraryStageIds({
    provider,
    principal,
    queryable: db,
    ownedStageIds: () => ownedCourseIds(db, principal.ownerId),
  });
}

/** Every course `principal` may read: its own, then those the host adds. */
export async function listReadableCourses(
  db: Queryable,
  principal: OwnerPrincipal,
): Promise<DocumentSummary[]> {
  const owned = await ownedCourseIds(db, principal.ownerId);
  const added = await hostListedIds(db, principal);
  return summarizeLibraryStages(db, principal.ownerId, [...owned, ...added]);
}

/**
 * Whether `principal` owns the course it is allowed to read. Throws
 * {@link DocumentNotFoundError}, the same for a missing, a deleted and an
 * unlisted course, when it is not allowed.
 */
export async function authorizeCourseRead(
  db: Queryable,
  principal: OwnerPrincipal,
  courseId: string,
): Promise<{ owned: boolean }> {
  if (isQueryableSegment(courseId)) {
    const { rows } = await db.query<{ owner_id: string }>(
      'SELECT owner_id FROM stage_meta WHERE stage_id = $1 AND deleted_at IS NULL',
      [courseId],
    );
    if (rows[0]?.owner_id === principal.ownerId) return { owned: true };
    if (rows[0] && (await hostListedIds(db, principal)).includes(courseId)) return { owned: false };
  }
  throw new DocumentNotFoundError(courseId, `no such course ${JSON.stringify(courseId)}`);
}
