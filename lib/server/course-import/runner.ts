/**
 * The process-scoped worker of the course imports, started in the Runtime.
 *
 * One import at a time: an import holds one file of its package in memory,
 * and a file may have 200 MB. One that was interrupted goes on with the files
 * it has not stored yet.
 */
import { createLogger } from '@/lib/logger';
import { sweepRenderJobs } from '@/lib/server/render-queue/runner';
import { renderQueueConfig } from '@/lib/server/render-queue/config';
import {
  startJobWorker,
  type JobWorkerConfig,
  type JobWorkerHandle,
} from '@/lib/server/render-queue/worker';

import { importCourse } from './import';

const log = createLogger('CourseImportRunner');

const RUNNER_KEY = Symbol.for('openmaic.course-import.runner');
const runnerState = globalThis as typeof globalThis & { [RUNNER_KEY]?: JobWorkerHandle };

/** Ask this process's runner to scan now (an import was just queued). */
export function wakeCourseImportRunner(): void {
  runnerState[RUNNER_KEY]?.wake();
}

export function startCourseImportRunner(
  options: { config?: Partial<JobWorkerConfig> } = {},
): JobWorkerHandle {
  const worker = startJobWorker({
    kind: 'course-import',
    failedCode: 'IMPORT_FAILED',
    concurrency: 1,
    work: importCourse,
    ...options,
  });
  // For all kinds of jobs: this runner is always there, that of the videos only
  // with a render service.
  const sweepTimer = setInterval(() => {
    void sweepRenderJobs(renderQueueConfig()).catch((error) => log.warn('sweep failed', error));
  }, renderQueueConfig().sweepIntervalMs);
  sweepTimer.unref?.();

  const handle: JobWorkerHandle = {
    wake: worker.wake,
    async stop(stopOptions) {
      if (runnerState[RUNNER_KEY] === handle) delete runnerState[RUNNER_KEY];
      clearInterval(sweepTimer);
      await worker.stop(stopOptions);
    },
  };
  runnerState[RUNNER_KEY] = handle;
  return handle;
}
