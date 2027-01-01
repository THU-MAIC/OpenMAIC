/**
 * Where a learner left a course: one position per learner and course, in the
 * learner's `playback` session of the runtime store, whose rows a claim moves
 * (`lib/persistence/owner-claims.ts`) and the deletion of a course removes.
 *
 * The last write stands, whichever tab or device it came from. It is written
 * again and again while a lecture plays, so it is no command (those keep a row
 * each, for good), and no notification stream is woken.
 */
import { randomUUID } from 'node:crypto';

import type { Queryable } from '@openmaic/storage/document/pg';

import { fenceOwnerWrite } from '@/lib/persistence/owner-merges';
import { runTransaction, type TransactionSource } from '@/lib/persistence/owner-transaction';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

import { authorizeCourseRead } from './access';
import { lockLearnerState, putLearnerRecord } from './learner-record';

const KIND = 'playback';

export interface LearningPosition {
  readonly sceneId: string;
  readonly actionIndex: number;
  /** Milliseconds since 1970. */
  readonly updatedAt: number;
}

/** The newest position: a claim can leave a learner two sessions of one course. */
export async function readLearningPosition(
  db: Queryable,
  principal: OwnerPrincipal,
  courseId: string,
): Promise<LearningPosition | null> {
  await authorizeCourseRead(db, principal, courseId);
  const { rows } = await db.query<{ scene_id: string; action_index: string; created_at: string }>(
    `SELECT records.scene_id, records.data ->> 'actionIndex' AS action_index, records.created_at
       FROM runtime_sessions AS sessions
       JOIN runtime_records AS records ON records.session_id = sessions.id
      WHERE sessions.stage_id = $1 AND sessions.learner_key = $2 AND sessions.kind = $3
        AND records.scene_id IS NOT NULL
      ORDER BY records.created_at DESC, records.seq DESC
      LIMIT 1`,
    [courseId, principal.ownerId, KIND],
  );
  const row = rows[0];
  return row
    ? {
        sceneId: row.scene_id,
        actionIndex: Number(row.action_index ?? 0),
        updatedAt: Date.parse(row.created_at),
      }
    : null;
}

export async function saveLearningPosition(
  principal: OwnerPrincipal,
  courseId: string,
  { sceneId, actionIndex }: Pick<LearningPosition, 'sceneId' | 'actionIndex'>,
): Promise<LearningPosition> {
  const { ownerId } = principal;
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  return runTransaction(pool as unknown as TransactionSource, async (db) => {
    await fenceOwnerWrite(db, ownerId, courseId);
    await authorizeCourseRead(db, principal, courseId);
    // One writer at a time: two tabs would each start a session otherwise.
    await lockLearnerState(db, KIND, ownerId, courseId);
    // Taken with the lock held, so the last writer also has the latest time.
    const now = new Date();
    const { rows } = await db.query<{ id: string; seq: string }>(
      `SELECT sessions.id, COALESCE(MAX(records.seq), -1)::text AS seq
         FROM runtime_sessions AS sessions
         LEFT JOIN runtime_records AS records ON records.session_id = sessions.id
        WHERE sessions.stage_id = $1 AND sessions.learner_key = $2 AND sessions.kind = $3
        GROUP BY sessions.id
        ORDER BY sessions.created_at, sessions.id`,
      [courseId, ownerId, KIND],
    );
    const [kept, ...merged] = rows;
    if (merged.length > 0) {
      await db.query('DELETE FROM runtime_sessions WHERE id = ANY($1::text[])', [
        merged.map(({ id }) => id),
      ]);
    }
    await putLearnerRecord(db, {
      sessionId: kept?.id ?? `${KIND}-${randomUUID()}`,
      replaces: kept ? Number(kept.seq) : null,
      kind: KIND,
      courseId,
      ownerId,
      sceneId,
      actionIndex,
      payload: {},
      status: 'active',
      at: now.toISOString(),
    });
    return { sceneId, actionIndex, updatedAt: now.getTime() };
  });
}
