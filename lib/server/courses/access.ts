/**
 * Which courses a principal may list and read: the one rule the Runtime's
 * course operations go through.
 *
 * | Who                                 | List | Read | Change |
 * |-------------------------------------|------|------|--------|
 * | The course's owner                  | yes  | yes  | yes    |
 * | Whom the host's library lists it to | yes  | yes  | no     |
 * | Anyone else who knows its id        | no   | yes  | no     |
 *
 * Reading is decided by {@link decideDocumentAccess}, the rule of the document
 * route a classroom is opened through, so whoever can open a course from its
 * link can also learn in it. A host can narrow that with
 * `courses.authorizeRead`. A deleted course, one without an ownership row, or
 * one the host refuses, answers as a missing one. A host's {@link LibraryProvider} decides what
 * is listed, never what may be read, and only adds courses: an owner keeps
 * listing its own whatever the provider answers. Changes are not decided here
 * but in the write's own transaction, once it holds the course's ownership row
 * ({@link authorizeCourseWriteIn} and
 * `lib/persistence/owner-bound-document-store.ts`).
 */
import { DocumentNotFoundError, type DocumentSummary } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';

import { decideDocumentAccess, isQueryableSegment } from '@/lib/persistence/document-access';
import { libraryStageIds } from '@/lib/persistence/library';
import type { OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { readStageMeta, type StageMetaRow } from '@/lib/persistence/stage-meta';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { hostAllowsCourseRead } from '@/lib/server/persistence-hooks/course-read';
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

/** A course as the Runtime's list shows it. */
export interface ReadableCourse extends DocumentSummary {
  /** `document_stage_revision.rev`: raised by every write of the course or a scene of it. */
  readonly seq: number;
  /** Whether it is the principal's own. `folderId` is set on those only. */
  readonly owned: boolean;
}

/** Where a page of courses ends: the last course on it, in list order. */
export interface CourseListPosition {
  readonly updatedAt: number;
  readonly id: string;
}

export interface CourseRow extends Record<string, unknown> {
  id: string;
  name: string;
  description: string | null;
  interactive_mode: boolean | null;
  task_engine_mode: boolean | null;
  created_at: number | string;
  updated_at: number | string;
  folder_id: string | null;
  scene_count: string;
  owned: boolean;
  seq: string;
}

/** What a {@link CourseRow} selects, with the principal's owner id as `$1`. */
export const COURSE_COLUMNS = `
  stages.id, stages.name, stages.description, stages.interactive_mode, stages.task_engine_mode,
  stages.created_at, stages.updated_at,
  CASE WHEN meta.owner_id = $1 THEN stages.folder_id END AS folder_id,
  meta.owner_id = $1 AS owned,
  COALESCE((SELECT rev FROM document_stage_revision WHERE stage_id = stages.id), 0)::text AS seq,
  (SELECT COUNT(*) FROM document_scenes WHERE stage_id = stages.id)::text AS scene_count`;

export function readableCourse(row: CourseRow): ReadableCourse {
  return {
    id: row.id,
    seq: Number(row.seq),
    name: row.name,
    ...(row.description === null ? {} : { description: row.description }),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    sceneCount: Number(row.scene_count),
    ...(row.folder_id === null ? {} : { folderId: row.folder_id }),
    ...(row.interactive_mode === null ? {} : { interactiveMode: row.interactive_mode }),
    ...(row.task_engine_mode === null ? {} : { taskEngineMode: row.task_engine_mode }),
    owned: row.owned,
  };
}

/**
 * A page of every course `principal` may read, its own and those the host
 * adds: the last changed first, and by id among those changed at once. Read in
 * one statement, so a page is one state of the database.
 */
export async function listReadableCourses(
  db: Queryable,
  principal: OwnerPrincipal,
  { limit, after }: { limit: number; after?: CourseListPosition },
): Promise<ReadableCourse[]> {
  const added = (await hostListedIds(db, principal)).filter(isQueryableSegment);
  const { rows } = await db.query<CourseRow>(
    `WITH readable AS (
       SELECT stage_id FROM stage_meta WHERE owner_id = $1 AND deleted_at IS NULL
       UNION
       SELECT unnest($2::text[])
     )
     SELECT ${COURSE_COLUMNS}
       FROM readable
       JOIN stage_meta AS meta ON meta.stage_id = readable.stage_id
       JOIN document_stages AS stages ON stages.id = readable.stage_id
      WHERE meta.deleted_at IS NULL
        AND ($3::float8 IS NULL
             OR stages.updated_at < $3::float8
             OR (stages.updated_at = $3::float8 AND stages.id COLLATE "C" > $4::text))
      ORDER BY stages.updated_at DESC, stages.id COLLATE "C"
      LIMIT $5`,
    [principal.ownerId, added, after?.updatedAt ?? null, after?.id ?? '', limit],
  );
  return rows.map(readableCourse);
}

/**
 * Whether `principal` owns the course it is allowed to read. Throws
 * {@link DocumentNotFoundError}, the same for a missing, a deleted and a refused
 * course, when it is not allowed.
 */
export async function authorizeCourseRead(
  db: Queryable,
  principal: OwnerPrincipal,
  courseId: string,
): Promise<{ owned: boolean }> {
  if (!isQueryableSegment(courseId)) throw noSuchCourse(courseId);
  let meta: StageMetaRow | null = null;
  const access = await decideDocumentAccess(
    { kind: 'read', stageId: courseId },
    principal.ownerId,
    async (id) => (meta = await readStageMeta(db, id)),
    // Asked only when a course is created.
    async () => false,
  );
  const ownerId = (meta as StageMetaRow | null)?.ownerId;
  if (access !== 'allow' || ownerId === undefined) throw noSuchCourse(courseId);
  if (!(await hostAllowsCourseRead(principal, { courseId, ownerId }))) throw noSuchCourse(courseId);
  return { owned: ownerId === principal.ownerId };
}

/**
 * Hold the ownership row of a course the transaction's owner may change, or
 * throw {@link DocumentNotFoundError}: for a course another owner has, whether
 * or not the host lists it to this one, as for a missing one.
 */
export async function authorizeCourseWriteIn(
  { db, actor }: OwnerTransaction,
  courseId: string,
): Promise<void> {
  if (isQueryableSegment(courseId)) {
    const { rows } = await db.query(
      `SELECT stage_id FROM stage_meta
        WHERE stage_id = $1 AND owner_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [courseId, actor.ownerId],
    );
    if (rows.length > 0) return;
  }
  throw noSuchCourse(courseId);
}

const noSuchCourse = (courseId: string) =>
  new DocumentNotFoundError(courseId, `no such course ${JSON.stringify(courseId)}`);
