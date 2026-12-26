import type { ExportSource } from '@/lib/server/course-export/commands';
import { videoPackage } from '@/lib/server/course-export/video';
import { deleteRenderParts, renderJobBytes, writeRenderParts } from './bytes';
import { JobLeaseLostError } from './job-errors';
import {
  HELD,
  leaseParams,
  readJobSource,
  renderQueuePersistence,
  type ClaimedRenderJob,
} from './store';

/** A finished package has notices, even when all counts are zero. Until then
 * every part is tracked for cleanup but none may be dispatched. */
export async function prepareRenderInput({ job, lease }: ClaimedRenderJob, signal: AbortSignal) {
  if (job.notices) return;
  const { pool, withTransaction } = await renderQueuePersistence();
  const params = leaseParams(lease);
  const held = `${HELD} AND status='queued' AND notices IS NULL`;
  if (job.inputParts.length) {
    await withTransaction(async (tx) => {
      const reset = await tx.query(
        `UPDATE render_jobs SET input_parts='[]' WHERE ${held} RETURNING id`,
        params,
      );
      if (!reset.rows.length) throw new JobLeaseLostError();
      await deleteRenderParts(await renderJobBytes(tx, job.id, 'input'), job.inputParts);
    });
    job.inputParts = [];
  }
  const source = await readJobSource<ExportSource>(lease);
  if (!source) throw new JobLeaseLostError();
  const { courseId, name, ...options } = job.options!;
  const pieces = async function* () {
    const result = yield* videoPackage({
      ownerId: job.ownerId,
      source,
      courseId,
      name,
      options,
      signal,
      progress: async () => signal.throwIfAborted(),
    });
    job.notices = result.notices;
  };
  const total = await writeRenderParts(
    job.id,
    pieces(),
    async (part, _bytes, tx) => {
      signal.throwIfAborted();
      const saved = await tx.query(
        `UPDATE render_jobs SET input_parts=input_parts || $4::jsonb WHERE ${held} RETURNING id`,
        [...params, JSON.stringify([part])],
      );
      if (saved.rows.length) job.inputParts.push(part);
      return !!saved.rows.length;
    },
    'input',
  );
  signal.throwIfAborted();
  if (total === null) throw new JobLeaseLostError();
  const finished = await pool.query(
    `UPDATE render_jobs SET notices=$4::jsonb, source=NULL WHERE ${held} RETURNING id`,
    [...params, JSON.stringify(job.notices)],
  );
  if (!finished.rows.length) throw new JobLeaseLostError();
}
