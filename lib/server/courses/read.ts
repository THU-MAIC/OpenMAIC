/**
 * The state of one course for whoever may read it (`./access.ts`): the
 * snapshot, which lists its pages with their revisions, and the pages
 * themselves. Both throw `DocumentNotFoundError` for any other course. And the
 * folders an owner files its courses in.
 */
import { DocumentNotFoundError, type DocumentFolder } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';

import { readResourceRevisions } from '@/lib/persistence/resource-revisions';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { SceneBatch } from '@/lib/persistence/owner-bound-document-store';
import {
  getOwnerScopedDocumentStore,
  ownerDocumentsRead,
} from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { AppScene } from '@/lib/types/stage';

import {
  authorizeCourseRead,
  COURSE_COLUMNS,
  readableCourse,
  type CourseRow,
  type ReadableCourse,
} from './access';

export interface CoursePage {
  readonly id: string;
  readonly order: number;
  /** `document_scene_revision.rev`: raised by every write of the page. */
  readonly seq: number;
  readonly title: string;
  readonly type: string;
}

export interface CourseSnapshot extends ReadableCourse {
  readonly generationComplete: boolean;
  readonly scenes: CoursePage[];
}

/** One statement, so the pages listed are those of the course at its `seq`. */
export async function readCourseSnapshot(
  db: Queryable,
  principal: OwnerPrincipal,
  courseId: string,
): Promise<CourseSnapshot> {
  await authorizeCourseRead(db, principal, courseId);
  const { rows } = await db.query<
    CourseRow & { generation_complete: boolean; scenes: CoursePage[] | string }
  >(
    `SELECT ${COURSE_COLUMNS},
            meta.generation_complete OR COALESCE(
              (SELECT data -> 'generationComplete' = 'true'::jsonb
                 FROM document_outlines WHERE stage_id = stages.id), false) AS generation_complete,
            COALESCE((
              SELECT json_agg(json_build_object(
                       'id', scenes.id, 'order', scenes.scene_order,
                       'seq', COALESCE(revisions.rev, 0),
                       'title', COALESCE(scenes.data ->> 'title', ''),
                       'type', COALESCE(scenes.data ->> 'type', ''))
                       ORDER BY scenes.scene_order, scenes.id)
                FROM document_scenes AS scenes
                LEFT JOIN document_scene_revision AS revisions
                  ON revisions.stage_id = scenes.stage_id AND revisions.scene_id = scenes.id
               WHERE scenes.stage_id = stages.id), '[]'::json) AS scenes
       FROM document_stages AS stages
       JOIN stage_meta AS meta ON meta.stage_id = stages.id
      WHERE stages.id = $2 AND meta.deleted_at IS NULL`,
    [principal.ownerId, courseId],
  );
  const row = rows[0];
  if (!row) throw new DocumentNotFoundError(courseId, 'the course was deleted');
  const scenes = typeof row.scenes === 'string' ? JSON.parse(row.scenes) : row.scenes;
  return { ...readableCourse(row), generationComplete: row.generation_complete, scenes };
}

/** A batch of pages ends before the one that would pass 8 MiB. */
const BATCH_BYTES = 8 * 1024 * 1024;
/** The largest single page, or course of an older format, that is loaded: twice a full save. */
const MAX_LOAD_BYTES = 64 * 1024 * 1024;

export async function readCourseScenes(
  db: Queryable,
  principal: OwnerPrincipal,
  courseId: string,
  sceneIds: readonly string[],
  /** `db` is an open transaction. Reading on another connection could wait for one forever. */
  { inTransaction = false } = {},
): Promise<SceneBatch<AppScene>> {
  await authorizeCourseRead(db, principal, courseId);
  const store = inTransaction
    ? ownerDocumentsRead(db, principal)
    : await getOwnerScopedDocumentStore(principal);
  const batch = await store.readScenes(courseId, sceneIds, {
    batchBytes: BATCH_BYTES,
    maxBytes: MAX_LOAD_BYTES,
  });
  if (!batch) throw new DocumentNotFoundError(courseId, 'the course was deleted');
  return batch;
}

export async function listOwnFolders(
  principal: OwnerPrincipal,
): Promise<(DocumentFolder & { seq: number })[]> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const db = pool as unknown as Queryable;
  // The numbers first: a folder renamed in between is newer than its number
  // says, so a client that follows the numbers still reads it again.
  const seqs = await readResourceRevisions(db, principal.ownerId, 'folder');
  const folders = await (await getOwnerScopedDocumentStore(principal)).listFolders();
  return folders.map((folder) => ({ ...folder, seq: seqs.get(folder.id) ?? 0 }));
}
