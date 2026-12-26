/** What an owner sees of its course imports. */
import { renderQueueConfig } from '@/lib/server/render-queue/config';
import {
  listRenderJobs,
  renderQueuePersistence,
  type RenderJob,
  type RenderJobStatus,
} from '@/lib/server/render-queue/store';
import type { ImportList, ImportSnapshot, ImportStatus } from '@/runtime/contract/schema/imports';
import { RENDER_PART_BYTES } from '@/runtime/contract/schema/renders';

const STATUS: Record<RenderJobStatus, ImportStatus> = {
  uploading: 'uploading',
  queued: 'queued',
  // Only an export is dispatched.
  dispatched: 'importing',
  running: 'importing',
  succeeded: 'succeeded',
  failed: 'failed',
  cancelled: 'cancelled',
};

export function importSnapshot(job: RenderJob<'course-import'>): ImportSnapshot {
  const { retentionMs, staleUploadMs } = renderQueueConfig();
  return {
    id: job.id,
    seq: job.seq,
    name: job.options!.name,
    status: STATUS[job.status],
    progress: job.progress,
    ...(job.status === 'succeeded' ? { courseId: job.id } : {}),
    ...(job.status === 'failed' ? { errorCode: job.errorCode ?? 'IMPORT_FAILED' } : {}),
    createdAt: job.createdAt.getTime(),
    ...(job.finishedAt ? { expiresAt: job.finishedAt.getTime() + retentionMs } : {}),
    ...(job.status === 'uploading'
      ? {
          upload: {
            partBytes: RENDER_PART_BYTES,
            receivedParts: job.inputParts.length,
            expiresAt: job.updatedAt.getTime() + staleUploadMs,
          },
        }
      : {}),
  };
}

export async function readImports(ownerId: string): Promise<ImportList> {
  const { pool } = await renderQueuePersistence();
  const jobs = await listRenderJobs(pool, 'course-import', ownerId);
  return { imports: jobs.map(importSnapshot) };
}
