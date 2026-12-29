/**
 * The edit of a course: pages written, moved and removed, fields of the course
 * and of its outline, applied together or not at all.
 *
 * It says which fields of a page it changes, and they are set on the page as it
 * is stored at that moment, under the course's ownership row, which every writer
 * of the course takes (`owner-bound-document-store.ts`). So edits of different
 * pages, or of different fields of a page, both stay; of the same field the last
 * edit to arrive stands across editors. Within one editor, an older save or
 * retry must never overtake a newer snapshot.
 */
import { encodeJson } from '@openmaic/storage/pg-json';

import type { AppStage } from '@/lib/document-store/persistence-types';
import { validateAppScene } from '@/lib/document-store/validators';
import {
  isStorableText,
  type CourseEdit,
  type FieldPatch,
} from '@/lib/persistence/owner-bound-document-store';
import { hashRequest } from '@/lib/persistence/runtime-commands';
import { withOwnerDocuments } from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { AppScene } from '@/lib/types/stage';
import type { EditCourseBody } from '@/runtime/contract';

import { authorizeCourseWriteIn } from './access';

/** The edit is not one a course can take, whatever is stored. */
export class InvalidCourseEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCourseEditError';
  }
}

/** Set by the server, or by a command of their own. */
const FIXED_STAGE_FIELDS = ['id', 'name', 'createdAt', 'updatedAt'];
const FIXED_OUTLINE_FIELDS = ['createdAt', 'updatedAt'];

/** What PostgreSQL cannot hold in a text becomes U+FFFD: one such character must not block a save. */
const storable = <T>(value: T): T => JSON.parse(encodeJson(value, 'course edit')) as T;

function fields(
  name: string,
  patch: Record<string, unknown> | undefined,
  fixed: readonly string[],
): FieldPatch | undefined {
  if (!patch) return undefined;
  const refused = fixed.find((field) => Object.hasOwn(patch, field));
  if (refused) throw new InvalidCourseEditError(`${name}.${refused} cannot be set by an edit`);
  return Object.keys(patch).length > 0 ? storable(patch) : undefined;
}

/** The edit as the store takes it, or {@link InvalidCourseEditError}. Reads nothing. */
export function checkCourseEdit(courseId: string, body: EditCourseBody): CourseEdit<AppScene> {
  const { scenes = [], moved = [], removed = [] } = body;
  const named = new Set<string>();
  for (const id of [...scenes.map(({ id }) => id), ...moved.map(({ id }) => id), ...removed]) {
    if (!isStorableText(id)) throw new InvalidCourseEditError('a page id cannot be stored');
    if (named.has(id)) throw new InvalidCourseEditError('a page is named twice');
    named.add(id);
  }
  const orders = new Set<number>();
  const takeOrder = (order: number) => {
    if (orders.has(order)) throw new InvalidCourseEditError('two pages have the same order');
    orders.add(order);
  };
  for (const { order } of moved) takeOrder(order);
  const written = scenes.map(({ id, changed, content }, index) => {
    const scene = storable(content) as unknown as AppScene;
    const check = validateAppScene(scene);
    if (!check.valid) {
      const { path, message } = check.errors[0]!;
      throw new InvalidCourseEditError(`scenes[${index}].content${path}: ${message}`);
    }
    if (scene.id !== id || scene.stageId !== courseId) {
      throw new InvalidCourseEditError(`scenes[${index}].content belongs to another page`);
    }
    if (!changed || changed.includes('order')) takeOrder(scene.order);
    return { scene, ...(changed ? { changed } : {}) };
  });
  return {
    scenes: written,
    moved,
    removed,
    stage: fields('stage', body.stage, FIXED_STAGE_FIELDS) as FieldPatch<AppStage> | undefined,
    outline: fields('outline', body.outline, FIXED_OUTLINE_FIELDS),
  };
}

/** Apply an edit to a course of the owner's, and answer the revision the course has then. */
export function editCourse(
  principal: OwnerPrincipal,
  courseId: string,
  body: EditCourseBody,
): Promise<{ seq: number }> {
  const edit = checkCourseEdit(courseId, body);
  return withOwnerDocuments(principal, async (documents, tx) => {
    await authorizeCourseWriteIn(tx, courseId);
    // The ownership row serializes the check with the edit. Roll back both
    // on failure. Keep one watermark per editor, never a copy of the text.
    const order = body.saveOrder;
    const apply =
      !order ||
      (
        await tx.db.query(
          `INSERT INTO resource_revisions AS r (owner_id, resource_type, resource_id, seq)
       VALUES ($1, 'course-editor', $2, $3)
       ON CONFLICT (owner_id, resource_type, resource_id)
       DO UPDATE SET seq = EXCLUDED.seq, updated_at = now()
       WHERE r.seq < EXCLUDED.seq
       RETURNING seq`,
          [tx.actor.ownerId, hashRequest([courseId, order.writer]), order.sequence],
        )
      ).rows.length > 0;
    if (apply) await documents.editDocument(courseId, edit);
    const { rows } = await tx.db.query<{ rev: string }>(
      'SELECT rev FROM document_stage_revision WHERE stage_id = $1',
      [courseId],
    );
    return { seq: Number(rows[0]?.rev ?? 0) };
  });
}
