/** Following a job of the Runtime that goes on without the page. */
import type { RuntimeApiError } from '@/runtime/contract/generated/sdk';
import { pause } from '@/lib/utils/resumable-upload';
import { isAnswerLost } from '@/lib/utils/runtime-command';

const POLL_INTERVAL_MS = 3000;

/**
 * Read a job until it has ended, telling `onProgress` where it is. The job
 * does not depend on this page: while the server cannot be reached, it is
 * asked again.
 */
export async function followJob<Job extends { readonly status: string }>(
  read: () => Promise<Job>,
  onProgress: (job: Job) => void,
  signal?: AbortSignal,
): Promise<Job> {
  for (;;) {
    const job = await read().catch((error: unknown) => {
      if (isAnswerLost(error) || (error as RuntimeApiError).status === 503) return null;
      throw error;
    });
    if (job && ['succeeded', 'failed', 'cancelled'].includes(job.status)) return job;
    if (job && !signal?.aborted) onProgress(job);
    await pause(POLL_INTERVAL_MS, signal);
  }
}
