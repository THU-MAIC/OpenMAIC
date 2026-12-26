/**
 * The process-scoped worker of the course imports, started in the Runtime.
 *
 * One import at a time: an import holds one file of its package in memory,
 * and a file may have 200 MB. PostgreSQL decides who works on an import: a
 * claim takes a lease with a heartbeat, and every write checks the lease. An
 * import whose process died is claimed again once the lease is stale and goes
 * on with the files it has not stored yet.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '@/lib/logger';
import { sweepRenderJobs } from '@/lib/server/render-queue/runner';
import { renderQueueConfig } from '@/lib/server/render-queue/config';
import {
  claimImportJob,
  failRenderJob,
  heartbeatRenderJob,
  parkImportJob,
  type ClaimedRenderJob,
} from '@/lib/server/render-queue/store';

import { ImportFailure } from './failure';
import { importCourse, ImportLeaseLostError } from './import';

const log = createLogger('CourseImportRunner');

export interface CourseImportRunnerConfig {
  scanIntervalMs: number;
  heartbeatIntervalMs: number;
  /** A lease with an older heartbeat is orphaned and taken over. */
  leaseTtlMs: number;
  /** Times an import is taken up before one that keeps breaking off fails. */
  maxAttempts: number;
}

const CONFIG: CourseImportRunnerConfig = {
  scanIntervalMs: 2000,
  heartbeatIntervalMs: 5000,
  leaseTtlMs: 30_000,
  maxAttempts: 3,
};

export interface CourseImportRunnerHandle {
  wake(): void;
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

const RUNNER_KEY = Symbol.for('openmaic.course-import.runner');
const runnerState = globalThis as typeof globalThis & {
  [RUNNER_KEY]?: CourseImportRunnerHandle;
};

/** Ask this process's runner to scan now (an import was just queued). */
export function wakeCourseImportRunner(): void {
  runnerState[RUNNER_KEY]?.wake();
}

/** Work on a claimed import until it ends, or this process has to leave it. */
async function run(
  claim: ClaimedRenderJob<'course-import'>,
  stopping: AbortSignal,
  config: CourseImportRunnerConfig,
): Promise<void> {
  const { job, lease } = claim;
  const lost = new AbortController();
  const heartbeat = setInterval(() => {
    void heartbeatRenderJob(lease)
      .then((status) => {
        if (status !== 'running') lost.abort(new ImportLeaseLostError());
      })
      .catch((error) => log.warn(`import ${job.id}: heartbeat failed`, error));
  }, config.heartbeatIntervalMs);
  heartbeat.unref?.();
  try {
    if (job.attempt > config.maxAttempts) {
      await failRenderJob(lease, 'IMPORT_FAILED', `Broke off ${config.maxAttempts} times`);
      return;
    }
    await importCourse(claim, AbortSignal.any([stopping, lost.signal]));
    log.info(`import ${job.id}: succeeded`);
  } catch (error) {
    if (error instanceof ImportLeaseLostError) {
      log.info(`import ${job.id}: cancelled or taken over`);
    } else if (error instanceof ImportFailure) {
      log.warn(`import ${job.id}: ${error.code}: ${error.message}`);
      await failRenderJob(lease, error.code, error.message);
    } else if (stopping.aborted) {
      await parkImportJob(lease);
    } else if (job.attempt >= config.maxAttempts) {
      log.error(`import ${job.id}: failed`, error);
      await failRenderJob(
        lease,
        'IMPORT_FAILED',
        error instanceof Error ? error.message : String(error),
      );
    } else {
      // Its lease goes stale, and the import is claimed again a little later.
      log.warn(`import ${job.id}: attempt ${job.attempt} broke off`, error);
    }
  } finally {
    clearInterval(heartbeat);
  }
}

export function startCourseImportRunner(
  options: { config?: Partial<CourseImportRunnerConfig> } = {},
): CourseImportRunnerHandle {
  const workerId = `${process.pid}:${randomUUID()}`;
  const config = { ...CONFIG, ...options.config };
  const stopping = new AbortController();
  let working: Promise<void> | null = null;
  let again = false;

  const work = async () => {
    do {
      again = false;
      while (!stopping.signal.aborted) {
        const claim = await claimImportJob(workerId, config.leaseTtlMs);
        if (!claim) break;
        await run(claim, stopping.signal, config);
      }
    } while (again && !stopping.signal.aborted);
  };
  const scan = () => {
    if (stopping.signal.aborted) return;
    if (working) {
      again = true;
      return;
    }
    working = work()
      .catch((error) => log.error('claim scan failed', error))
      .finally(() => {
        working = null;
      });
  };

  const timer = setInterval(scan, config.scanIntervalMs);
  timer.unref?.();
  // For the exports too: this runner is always there, theirs only with a render service.
  const sweepTimer = setInterval(() => {
    void sweepRenderJobs(renderQueueConfig()).catch((error) => log.warn('sweep failed', error));
  }, renderQueueConfig().sweepIntervalMs);
  sweepTimer.unref?.();
  scan();

  const handle: CourseImportRunnerHandle = {
    wake: scan,
    async stop({ timeoutMs = 15_000 } = {}) {
      if (runnerState[RUNNER_KEY] === handle) delete runnerState[RUNNER_KEY];
      clearInterval(timer);
      clearInterval(sweepTimer);
      stopping.abort();
      let deadline: NodeJS.Timeout | undefined;
      const late = new Promise((resolve) => (deadline = setTimeout(resolve, timeoutMs)));
      await Promise.race([working, late]);
      clearTimeout(deadline);
    },
  };
  runnerState[RUNNER_KEY] = handle;
  return handle;
}
