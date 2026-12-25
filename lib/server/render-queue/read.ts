/**
 * What an owner sees of its video exports: the list with whether another one
 * can be made, and one export.
 */
import { getRenderServiceCapability, isRenderServiceConfigured } from '@/lib/server/render-service';
import {
  RENDER_PART_BYTES,
  type RenderList,
  type RenderSnapshot,
  type RenderStatus,
} from '@/runtime/contract/schema/renders';

import { hasRenderQueueStorage } from './bytes';
import { renderQueueConfig } from './config';
import {
  countUnfinishedRenderJobs,
  listRenderJobs,
  renderJobQueuePosition,
  renderQueuePersistence,
  type RenderJob,
  type RenderJobStatus,
} from './store';

const STATUS: Record<RenderJobStatus, RenderStatus> = {
  uploading: 'uploading',
  queued: 'queued',
  dispatched: 'queued',
  running: 'rendering',
  succeeded: 'succeeded',
  failed: 'failed',
  cancelled: 'cancelled',
};

export async function renderSnapshot(job: RenderJob): Promise<RenderSnapshot> {
  const { retentionMs, staleUploadMs } = renderQueueConfig();
  const { courseId, name } = job.options!;
  return {
    id: job.id,
    seq: job.seq,
    courseId,
    name,
    status: STATUS[job.status],
    progress: job.progress,
    ...(job.status === 'queued' ? { queuePosition: await renderJobQueuePosition(job) } : {}),
    ...(job.status === 'failed' ? { errorCode: job.errorCode ?? 'RENDER_FAILED' } : {}),
    ...(job.status === 'succeeded' ? { bytes: job.outputBytes } : {}),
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

/** `available`: the render service answers, and the byte store can hold a job. */
export async function readRenders(ownerId: string): Promise<RenderList> {
  if (!isRenderServiceConfigured()) return { available: false, accepting: false, renders: [] };
  const { pool } = await renderQueuePersistence();
  const [service, storage, unfinished, jobs] = await Promise.all([
    getRenderServiceCapability(),
    hasRenderQueueStorage(),
    countUnfinishedRenderJobs(),
    listRenderJobs(pool, 'video', ownerId),
  ]);
  const available = service.enabled && storage;
  return {
    available,
    accepting: available && unfinished < renderQueueConfig().maxJobs,
    renders: await Promise.all(jobs.map(renderSnapshot)),
  };
}
