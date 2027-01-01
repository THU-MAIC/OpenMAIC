/**
 * The process-scoped generation run worker: every application process runs
 * one, whether or not the agent runtime is enabled, because classic
 * generation is the default product.
 *
 * It follows the agent runner's loop (`lib/server/agent-runtime/runner.ts`):
 * scan for claimable runs up to a local concurrency, execute each under a
 * heartbeat, and abort the local execution as soon as the heartbeat finds the
 * lease gone. PostgreSQL decides who executes a run; this process only keeps
 * its own count.
 */
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { randomUUID } from 'node:crypto';

import { createLogger } from '@/lib/logger';

import { isDatabaseConnectionError } from '@/lib/persistence/database-connection';
import { resolveAssetPendingTtlMs } from '@/lib/persistence/asset-pending-ttl';

import { generationRunConfig, type GenerationRunConfig } from './config';
import { executeGenerationRun } from './engine';
import { defaultRunStepServices, type RunStepServices } from './services';
import {
  claimNextGenerationRun,
  compactFinishedGenerationRuns,
  confirmDueGenerationRunOutlines,
  heartbeatGenerationRun,
  keepGenerationRunAssetsAlive,
  readGenerationRunState,
  releaseGenerationRunLease,
  refuseGenerationRunExecution,
  type ClaimedRun,
} from './store';

const log = createLogger('GenerationRunner');

const RUNNER_KEY = Symbol.for('openmaic.generation-runs.runner');
const runnerState = globalThis as typeof globalThis & {
  [RUNNER_KEY]?: GenerationRunnerHandle;
};

/** What a timer reports of a failure: a lost connection is already logged, and the next tick tries again. */
const warnUnlessDisconnected = (message: string) => (error: unknown) => {
  if (!isDatabaseConnectionError(error)) log.warn(message, error);
};

/** Ask this process's runner to scan now (a command just released a run). */
export function wakeGenerationRunner(): void {
  runnerState[RUNNER_KEY]?.wake();
}

export interface GenerationRunnerHandle {
  workerId: string;
  /** Scan now (a command released a run). */
  wake(): void;
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

export interface GenerationRunnerOptions {
  services?: RunStepServices;
  workerId?: string;
  /** Overrides of the configuration (tests). */
  config?: Partial<GenerationRunConfig>;
}

/** Execute one claimed run to its next stop, under a heartbeat. Exported for the contract tests. */
export async function runClaimedGenerationRun(
  claim: ClaimedRun,
  services: RunStepServices,
  abort: AbortController,
  heartbeatIntervalMs: number,
): Promise<string> {
  // A run that gave its lease up itself (it waits for a command, paused or
  // ended) is not one that lost it.
  let released = false;
  const heartbeat = setInterval(() => {
    void heartbeatGenerationRun(claim.lease)
      .then((held) => {
        if (!held && !released && !abort.signal.aborted) {
          abort.abort();
          // A run whose course was deleted ended on purpose; anything else
          // (another worker took it over) is worth a warning.
          void readGenerationRunState(claim.run.id)
            .catch(() => null)
            .then((state) => {
              if (state === 'ended') {
                log.info(`run ${claim.run.id}: ended (its course was deleted); stopping`);
              } else {
                log.warn(`run ${claim.run.id}: lease lost; aborting local execution`);
              }
            });
        }
      })
      .catch(warnUnlessDisconnected(`run ${claim.run.id}: heartbeat failed`));
  }, heartbeatIntervalMs);
  heartbeat.unref?.();
  try {
    return await executeGenerationRun(claim, {
      services,
      signal: abort.signal,
      onLeaseReleased: () => {
        released = true;
      },
    });
  } catch (error) {
    if (!(error instanceof ModelAuthorizationError)) throw error;
    return await refuseGenerationRunExecution(claim.lease, {
      message: error.message,
      errorCode: error.code,
      statusCode: error.httpStatus,
    });
  } finally {
    clearInterval(heartbeat);
  }
}

export function startGenerationRunner(
  options: GenerationRunnerOptions = {},
): GenerationRunnerHandle {
  const workerId = options.workerId ?? `${process.pid}:${randomUUID()}`;
  const services = options.services ?? defaultRunStepServices;
  const running = new Map<
    string,
    { chatVideo: boolean; abort: AbortController; done: Promise<void> }
  >();
  let stopping = false;
  let scanning = false;
  let rescan = false;

  const scan = async (): Promise<void> => {
    if (stopping) return;
    if (scanning) {
      rescan = true;
      return;
    }
    scanning = true;
    try {
      do {
        rescan = false;
        const config = { ...generationRunConfig(), ...options.config };
        // Outlines whose countdown ran out are confirmed first, so this scan
        // claims those runs too.
        await confirmDueGenerationRunOutlines().catch(
          warnUnlessDisconnected('confirming due outlines failed'),
        );
        // A conversation waiting on a video cannot take a course's execution slot.
        for (const chatVideo of [false, true]) {
          while (
            !stopping &&
            [...running.values()].filter((job) => job.chatVideo === chatVideo).length <
              config.maxConcurrent
          ) {
            const claim = await claimNextGenerationRun(workerId, {
              chatVideo,
              leaseTtlMs: config.leaseTtlMs,
              maxTakeovers: config.maxTakeovers,
            });
            if (!claim) break;
            if (stopping || running.has(claim.run.id)) {
              // Stopping, or this process still executes the run under a lease
              // that went stale (its heartbeat stalled) and the claim just took
              // it over: hand the claim back. The stale execution is fenced and
              // stops at its next commit; the next scan claims the run afresh.
              running.get(claim.run.id)?.abort.abort();
              await releaseGenerationRunLease(claim.lease, { undoTakeover: claim.takeover }).catch(
                () => undefined,
              );
              // Not again in this scan: the stale execution settles first.
              break;
            }
            log.info(
              `claimed ${claim.run.id} (generation ${claim.lease.generation}${claim.takeover ? ', takeover' : ''})`,
            );
            const abort = new AbortController();
            const done = runClaimedGenerationRun(claim, services, abort, config.heartbeatIntervalMs)
              .then(async (outcome) => {
                log.info(`run ${claim.run.id}: ${outcome}`);
                if (outcome === 'interrupted' && stopping) {
                  // A clean park: the next claim resumes from the last checkpoint.
                  await releaseGenerationRunLease(claim.lease).catch(() => undefined);
                }
              })
              .catch((error) => {
                log.error(`run ${claim.run.id} crashed`, error);
              })
              .finally(() => {
                running.delete(claim.run.id);
                if (!stopping) void scan();
              });
            running.set(claim.run.id, { chatVideo, abort, done });
          }
        }
      } while (rescan && !stopping);
    } catch (error) {
      if (!isDatabaseConnectionError(error)) log.error('claim scan failed', error);
    } finally {
      scanning = false;
    }
  };

  const config = { ...generationRunConfig(), ...options.config };
  const timer = setInterval(() => void scan(), config.scanIntervalMs);
  timer.unref?.();
  // Finished runs are compacted once their grace period is over.
  const sweep = () =>
    void compactFinishedGenerationRuns(config.finishedRetentionMs).catch(
      warnUnlessDisconnected('finished run compaction failed'),
    );
  const sweepTimer = setInterval(sweep, config.compactionIntervalMs);
  sweepTimer.unref?.();
  // The allocations live runs hold (material images, media stored for a
  // scene not written yet) are kept from expiring, well within their window.
  const pendingTtlMs = resolveAssetPendingTtlMs();
  const keepAlive = () =>
    void keepGenerationRunAssetsAlive(pendingTtlMs).catch(
      warnUnlessDisconnected('keeping run assets alive failed'),
    );
  const keepAliveTimer = setInterval(
    keepAlive,
    Math.max(1000, Math.min(config.compactionIntervalMs, Math.floor(pendingTtlMs / 4))),
  );
  keepAliveTimer.unref?.();
  keepAlive();
  void scan();
  log.info(
    `generation runner ${workerId} started (scan=${config.scanIntervalMs}ms, ` +
      `heartbeat=${config.heartbeatIntervalMs}ms, leaseTtl=${config.leaseTtlMs}ms, ` +
      `maxConcurrent=${config.maxConcurrent})`,
  );

  const handle: GenerationRunnerHandle = {
    workerId,
    wake: () => void scan(),
    async stop(stopOptions) {
      stopping = true;
      if (runnerState[RUNNER_KEY] === handle) delete runnerState[RUNNER_KEY];
      clearInterval(timer);
      clearInterval(sweepTimer);
      clearInterval(keepAliveTimer);
      for (const execution of running.values()) execution.abort.abort();
      const deadline = Date.now() + (stopOptions?.timeoutMs ?? 15_000);
      // A scan in flight may still be handing back a claim it just took.
      while ((running.size > 0 || scanning) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (running.size > 0) {
        log.warn(`stop() timed out with ${running.size} run(s) still settling`);
      }
    },
  };
  runnerState[RUNNER_KEY] = handle;
  return handle;
}
