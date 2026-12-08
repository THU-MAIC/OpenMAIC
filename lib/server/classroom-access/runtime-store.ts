import type { RuntimeStore } from '@openmaic/storage';
import { RuntimeStageNotFoundError } from '@openmaic/storage';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { canAccessClassroom, hasClassroomAccessPolicy, classroomPrincipal } from './index';

/** Recheck admission on every operation, including already-created sessions. */
export function withClassroomRuntimePolicy(
  inner: RuntimeStore,
  principal?: OwnerPrincipal,
): RuntimeStore {
  if (!hasClassroomAccessPolicy()) return inner;
  async function session(id: string) {
    const row = await inner.getSession(id);
    return row &&
      (!principal || row.learnerKey === principal.ownerId) &&
      (await canAccessClassroom(
        row.stageId,
        'runtime',
        principal ?? (await classroomPrincipal(row.learnerKey)),
      ))
      ? row
      : undefined;
  }
  async function requireSession(id: string) {
    const row = await session(id);
    if (!row) throw new RuntimeStageNotFoundError(id);
    return row;
  }
  return {
    ...inner,
    async createSession(init) {
      if (principal && init.learnerKey !== principal.ownerId)
        throw new RuntimeStageNotFoundError(init.stageId);
      if (
        !(await canAccessClassroom(
          init.stageId,
          'runtime',
          principal ?? (await classroomPrincipal(init.learnerKey)),
        ))
      )
        throw new RuntimeStageNotFoundError(init.stageId);
      return inner.createSession(init);
    },
    getSession: session,
    async listSessions(stageId, learnerKey) {
      if (principal && learnerKey !== principal.ownerId) return [];
      return (await canAccessClassroom(
        stageId,
        'runtime',
        principal ?? (await classroomPrincipal(learnerKey)),
      ))
        ? inner.listSessions(stageId, learnerKey)
        : [];
    },
    async setSessionStatus(id, ...args) {
      await requireSession(id);
      return inner.setSessionStatus(id, ...args);
    },
    async appendRecord(init, options) {
      await requireSession(init.sessionId);
      return inner.appendRecord(init, options);
    },
    async listRecords(id, options) {
      return (await session(id)) ? inner.listRecords(id, options) : [];
    },
    // Cleanup remains possible after revocation; the HTTP layer still enforces learner ownership.
  };
}
