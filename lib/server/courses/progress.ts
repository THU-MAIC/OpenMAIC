/**
 * Where a learner left a course: one position per learner and course, in the
 * learner's `playback` session of the runtime store, whose rows a claim moves
 * (`lib/persistence/owner-claims.ts`) and the deletion of a course removes.
 *
 * The last write stands, whichever tab or device it came from. It is written
 * again and again while a lecture plays, so it is no command (those keep a row
 * each, for good), the record before is replaced instead of appended to, and
 * no notification stream is woken.
 */
import { randomUUID } from 'node:crypto';

import type { RuntimeRecord, RuntimeSession } from '@openmaic/dsl';
import { RUNTIME_DSL_VERSION } from '@openmaic/dsl';
import type { Queryable } from '@openmaic/storage/document/pg';

import { fenceOwnerWrite } from '@/lib/persistence/owner-merges';
import { runTransaction, type TransactionSource } from '@/lib/persistence/owner-transaction';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

import { authorizeCourseRead } from './access';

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
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      JSON.stringify([KIND, ownerId, courseId]),
    ]);
    // Taken with the lock held, so the last writer also has the latest time.
    const now = new Date();
    const at = now.toISOString();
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
    const sessionId = kept?.id ?? `${KIND}-${randomUUID()}`;
    if (kept) {
      await db.query('DELETE FROM runtime_records WHERE session_id = $1', [sessionId]);
      await db.query(
        `UPDATE runtime_sessions
            SET updated_at = $2, data = jsonb_set(data, '{updatedAt}', to_jsonb($2::text))
          WHERE id = $1`,
        [sessionId, at],
      );
    } else {
      const session: RuntimeSession = {
        id: sessionId,
        runtimeDslVersion: RUNTIME_DSL_VERSION,
        kind: KIND,
        stageId: courseId,
        learnerKey: ownerId,
        status: 'active',
        createdAt: at,
        updatedAt: at,
      };
      await db.query(
        `INSERT INTO runtime_sessions
           (id, stage_id, learner_key, kind, status, created_at, updated_at, data)
         VALUES ($1, $2, $3, $4, 'active', $5, $5, $6::jsonb)`,
        [sessionId, courseId, ownerId, KIND, at, JSON.stringify(session)],
      );
    }
    if (merged.length > 0) {
      await db.query('DELETE FROM runtime_sessions WHERE id = ANY($1::text[])', [
        merged.map(({ id }) => id),
      ]);
    }
    const record: RuntimeRecord = {
      id: `${KIND}-${randomUUID()}`,
      sessionId,
      seq: Number(kept?.seq ?? -1) + 1,
      sceneId,
      actionIndex,
      createdAt: at,
      payload: {},
    };
    await db.query(
      `INSERT INTO runtime_records (id, session_id, seq, scene_id, created_at, data)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [record.id, sessionId, record.seq, sceneId, at, JSON.stringify(record)],
    );
    return { sceneId, actionIndex, updatedAt: now.getTime() };
  });
}
