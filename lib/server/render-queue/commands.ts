/**
 * A job from its registration to the queue, as the Runtime contract has it:
 * the commands, each applied once per idempotency key ({@link jobCommands}),
 * and the parts of the archive of those that have one ({@link uploadedJobs}).
 * Each kind registers its own jobs. A refusal by the queue or the host gives
 * the key back. From `queued` on the job is its runner's (`./runner.ts`,
 * `./worker.ts`).
 */
import { randomUUID } from 'node:crypto';
import { admitExport, asksAboutExports } from '@/lib/server/generation-run-hooks/export';
import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import {
  acceptCommandIn,
  findAcceptedCommand,
  type AcceptedCommand,
} from '@/lib/persistence/runtime-commands';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { isRenderServiceConfigured } from '@/lib/server/render-service';
import type { ResourceType } from '@/runtime/contract/schema/common';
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
  checkRenderLimits,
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
        await lockJob(tx, id);
        await cancelRenderJob(tx.db, id);
        tx.afterCommit(wake);
        return id;
      });
    },
  };
}

/** {@link jobCommands} of a kind whose client sends an archive. */
export function uploadedJobs<K extends Exclude<JobKind, 'export'>>(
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

export const renders = uploadedJobs('video', 'render', () => wakeRenderQueueRunner());

export async function registerRenderOnce(
  principal: OwnerPrincipal,
  key: string,
  options: RegisterRenderBody,
  headers: Headers,
): Promise<AcceptedCommand> {
  if (!isRenderServiceConfigured() || !(await hasRenderQueueStorage())) {
    throw new RenderCommandError('RENDER_UNAVAILABLE');
  }
  if (options.bytes > RENDER_ARCHIVE_MAX_BYTES) throw new RenderCommandError('INVALID_SIZE');
  const limits = renderQueueConfig();
  const command = { action: 'register', key, request: options };
  const id = randomUUID();
  if (asksAboutExports()) {
    // No transaction or queue lock while the host answers. The write checks both again.
    const { pool } = await renderQueuePersistence();
    const { ownerId } = principal;
    const earlier = await findAcceptedCommand(pool, ownerId, { type: 'render', ...command });
    if (earlier) return earlier;
    const refused = await checkRenderLimits(pool, { kind: 'video', ownerId, ...limits });
    if (refused) throw new RenderCommandError(refused);
    await admitExport({ principal, renderId: id, options: { ...options }, headers });
  }
  return renders.once(principal, command, (tx) => admitJob(tx, 'video', options, limits, { id }));
}
