/**
 * A job from its registration to the queue, as the Runtime contract has it:
 * the commands, each applied once per idempotency key ({@link jobCommands}),
 * and the parts of the archive of those that have one ({@link uploadedJobs}).
 * Each kind registers its own jobs. A refusal by the queue or the host gives
 * the key back. From `queued` on the job is its runner's (`./runner.ts`,
 * `./worker.ts`).
 */
import { randomUUID } from 'node:crypto';

import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { ResourceType } from '@/runtime/contract/schema/common';
import { RENDER_PART_BYTES } from '@/runtime/contract/schema/imports';

import {
  deleteRenderParts,
  renderJobBytes,
  hasRenderQueueStorage,
  renderPartOf,
  storeRenderPart,
} from './bytes';
import {
  appendRenderInputPart,
  cancelRenderJob,
  createRenderJob,
  queueRenderJob,
  readRenderJob,
  renderQueuePersistence,
  type JobKind,
  type JobOptions,
  type RenderAdmissionRefusal,
  type RenderJob,
} from './store';

export type RenderRefusal =
  | RenderAdmissionRefusal
  | 'RENDER_UNAVAILABLE'
  /** The byte store cannot hold the files of a job. */
  | 'STORAGE_UNSUPPORTED'
  /** Unknown, another owner's, expired, or an upload that was given up. */
  | 'NOT_FOUND'
  | 'FOLDER_NOT_FOUND'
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

/** Create the job of a registration, or refuse it at a limit. */
export async function admitJob<K extends JobKind>(
  { db, actor }: OwnerTransaction,
  kind: K,
  options: JobOptions[K],
  { maxJobs, maxJobsPerOwner }: { maxJobs: number; maxJobsPerOwner: number },
  {
    id = randomUUID(),
    source,
  }: {
    id?: string;
    /** What to work on, for a job without an archive: it is queued at once. */
    source?: unknown;
  } = {},
): Promise<string> {
  if (!(await hasRenderQueueStorage())) throw new RenderCommandError('STORAGE_UNSUPPORTED');
  const { ownerId } = actor;
  const limits = { kind, ownerId, maxJobs, maxJobsPerOwner };
  const admitted = await createRenderJob(db, { id, options, source, ...limits });
  if ('refused' in admitted) throw new RenderCommandError(admitted.refused);
  return admitted.id;
}

/** The commands of one kind of job; `type` is its resource in the contract. */
export function jobCommands<K extends JobKind>(kind: K, type: ResourceType, wake: () => void) {
  /** Apply a command; `apply` answers the job's id. */
  function once(
    principal: OwnerPrincipal,
    command: { action: string; target?: string; key: string; request?: unknown },
    apply: (tx: OwnerTransaction) => Promise<string>,
  ): Promise<AcceptedCommand> {
    return transact(principal, (tx) =>
      acceptCommandIn(tx, { type, ...command }, async () => {
        const id = await apply(tx);
        const { rows } = await tx.db.query<{ seq: string }>(
          'SELECT seq FROM render_jobs WHERE id = $1',
          [id],
        );
        return { id, seq: Number(rows[0]!.seq) };
      }),
    );
  }

  async function lockJob({ db, actor }: OwnerTransaction, id: string): Promise<RenderJob<K>> {
    const job = await readRenderJob(db, kind, id, actor.ownerId, true);
    if (!job) throw new RenderCommandError('NOT_FOUND');
    return job;
  }

  return {
    once,
    lockJob,
    cancel(principal: OwnerPrincipal, key: string, id: string): Promise<AcceptedCommand> {
      return once(principal, { action: 'cancel', target: id, key }, async (tx) => {
        const job = await lockJob(tx, id);
        if ((await cancelRenderJob(tx.db, id)) && job.kind === 'video') {
          // Keep the remote job id for cancellation retries, not its media.
          await deleteRenderParts(await renderJobBytes(tx.db, id, 'input'), job.inputParts);
          await deleteRenderParts(await renderJobBytes(tx.db, id, 'output'), job.outputParts);
          await tx.db.query(
            "UPDATE render_jobs SET source=NULL,input_parts='[]',output_parts='[]',output_bytes=0 WHERE id=$1",
            [id],
          );
        }
        tx.afterCommit(wake);
        return id;
      });
    },
  };
}

/** {@link jobCommands} of a kind whose client sends an archive. */
export function uploadedJobs<K extends 'course-import'>(
  kind: K,
  type: ResourceType,
  wake: () => void,
) {
  const commands = jobCommands(kind, type, wake);
  const { once, lockJob } = commands;
  return {
    ...commands,

    /** Store part `number` (from 1) of the archive, the one after those received. */
    async receivePart(
      principal: OwnerPrincipal,
      id: string,
      number: number,
      bytes: Buffer,
    ): Promise<RenderJob<K>> {
      const part = renderPartOf(bytes);
      /** Whether the part is still to be stored. */
      const isNew = (job: RenderJob<K>): boolean => {
        if (job.status !== 'uploading') throw new RenderCommandError('NOT_FOUND');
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
      const job = await readRenderJob(pool, kind, id, principal.ownerId);
      if (!job) throw new RenderCommandError('NOT_FOUND');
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
    },

    complete(principal: OwnerPrincipal, key: string, id: string): Promise<AcceptedCommand> {
      return once(principal, { action: 'complete', target: id, key }, async (tx) => {
        const { status, inputParts, options } = await lockJob(tx, id);
        if (status === 'cancelled' || status === 'failed') {
          throw new RenderCommandError('NOT_FOUND');
        }
        if (status !== 'uploading') return id;
        const received = inputParts.reduce((total, part) => total + part.bytes, 0);
        if (received !== options!.bytes) throw new RenderCommandError('UPLOAD_INCOMPLETE');
        await queueRenderJob(tx.db, id);
        tx.afterCommit(wake);
        return id;
      });
    },
  };
}
