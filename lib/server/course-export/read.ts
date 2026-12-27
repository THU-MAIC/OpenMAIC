/** What an owner sees of its course exports. */
import { getRenderServiceCapability } from '@/lib/server/render-service';
import { renderQueueConfig } from '@/lib/server/render-queue/config';
import {
  listRenderJobs,
  renderJobQueuePosition,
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

export async function exportSnapshot(job: RenderJob<'export' | 'video'>): Promise<ExportSnapshot> {
  const { courseId, format, name } = job.options!;
  return {
    id: job.id,
    seq: job.seq,
    courseId,
    format,
    name,
    status: STATUS[job.status],
    progress: job.progress,
    ...(job.kind === 'video' && job.status === 'queued'
      ? { queuePosition: await renderJobQueuePosition(job) }
      : {}),
    ...(job.status === 'failed' ? { errorCode: job.errorCode ?? 'EXPORT_FAILED' } : {}),
    ...(job.status === 'succeeded' ? { bytes: job.outputBytes } : {}),
    ...(job.status === 'succeeded' && job.notices ? { notices: job.notices } : {}),
    createdAt: job.createdAt.getTime(),
    ...(job.finishedAt
      ? { expiresAt: job.finishedAt.getTime() + renderQueueConfig().retentionMs }
      : {}),
  };
}

export async function readExports(ownerId: string): Promise<ExportList> {
  const { pool } = await renderQueuePersistence();
  const [jobs, service] = await Promise.all([
    listRenderJobs(pool, 'export', ownerId),
    getRenderServiceCapability(),
  ]);
  return {
    videoAvailable: Boolean(service.video),
    exports: await Promise.all(jobs.map(exportSnapshot)),
  };
}
