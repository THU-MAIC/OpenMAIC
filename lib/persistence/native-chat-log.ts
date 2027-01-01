import {
  migrateRuntime,
  RUNTIME_DSL_VERSION,
  type RuntimeRecord,
  type RuntimeSession,
  validateRuntimeRecord,
  validateRuntimeSession,
} from '@openmaic/dsl';
import { RuntimeSessionExistsError, type RuntimeStore } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/runtime/pg';

import {
  nodePostgresTransaction,
  type ConnectableQueryable,
} from '@openmaic/storage/server/reference';

import {
  GUIDED_KIND,
  GUIDED_PREFIX,
  guardLegacyProjectWrites,
  lockProjectHistory,
} from './guided-study-log';
import { fenceOwnerWrite } from './owner-merges';
import { guardedServerRuntimeStore, isQueryableStageId } from './runtime-tombstone-guard';

export const NATIVE_CHAT_KIND = 'nativeConversation';
export const NATIVE_CHAT_PREFIX = 'native-conversation:';

const QUIZ_ATTEMPT_KIND = 'quizAttempt';

/**
 * Only for createStorageHttpHandler. Its single-session operations, including
 * writes and record reads, resolve getSession first. Reserve the whole ID
 * space even before a log exists so ordinary sessions cannot occupy it.
 *
 * Quiz attempts are taken and graded through `/v1/courses/{id}/quizzes`. Here
 * they are out of reach, so that a page of an earlier version that is still
 * open cannot write a grade of its own; only the one-time import of what
 * browsers kept before the server did (`importing`) still writes them.
 */
export function runtimeForPersistenceHttp(
  inner: RuntimeStore,
  db: ConnectableQueryable,
  { importing = false } = {},
): RuntimeStore {
  const reserved = (session: Pick<RuntimeSession, 'id' | 'kind'>) =>
    session.kind === NATIVE_CHAT_KIND ||
    session.id.startsWith(NATIVE_CHAT_PREFIX) ||
    session.kind === GUIDED_KIND ||
    session.id.startsWith(GUIDED_PREFIX) ||
    (session.kind === QUIZ_ATTEMPT_KIND && !importing);
  const store = guardLegacyProjectWrites(guardedServerRuntimeStore(inner, db), db);
  return {
    ...store,
    async createSession(init) {
      if (reserved(init)) throw new RuntimeSessionExistsError(init.id);
      return store.createSession(init);
    },
    async getSession(id) {
      if (id.startsWith(NATIVE_CHAT_PREFIX) || id.startsWith(GUIDED_PREFIX)) return undefined;
      const session = await store.getSession(id);
      return session && !reserved(session) ? session : undefined;
    },
    async listSessions(stageId, learnerKey) {
      const sessions = await store.listSessions(stageId, learnerKey);
      return sessions.filter((session) => !reserved(session));
    },
    async deleteLearnerRuntime(stageId, learnerKey) {
      if (!isQueryableStageId(stageId) || !isQueryableStageId(learnerKey)) return;
      // The SDK bulk clear skips getSession. Keep the exclusion in the DELETE
      // itself so a concurrent private create cannot slip past a preflight.
      await nodePostgresTransaction(db)(async (tx) => {
        await fenceOwnerWrite(tx, learnerKey, stageId);
        await lockProjectHistory(tx, learnerKey, stageId);
        await tx.query(
          `DELETE FROM runtime_sessions
            WHERE stage_id = $1 AND learner_key = $2
              AND kind <> $3 AND NOT starts_with(id, $4)
              AND kind <> $5 AND NOT starts_with(id, $6)
              AND (kind <> 'pbl' OR NOT EXISTS (
                SELECT 1 FROM runtime_sessions
                 WHERE stage_id=$1 AND learner_key=$2 AND kind=$5))`,
          [stageId, learnerKey, NATIVE_CHAT_KIND, NATIVE_CHAT_PREFIX, GUIDED_KIND, GUIDED_PREFIX],
        );
      });
    },
  };
}

interface NativeChatRead {
  stageId: string;
  learnerKey: string;
  sessionId: string;
  afterSeq: number | null;
  throughSeq?: number;
  limit: number;
}

function validSeq(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Internal storage records only. The caller supplies the authenticated
 * learner and a trusted instance ID, never a client-selected log to execute.
 * Null precedes record zero. Carry throughSeq across pages of one catch-up.
 */
export async function readNativeChatPage(
  db: Queryable,
  { stageId, learnerKey, sessionId, afterSeq, throughSeq, limit }: NativeChatRead,
): Promise<{ records: RuntimeRecord[]; throughSeq: number | null } | undefined> {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 64 ||
    (afterSeq !== null && !validSeq(afterSeq)) ||
    (throughSeq !== undefined && !validSeq(throughSeq))
  ) {
    throw new RangeError('Invalid Native chat page');
  }
  if (
    !sessionId.startsWith(NATIVE_CHAT_PREFIX) ||
    !isQueryableStageId(sessionId) ||
    !isQueryableStageId(stageId) ||
    !isQueryableStageId(learnerKey)
  )
    return undefined;

  // One snapshot for course visibility, learner ownership, tail and page.
  // As for document reads, a learner need not be the author of the course.
  const { rows } = await db.query<{
    session: RuntimeSession;
    tail: string | null;
    entries: [number, RuntimeRecord][];
  }>(
    `SELECT s.data AS session,
            (SELECT max(seq) FROM runtime_records WHERE session_id = s.id) AS tail,
            ARRAY(SELECT jsonb_build_array(seq, data)
                    FROM runtime_records
                   WHERE session_id = s.id AND seq > $5 AND seq <= $6
                   ORDER BY seq LIMIT $7) AS entries
       FROM runtime_sessions s
       JOIN stage_meta m ON m.stage_id = s.stage_id AND m.deleted_at IS NULL
      WHERE s.id = $1 AND s.stage_id = $2 AND s.learner_key = $3 AND s.kind = $4`,
    [
      sessionId,
      stageId,
      learnerKey,
      NATIVE_CHAT_KIND,
      afterSeq ?? -1,
      throughSeq ?? Number.MAX_SAFE_INTEGER,
      limit,
    ],
  );
  const row = rows[0];
  if (!row) return undefined;
  const session = migrateRuntime(row.session) as RuntimeSession;
  if (
    !validateRuntimeSession(session).valid ||
    session.runtimeDslVersion !== RUNTIME_DSL_VERSION ||
    session.id !== sessionId ||
    session.kind !== NATIVE_CHAT_KIND ||
    session.stageId !== stageId ||
    session.learnerKey !== learnerKey
  ) {
    throw new Error('Invalid Native chat session');
  }

  const tail = row.tail === null ? -1 : Number(row.tail);
  const end = throughSeq ?? tail;
  const after = afterSeq ?? -1;
  if (
    !Number.isSafeInteger(tail) ||
    end > tail ||
    after > end ||
    row.entries.length !== Math.min(limit, end - after)
  ) {
    throw new Error('Native chat history no longer covers this page');
  }
  const records = row.entries.map(([seq, record], index) => {
    if (
      !validateRuntimeRecord(record).valid ||
      record.sessionId !== sessionId ||
      seq !== after + index + 1 ||
      record.seq !== seq
    ) {
      throw new Error('Invalid Native chat record');
    }
    return record;
  });
  return { records, throughSeq: end === -1 ? null : end };
}
