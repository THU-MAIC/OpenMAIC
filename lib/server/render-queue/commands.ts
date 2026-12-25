/**
 * An export from its registration to the queue, as the Runtime contract has it:
 * the commands, each applied once per idempotency key, and the parts of the
 * archive. A refusal is thrown as a {@link RenderCommandError}, and gives the
 * key back. From `queued` on the job is the runner's (`./runner.ts`).
 */
import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { isRenderServiceConfigured } from '@/lib/server/render-service';
import {
  RENDER_ARCHIVE_MAX_BYTES,
  RENDER_PART_BYTES,
  type RegisterRenderBody,
} from '@/runtime/contract/schema/renders';

import { hasRenderQueueStorage, renderPartOf, storeRenderPart } from './bytes';
import { renderQueueConfig } from './config';
import { wakeRenderQueueRunner } from './runner';
import {
  appendRenderInputPart,
  cancelRenderJob,
  createRenderJob,
  queueRenderJob,
  readRenderJob,
  renderQueuePersistence,
  type RenderAdmissionRefusal,
  type RenderJob,
} from './store';

export type RenderRefusal =
  | RenderAdmissionRefusal
  | 'RENDER_UNAVAILABLE'
  /** Unknown, another owner's, expired, or an upload that was given up. */
  | 'RENDER_NOT_FOUND'
  | 'INVALID_SIZE'
  | 'INVALID_PART'
  | 'UPLOAD_INCOMPLETE';

export class RenderCommandError extends Error {
  constructor(readonly code: RenderRefusal) {
    super(`Render command refused: ${code}`);
    this.name = 'RenderCommandError';
  }
}

async function transact<T>(
  principal: OwnerPrincipal,
  body: (tx: OwnerTransaction) => Promise<T>,
): Promise<T> {
  await renderQueuePersistence();
  return withOwnerTransaction({ source: 'request', ownerId: principal.ownerId, principal }, body);
}

/** Apply a command; `apply` answers the job's id. */
function once(
  principal: OwnerPrincipal,
  command: { action: string; target?: string; key: string; request?: unknown },
  apply: (tx: OwnerTransaction) => Promise<string>,
): Promise<AcceptedCommand> {
  return transact(principal, (tx) =>
    acceptCommandIn(tx, { type: 'render', ...command }, async () => {
      const id = await apply(tx);
      const { rows } = await tx.db.query<{ seq: string }>(
        'SELECT seq FROM render_jobs WHERE id = $1',
        [id],
      );
      return { id, seq: Number(rows[0]!.seq) };
    }),
  );
}

async function lockJob({ db, actor }: OwnerTransaction, id: string): Promise<RenderJob> {
  const job = await readRenderJob(db, id, actor.ownerId, true);
  if (!job) throw new RenderCommandError('RENDER_NOT_FOUND');
  return job;
}

export async function registerRenderOnce(
  principal: OwnerPrincipal,
  key: string,
  options: RegisterRenderBody,
): Promise<AcceptedCommand> {
  if (!isRenderServiceConfigured() || !(await hasRenderQueueStorage())) {
    throw new RenderCommandError('RENDER_UNAVAILABLE');
  }
  if (options.bytes > RENDER_ARCHIVE_MAX_BYTES) throw new RenderCommandError('INVALID_SIZE');
  const { maxJobs, maxJobsPerOwner } = renderQueueConfig();
  return once(principal, { action: 'register', key, request: options }, async ({ db, actor }) => {
    const { ownerId } = actor;
    const admitted = await createRenderJob(db, { ownerId, options, maxJobs, maxJobsPerOwner });
    if ('refused' in admitted) throw new RenderCommandError(admitted.refused);
    return admitted.id;
  });
}

/** Store part `number` (from 1) of the archive, the one after those received. */
export async function receiveRenderPart(
  principal: OwnerPrincipal,
  id: string,
  number: number,
  bytes: Buffer,
): Promise<RenderJob> {
  const part = renderPartOf(bytes);
  /** Whether the part is still to be stored. */
  const isNew = (job: RenderJob): boolean => {
    if (job.status !== 'uploading') throw new RenderCommandError('RENDER_NOT_FOUND');
    const left = job.options!.bytes - (number - 1) * RENDER_PART_BYTES;
    if (left <= 0 || part.bytes !== Math.min(RENDER_PART_BYTES, left)) {
      throw new RenderCommandError('INVALID_PART');
    }
    const received = job.inputParts[number - 1];
    if (received && received.hash !== part.hash) throw new RenderCommandError('INVALID_PART');
    if (number > job.inputParts.length + 1) throw new RenderCommandError('UPLOAD_INCOMPLETE');
    return !received;
  };
  const { pool } = await renderQueuePersistence();
  const job = await readRenderJob(pool, id, principal.ownerId);
  if (!job) throw new RenderCommandError('RENDER_NOT_FOUND');
  // Before the bytes go anywhere; the transaction checks again.
  if (!isNew(job)) return job;
  return storeRenderPart(id, 'input', part, bytes, (store) =>
    transact(principal, async (tx) => {
      const locked = await lockJob(tx, id);
      if (!isNew(locked)) return locked;
      await appendRenderInputPart(tx.db, id, part);
      await store(tx.db);
      return { ...locked, inputParts: [...locked.inputParts, part], updatedAt: new Date() };
    }),
  );
}

export function completeRenderOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(principal, { action: 'complete', target: id, key }, async (tx) => {
    const { status, inputParts, options } = await lockJob(tx, id);
    if (status === 'cancelled' || status === 'failed') {
      throw new RenderCommandError('RENDER_NOT_FOUND');
    }
    if (status !== 'uploading') return id;
    const received = inputParts.reduce((total, part) => total + part.bytes, 0);
    if (received !== options!.bytes) throw new RenderCommandError('UPLOAD_INCOMPLETE');
    await queueRenderJob(tx.db, id);
    tx.afterCommit(wakeRenderQueueRunner);
    return id;
  });
}

export function cancelRenderOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(principal, { action: 'cancel', target: id, key }, async (tx) => {
    await lockJob(tx, id);
    await cancelRenderJob(tx.db, id);
    tx.afterCommit(wakeRenderQueueRunner);
    return id;
  });
}
