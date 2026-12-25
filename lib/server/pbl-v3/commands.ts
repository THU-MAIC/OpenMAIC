import 'server-only';

import type { PoolClient } from 'pg';
import { fenceOwnerWrite } from '@/lib/persistence/owner-merges';
import {
  acceptCommandIn,
  findAcceptedCommand,
  type AcceptedCommand,
  type KeyedCommand,
} from '@/lib/persistence/runtime-commands';
import { SandboxError } from '@/lib/sandbox/errors';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { authorizeProjectCourse } from './study-access';
import type { LearningStore } from './store';

export interface StudyAdmission {
  readonly principal: OwnerPrincipal;
  readonly command: KeyedCommand;
  readonly courseId: string;
  receipt?: AcceptedCommand;
}

// A concurrent submission may have won the key after our initial lookup.
// Unwind the pending operation before it can make another external call.
class AlreadyAccepted extends Error {
  constructor(readonly receipt: AcceptedCommand) {
    super('Study command already accepted');
  }
}

/**
 * Use the study's existing short transaction for the receipt and the change.
 * The study lock can span remote preparation, but this transaction never does.
 * A build or test is accepted with its frozen input, before dispatch, so its later
 * dispatch acknowledgement is a separate write under the same study lock.
 */
export async function studyTransaction<T>(
  store: LearningStore,
  admission: StudyAdmission | undefined,
  apply: (db: PoolClient) => Promise<T>,
  createdId?: (value: T) => string,
): Promise<T> {
  if (!admission || admission.receipt) return store.transaction(apply);
  const { principal, command, courseId } = admission;
  const { ownerId } = principal;
  const committed = await store.transaction(async (db) => {
    await fenceOwnerWrite(db, ownerId);
    let result!: T;
    const receipt = await acceptCommandIn(
      { db, actor: { source: 'request', ownerId, principal } },
      command,
      async () => {
        await authorizeProjectCourse(db, principal, courseId);
        result = await apply(db);
        const id = command.target ?? createdId?.(result);
        if (!id) throw new Error('Missing study target');
        const { rows } = await db.query<{ revision: number }>(
          `SELECT revision FROM pbl_v3_studies
             WHERE id=$1 AND owner_id=$2 AND stage_id=$3 AND (NOT is_reset OR $4)`,
          [id, ownerId, courseId, command.action === 'reset'],
        );
        if (!rows[0])
          throw new SandboxError('PBL_NOT_FOUND', 404, 'Learning session is unavailable.');
        return { id, seq: rows[0].revision };
      },
    );
    if (receipt.duplicate) throw new AlreadyAccepted(receipt);
    return { receipt, result };
  });
  admission.receipt = committed.receipt;
  return committed.result;
}

/** Check current read access even when no operation will be executed. */
export async function applyStudyCommand(
  store: LearningStore,
  admission: StudyAdmission,
  execute: () => Promise<unknown>,
): Promise<{ receipt: AcceptedCommand; result?: unknown }> {
  const { principal, command } = admission;
  const earlier = await findAcceptedCommand(store.pool, principal.ownerId, command);
  if (earlier) return { receipt: earlier };
  try {
    const result = await execute();
    // Opening an existing study, or finding an older per-study receipt, may
    // have made no change. Bind the new key to that already durable result.
    if (!admission.receipt) {
      await studyTransaction(
        store,
        admission,
        async () => result,
        (study) => {
          if (
            !study ||
            typeof study !== 'object' ||
            !('id' in study) ||
            typeof study.id !== 'string'
          )
            throw new Error('Missing study id');
          return study.id;
        },
      );
    }
    return { receipt: admission.receipt!, result };
  } catch (error) {
    if (error instanceof AlreadyAccepted) return { receipt: error.receipt };
    // The worker can settle an accepted execution even if dispatch or its
    // acknowledgement failed. Retrying must find the same frozen input.
    if (admission.receipt && (command.action === 'evaluate' || command.action === 'compile'))
      return { receipt: admission.receipt };
    throw error;
  }
}
