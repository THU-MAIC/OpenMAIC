/** What an owner sees of its course exports. */
import { renderQueueConfig } from '@/lib/server/render-queue/config';
import {
  listRenderJobs,
  renderQueuePersistence,
  type RenderJob,
  type RenderJobStatus,
} from '@/lib/server/render-queue/store';
import type { ExportList, ExportSnapshot, ExportStatus } from '@/runtime/contract/schema/exports';

const STATUS: Record<RenderJobStatus, ExportStatus> = {
  // Only jobs with an archive are uploaded, and only videos dispatched.
  uploading: 'queued',
  queued: 'queued',
  dispatched: 'exporting',
  running: 'exporting',
  succeeded: 'succeeded',
  failed: 'failed',
  cancelled: 'cancelled',
};

export function exportSnapshot(job: RenderJob<'export'>): ExportSnapshot {
  const { courseId, format, name } = job.options!;
  return {
    id: job.id,
    seq: job.seq,
    courseId,
    format,
    name,
    status: STATUS[job.status],
    progress: job.progress,
    ...(job.status === 'failed' ? { errorCode: job.errorCode ?? 'EXPORT_FAILED' } : {}),
    ...(job.status === 'succeeded' ? { bytes: job.outputBytes } : {}),
    ...(job.notices ? { notices: job.notices } : {}),
    createdAt: job.createdAt.getTime(),
    ...(job.finishedAt
      ? { expiresAt: job.finishedAt.getTime() + renderQueueConfig().retentionMs }
      : {}),
  };
}

export async function readExports(ownerId: string): Promise<ExportList> {
  const { pool } = await renderQueuePersistence();
  const jobs = await listRenderJobs(pool, 'export', ownerId);
  return { exports: jobs.map(exportSnapshot) };
}
