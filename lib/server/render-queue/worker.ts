/**
 * The loop around the jobs this process does itself: course imports and course
 * exports. (`./runner.ts` is the one of the videos, which the render service
 * makes.)
 *
 * PostgreSQL decides who works on a job: a claim takes a lease with a
 * heartbeat, and every write checks the lease. A job whose process died is
 * claimed again once its lease is stale.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '@/lib/logger';

import { JobFailure, JobLeaseLostError } from './job-errors';
import {
  claimJob,
  failRenderJob,
  heartbeatRenderJob,
  parkJob,
  type ClaimedRenderJob,
  type JobKind,
} from './store';

const log = createLogger('JobWorker');

export interface JobWorkerConfig {
  scanIntervalMs: number;
  heartbeatIntervalMs: number;
  /** A lease with an older heartbeat is orphaned and taken over. */
  leaseTtlMs: number;
  /** Times a job is taken up before one that keeps breaking off fails. */
  maxAttempts: number;
}

const CONFIG: JobWorkerConfig = {
  scanIntervalMs: 2000,
  heartbeatIntervalMs: 5000,
  leaseTtlMs: 30_000,
  maxAttempts: 3,
};

export interface JobWorkerHandle {
  /** Look for a job now: one was just queued. */
  wake(): void;
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

export interface JobWorkerOptions<K extends JobKind> {
  kind: K;
  /** The `errorCode` of a job that kept breaking off. */
  failedCode: string;
  /** How many jobs this process works on at once. */
  concurrency: number;
  /**
   * Work on a claimed job until it has succeeded. A {@link JobFailure} ends the
   * job; after any other error it is tried again.
   */
  work(claim: ClaimedRenderJob<K>, signal: AbortSignal): Promise<void>;
  config?: Partial<JobWorkerConfig>;
}

export function startJobWorker<K extends Exclude<JobKind, 'video'>>(
  options: JobWorkerOptions<K>,
): JobWorkerHandle {
  const { kind, failedCode, concurrency, work } = options;
  const workerId = `${process.pid}:${randomUUID()}`;
  const config = { ...CONFIG, ...options.config };
  const stopping = new AbortController();
  const running = new Set<Promise<void>>();
  let scanning: Promise<void> | null = null;
  let again = false;

  /** Work on a claimed job until it ends, or this process has to leave it. */
  const run = async (claim: ClaimedRenderJob<K>): Promise<void> => {
    const { job, lease } = claim;
    const lost = new AbortController();
    const heartbeat = setInterval(() => {
      void heartbeatRenderJob(lease)
        .then((status) => {
          if (status !== 'running') lost.abort(new JobLeaseLostError());
        })
        .catch((error) => log.warn(`${kind} ${job.id}: heartbeat failed`, error));
    }, config.heartbeatIntervalMs);
    heartbeat.unref?.();
    try {
      if (job.attempt > config.maxAttempts) {
        await failRenderJob(lease, failedCode, `Broke off ${config.maxAttempts} times`);
        return;
      }
      await work(claim, AbortSignal.any([stopping.signal, lost.signal]));
      log.info(`${kind} ${job.id}: succeeded`);
    } catch (error) {
      if (error instanceof JobLeaseLostError) {
        log.info(`${kind} ${job.id}: cancelled or taken over`);
      } else if (error instanceof JobFailure) {
        log.warn(`${kind} ${job.id}: ${error.code}: ${error.message}`);
        await failRenderJob(lease, error.code, error.message);
      } else if (stopping.signal.aborted) {
        await parkJob(lease);
      } else if (job.attempt >= config.maxAttempts) {
        log.error(`${kind} ${job.id}: failed`, error);
        const message = error instanceof Error ? error.message : String(error);
        await failRenderJob(lease, failedCode, message);
      } else {
        // Its lease goes stale, and the job is claimed again a little later.
        log.warn(`${kind} ${job.id}: attempt ${job.attempt} broke off`, error);
      }
    } finally {
      clearInterval(heartbeat);
    }
  };

  const claimAll = async () => {
    do {
      again = false;
      while (!stopping.signal.aborted && running.size < concurrency) {
        const claim = await claimJob(kind, workerId, config.leaseTtlMs);
        if (!claim) break;
        const done: Promise<void> = run(claim)
          .catch((error) => log.error(`${kind} ${claim.job.id}: could not record its end`, error))
          .finally(() => {
            running.delete(done);
            scan();
          });
        running.add(done);
      }
    } while (again && !stopping.signal.aborted);
  };
  const scan = () => {
    if (stopping.signal.aborted) return;
    again = true;
    scanning ??= claimAll()
      .catch((error) => log.error(`${kind}: claim scan failed`, error))
      .finally(() => {
        scanning = null;
      });
  };

  const timer = setInterval(scan, config.scanIntervalMs);
  timer.unref?.();
  scan();

  return {
    wake: scan,
    async stop({ timeoutMs = 15_000 } = {}) {
      clearInterval(timer);
      stopping.abort();
      let deadline: NodeJS.Timeout | undefined;
      const late = new Promise((resolve) => (deadline = setTimeout(resolve, timeoutMs)));
      const over = (async () => {
        await scanning;
        await Promise.all(running);
      })();
      await Promise.race([over, late]);
      clearTimeout(deadline);
    },
  };
}
