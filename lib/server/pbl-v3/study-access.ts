import 'server-only';

import { DocumentNotFoundError } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';

import { SandboxError } from '@/lib/sandbox/errors';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import { principalFromStoredOwner } from '@/lib/server/identity/stored-owner';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

import { LearningStore } from './store';

const unavailable = () =>
  new SandboxError('PBL_NOT_FOUND', 404, 'Learning session is unavailable.');

export async function readableProjectAuthor(
  db: Queryable,
  principal: OwnerPrincipal,
  stageId: string,
) {
  try {
    const { owned } = await authorizeCourseRead(db, principal, stageId);
    if (owned) return principal.ownerId;
    // Read only the published scene and its retained assets with this owner.
    // All work and progress continue to use the caller's own identity.
    const { rows } = await db.query<{ owner_id: string }>(
      'SELECT owner_id FROM stage_meta WHERE stage_id=$1 AND deleted_at IS NULL',
      [stageId],
    );
    return rows[0]?.owner_id ?? null;
  } catch (error) {
    if (error instanceof DocumentNotFoundError) return null;
    throw error;
  }
}

export async function authorizeProjectCourse(
  db: Queryable,
  principal: OwnerPrincipal,
  stageId: string,
) {
  const authorId = await readableProjectAuthor(db, principal, stageId);
  if (!authorId) throw unavailable();
  return authorId;
}

/** A worker must be able to recheck a share without borrowing request credentials. */
export async function authorizeStudyWorker(db: Queryable, ownerId: string, stageId: string) {
  try {
    await authorizeCourseRead(db, principalFromStoredOwner(ownerId), stageId);
  } catch (error) {
    if (!(error instanceof DocumentNotFoundError)) throw error;
    throw new SandboxError(
      'PBL_BACKGROUND_ACCESS_REQUIRED',
      403,
      'This course must be available to the learner for background study.',
    );
  }
}

/** A study belongs to one learner even when the containing course is shared. */
export async function authorizeStudy(
  principal: OwnerPrincipal,
  id: string,
  includeReset = false,
): Promise<{ stageId: string; revision: number; environmentId: string | null }> {
  const { pool } = await LearningStore.open();
  const { rows } = await pool.query<{
    stage_id: string;
    revision: number;
    environment_id: string | null;
  }>(
    'SELECT stage_id, revision, environment_id FROM pbl_v3_studies WHERE id=$1 AND owner_id=$2 AND (NOT is_reset OR $3)',
    [id, principal.ownerId, includeReset],
  );
  if (!rows[0]) throw unavailable();
  await authorizeProjectCourse(pool, principal, rows[0].stage_id);
  return {
    stageId: rows[0].stage_id,
    revision: rows[0].revision,
    environmentId: rows[0].environment_id,
  };
}
