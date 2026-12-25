/**
 * What a learner has in a course that is one state rather than a log: where it
 * is, and its attempt at a quiz. Each is one record in a session of the runtime
 * store, replaced by the next, so saving it often leaves nothing behind.
 */
import { randomUUID } from 'node:crypto';

import type { RuntimeRecord, RuntimeSession } from '@openmaic/dsl';
import { RUNTIME_DSL_VERSION } from '@openmaic/dsl';
import type { Queryable } from '@openmaic/storage/document/pg';

export interface LearnerRecord {
  readonly sessionId: string;
  /** The seq of the record it replaces, or null for the first of a new session. */
  readonly replaces: number | null;
  readonly kind: string;
  readonly courseId: string;
  readonly ownerId: string;
  readonly sceneId: string;
  readonly actionIndex?: number;
  readonly payload: RuntimeRecord['payload'];
  readonly status: RuntimeSession['status'];
  /** When it was written, and a new session begun, as an ISO time. */
  readonly at: string;
}

/** One writer of a learner's state at a time: two would each begin a session. */
export async function lockLearnerState(db: Queryable, ...state: string[]): Promise<void> {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(state)]);
}

/** Write the record in the caller's transaction, which holds the session or the lock above. */
export async function putLearnerRecord(db: Queryable, record: LearnerRecord): Promise<void> {
  const { sessionId, status, at, sceneId } = record;
  if (record.replaces === null) {
    const session: RuntimeSession = {
      id: sessionId,
      runtimeDslVersion: RUNTIME_DSL_VERSION,
      kind: record.kind,
      stageId: record.courseId,
      learnerKey: record.ownerId,
      status,
      createdAt: at,
      updatedAt: at,
    };
    await db.query(
      `INSERT INTO runtime_sessions
         (id, stage_id, learner_key, kind, status, created_at, updated_at, data)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7::jsonb)`,
      [
        sessionId,
        record.courseId,
        record.ownerId,
        record.kind,
        status,
        at,
        JSON.stringify(session),
      ],
    );
  } else {
    await db.query('DELETE FROM runtime_records WHERE session_id = $1', [sessionId]);
    await db.query(
      `UPDATE runtime_sessions
          SET status = $2, updated_at = $3,
              data = data || jsonb_build_object('status', $2::text, 'updatedAt', $3::text)
        WHERE id = $1`,
      [sessionId, status, at],
    );
  }
  const stored: RuntimeRecord = {
    id: `${record.kind}-${randomUUID()}`,
    sessionId,
    seq: (record.replaces ?? -1) + 1,
    sceneId,
    ...(record.actionIndex === undefined ? {} : { actionIndex: record.actionIndex }),
    createdAt: at,
    payload: record.payload,
  };
  await db.query(
    `INSERT INTO runtime_records (id, session_id, seq, scene_id, created_at, data)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [stored.id, sessionId, stored.seq, sceneId, at, JSON.stringify(stored)],
  );
}
