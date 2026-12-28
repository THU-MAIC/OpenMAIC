import type { RuntimeSession } from '@openmaic/dsl';
import { DocumentWriteRefusedError, type RuntimeStore } from '@openmaic/storage';
import { PgRuntimeStore, type Queryable } from '@openmaic/storage/runtime/pg';
import {
  nodePostgresTransaction,
  type ConnectableQueryable,
} from '@openmaic/storage/server/reference';

import { fenceOwnerWrite } from './owner-merges';
import { guardedServerRuntimeStore } from './runtime-tombstone-guard';

export const GUIDED_KIND = 'guidedStudy';
export const GUIDED_PREFIX = 'guided-study:';

// A browser PBL session can contain several scenes. Serialize the handoff with
// all its writers, including an old tab creating its first session. Always take
// the owner's identity fence first. Different learners do not wait on each other.
export async function lockProjectHistory(db: Queryable, ownerId: string, courseId: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    JSON.stringify(['guided-study', ownerId, courseId]),
  ]);
}

/** Per HTTP request. The storage handler resolves each target session before
 * writing. Keep the other session kinds on their ordinary store path. */
export function guardLegacyProjectWrites(
  inner: RuntimeStore,
  pool: ConnectableQueryable,
): RuntimeStore {
  const transaction = nodePostgresTransaction(pool);
  const legacy = new Map<string, RuntimeSession>();

  function write<T>(
    session: Pick<RuntimeSession, 'stageId' | 'learnerKey' | 'kind'> | undefined,
    apply: (store: RuntimeStore) => Promise<T>,
  ) {
    if (session?.kind !== 'pbl') return apply(inner);
    const { learnerKey, stageId } = session;
    return transaction(async (db) => {
      await fenceOwnerWrite(db, learnerKey, stageId);
      await lockProjectHistory(db, learnerKey, stageId);
      const managed = await db.query(
        'SELECT 1 FROM runtime_sessions WHERE stage_id=$1 AND learner_key=$2 AND kind=$3 LIMIT 1',
        [stageId, learnerKey, GUIDED_KIND],
      );
      if (managed.rows.length) {
        throw new DocumentWriteRefusedError(
          stageId,
          'PROJECT_STUDY_MANAGED',
          'Reload the course to continue this project through the Runtime.',
        );
      }
      const store = new PgRuntimeStore(db, { withTransaction: (run) => run(db) });
      return apply(guardedServerRuntimeStore(store, db));
    });
  }

  return {
    ...inner,
    async getSession(id) {
      const session = await inner.getSession(id);
      if (session?.kind === 'pbl') legacy.set(id, session);
      return session;
    },
    createSession: (init) => write(init, (store) => store.createSession(init)),
    appendRecord: (init, opts) =>
      write(legacy.get(init.sessionId), (store) => store.appendRecord(init, opts)),
    setSessionStatus: (id, status, updatedAt, opts) =>
      write(legacy.get(id), (store) => store.setSessionStatus(id, status, updatedAt, opts)),
    deleteSession: (id) => write(legacy.get(id), (store) => store.deleteSession(id)),
  };
}
