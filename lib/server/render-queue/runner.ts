/**
 * The process-scoped worker of the durable video export queue, started in the
 * Runtime when a render service is configured.
 *
 * It follows the generation runner's loop (`lib/server/generation/run/runner.ts`):
 * scan for claimable jobs up to a local concurrency, act on each under a
 * heartbeat, and stop acting as soon as the heartbeat finds the lease gone.
 * PostgreSQL decides who acts on a job; this process only keeps its own count.
 *
 * A queued job is sent to a render target only while that target's `/health`
 * reports `accepting`, so jobs wait in PostgreSQL rather than in the render
 * service's memory. A job at the render service is followed by polling it,
 * which also refreshes its progress; when it succeeds its output is copied into
 * the job's namespace of the byte store. A job the render service lost (it
 * answers 404, or stays unreachable past `lostAfterMs`) is sent again from the
 * start until `maxAttempts`, then fails with `RENDER_LOST`.
 *
 * The render service binds each job to the owner it was submitted under. Here
 * that is the queue's job id, not the account: the account may change while
 * the job renders (`lib/persistence/owner-claims.ts`), and who may read a job
 * is decided by its row.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '@/lib/logger';
import { isDatabaseConnectionError } from '@/lib/persistence/database-connection';
import { proxyFetch } from '@/lib/server/proxy-fetch';
import {
  getRenderServiceCapability,
  getRenderServiceUrl,
  isRenderOwnerBoundResponse,
  renderServiceOwnerHeaders,
} from '@/lib/server/render-service';

import {
  clearRenderOutput,
  deleteRenderParts,
  renderJobBytes,
  renderPartsBody,
  RenderPartCorruptError,
  RenderPartStoreError,
  writeRenderParts,
} from './bytes';
import { JobFailure, JobLeaseLostError } from './job-errors';
import { prepareRenderInput } from './source';
import { renderQueueConfig, type RenderQueueConfig } from './config';
import {
  claimRenderJob,
  failRenderJob,
  abandonStaleRenderUploads,
  beginRenderJobDispatch,
  finishRenderJobCancel,
  hasQueuedRenderJob,
  heartbeatRenderJob,
  markRenderJobDispatched,
  recordCancelledRenderJob,
  recordRenderOutputPart,
  releaseRenderJob,
  renderQueuePersistence,
  requeueRenderJob,
  succeedRenderJob,
  takeExpiredRenderJobs,
  takeFinishedRenderInputs,
  undoRenderJobDispatch,
  type ClaimedRenderJob,
  type RenderJob,
} from './store';

const log = createLogger('RenderQueueRunner');

/** Upload of an archive to the render service; the render itself is asynchronous. */
const DISPATCH_TIMEOUT_MS = 300_000;
const STATUS_TIMEOUT_MS = 15_000;
/** Time to the download's response headers, not to its last byte. */
const DOWNLOAD_HEADERS_TIMEOUT_MS = 30_000;

const RUNNER_KEY = Symbol.for('openmaic.render-queue.runner');
const runnerState = globalThis as typeof globalThis & {
  [RUNNER_KEY]?: RenderQueueRunnerHandle;
};

/** Ask this process's runner to scan now (a job was just queued). */
export function wakeRenderQueueRunner(): void {
  runnerState[RUNNER_KEY]?.wake();
}

export interface RenderQueueRunnerHandle {
  workerId: string;
  wake(): void;
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

export interface RenderQueueRunnerOptions {
  workerId?: string;
  /** Overrides of the configuration (tests). */
  config?: Partial<RenderQueueConfig>;
}

type Outcome =
  | 'dispatched'
  | 'render_busy'
  | 'dispatch_failed'
  | 'succeeded'
  | 'failed'
  | 'requeued'
  | 'cancelled'
  | 'cancel_pending'
  | 'lease_lost'
  | 'interrupted';

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The render service, when its `/health` says it takes a job now. */
async function acceptingTarget(): Promise<string | null> {
  const target = getRenderServiceUrl();
  if (!target) return null;
  const capability = await getRenderServiceCapability();
  return capability.video && capability.accepting !== false ? target : null;
}

/**
 * Cancel a job at the render service. True once it is no longer there to
 * cancel: the service cancelled it, or answers 404 (it finished, expired or
 * was lost). False for anything else (a 5xx, a dropped connection), which the
 * caller retries.
 */
async function cancelAtRender(
  target: string,
  renderJobId: string,
  jobId: string,
): Promise<boolean> {
  try {
    const response = await proxyFetch(
      `${target}/owner-bound/render/${encodeURIComponent(renderJobId)}`,
      {
        method: 'DELETE',
        headers: renderServiceOwnerHeaders(jobId),
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      },
    );
    void response.body?.cancel().catch(() => undefined);
    if (isRenderOwnerBoundResponse(response) && (response.ok || response.status === 404)) {
      return true;
    }
    log.warn(`job ${renderJobId}: cancel at render service answered ${response.status}`);
  } catch (error) {
    log.warn(`job ${renderJobId}: cancel at render service failed`, error);
  }
  return false;
}

function requestFrame({ id }: RenderJob) {
  const boundary = `openmaic-${id}`;
  const field = (disposition: string, rest: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; ${disposition}\r\n${rest}`;
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    head: field('name="source"; filename="source.zip"', 'Content-Type: application/zip\r\n\r\n'),
    tail: `\r\n--${boundary}--\r\n`,
  };
}

/**
 * Send a queued job's archive to `target`. Answers how it went; a job the
 * service accepted is `dispatched` with the render service's job id recorded.
 */
async function dispatch(
  claim: ClaimedRenderJob,
  target: string,
  signal: AbortSignal,
  maxAttempts: number,
): Promise<{ outcome: Outcome; renderJobId?: string; attempt?: number }> {
  const { job, lease } = claim;
  const { pool } = await renderQueuePersistence();
  const input = await renderJobBytes(pool, job.id, 'input');
  // Counted before sending: an accepted job whose id was never recorded (the
  // worker died in between) is sent again by the next worker, at most up to
  // the attempt limit.
  const attempt = await beginRenderJobDispatch(lease, maxAttempts);
  if (attempt === null) return { outcome: 'lease_lost' };
  if (attempt === 'limit') {
    log.warn(`job ${job.id}: sent ${maxAttempts} times without a recorded result; failing`);
    await failRenderJob(lease, 'RENDER_LOST', 'The render service lost the job');
    return { outcome: 'failed' };
  }
  let corrupt = false;
  // The render service creates a job only after reading the whole archive: a
  // dispatch whose body was not read to the end certainly created none.
  let sentWhole = false;
  const { contentType, ...frame } = requestFrame(job);
  let response: Response;
  try {
    response = await proxyFetch(`${target}/owner-bound/render`, {
      method: 'POST',
      body: renderPartsBody(
        input,
        job.inputParts,
        frame,
        (error) => {
          corrupt = error instanceof RenderPartCorruptError;
        },
        () => {
          sentWhole = true;
        },
      ),
      duplex: 'half',
      headers: {
        'content-type': contentType,
        // One admission identity per job: the per-owner limit is enforced when
        // the job is queued, so the render service's per-identity limit must
        // not hold back jobs of different owners behind one address.
        'x-openmaic-client': `render-queue:${job.id}`,
        ...renderServiceOwnerHeaders(job.id),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(DISPATCH_TIMEOUT_MS)]),
    } as RequestInit);
  } catch (error) {
    if (corrupt) {
      // A job whose archive is gone can never render.
      await failRenderJob(
        lease,
        'CONTENT_UNAVAILABLE',
        'The export archive is no longer available',
      );
      return { outcome: 'failed' };
    }
    log.warn(`job ${job.id}: dispatch to render service failed`, error);
    // Refused or broken before the archive was through (connection refused,
    // DNS, connect timeout): it does not count. Lost after the whole archive
    // was sent, the render service may hold the job: it counts.
    if (sentWhole) await releaseRenderJob(lease);
    else await undoRenderJobDispatch(lease);
    return { outcome: 'dispatch_failed' };
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!isRenderOwnerBoundResponse(response)) {
    log.warn(`job ${job.id}: render service must be upgraded before accepting jobs`);
    await undoRenderJobDispatch(lease);
    return { outcome: 'dispatch_failed' };
  }
  if (response.status === 202 && typeof data.jobId === 'string') {
    if (await markRenderJobDispatched(lease, target, data.jobId)) {
      return { outcome: 'dispatched', renderJobId: data.jobId, attempt };
    }
    // Cancelled while the archive was on its way: record what to cancel, so
    // a failed cancel is retried; the caller cancels it.
    if (await recordCancelledRenderJob(lease, target, data.jobId)) {
      return { outcome: 'cancelled', renderJobId: data.jobId };
    }
    // Taken over meanwhile: this accepted job duplicates one the new holder sends.
    await cancelAtRender(target, data.jobId, job.id);
    return { outcome: 'lease_lost' };
  }
  if (response.status === 429 || response.status === 503) {
    await undoRenderJobDispatch(lease);
    return { outcome: 'render_busy' };
  }
  // Anything else is this archive's answer (400, 413, or an error while the
  // service read it): sending the same bytes again would get it again, and
  // would hold up every job queued behind this one.
  const detail = typeof data.error === 'string' ? data.error : 'The render service refused';
  log.warn(`job ${job.id}: render service answered ${response.status} to a dispatch`);
  await failRenderJob(lease, 'RENDER_REJECTED', detail);
  return { outcome: 'failed' };
}

/**
 * Copy the finished file into the job's output namespace.
 *
 * - `missing`: the render service no longer has it (404);
 * - `retry`: the render service did not answer usefully this time (a 5xx, an
 *   error mid-stream), so the next poll copies it again, within lostAfterMs;
 * - `store_retry`: this app's own storage failed, which says nothing about the
 *   render service, so the next poll copies it again without a deadline;
 * - `failed`: it never will be copied (a redirect, which this mode does not follow).
 */
async function collect(
  claim: ClaimedRenderJob,
  target: string,
  renderJobId: string,
  signal: AbortSignal,
): Promise<'stored' | 'missing' | 'retry' | 'store_retry' | 'failed' | 'refused'> {
  const { job, lease } = claim;
  // Parts of an earlier, interrupted copy (or an earlier dispatch) go first.
  try {
    if (!(await clearRenderOutput(lease))) return 'refused';
  } catch (error) {
    log.warn(`job ${job.id}: clearing an earlier copy failed; retrying`, error);
    return 'store_retry';
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const headers = setTimeout(abort, DOWNLOAD_HEADERS_TIMEOUT_MS);
  try {
    const response = await proxyFetch(
      `${target}/owner-bound/render/${encodeURIComponent(renderJobId)}/download`,
      {
        method: 'GET',
        redirect: 'manual',
        headers: renderServiceOwnerHeaders(job.id),
        signal: controller.signal,
      },
    );
    clearTimeout(headers);
    if (!response.ok || !response.body || !isRenderOwnerBoundResponse(response)) {
      void response.body?.cancel().catch(() => undefined);
      // The bundled render service streams the file. A redirect (a host
      // artifact store handing out signed URLs) is not followed.
      if (response.status >= 300 && response.status < 400) {
        await failRenderJob(
          lease,
          'RENDER_FAILED',
          'The render service answered the download with a redirect, which is not supported',
        );
        return 'failed';
      }
      if (response.status === 404 && isRenderOwnerBoundResponse(response)) return 'missing';
      return 'retry';
    }
    const total = await writeRenderParts(
      job.id,
      response.body as unknown as AsyncIterable<Uint8Array>,
      (part, totalBytes, queryable) => recordRenderOutputPart(lease, part, totalBytes, queryable),
    );
    if (total === null) return 'refused';
    return (await succeedRenderJob(lease, { notices: job.notices ?? undefined }))
      ? 'stored'
      : 'refused';
  } catch (error) {
    if (signal.aborted) throw error;
    // The parts this copy recorded are deleted by the next one.
    if (error instanceof RenderPartStoreError) {
      log.warn(`job ${job.id}: storing the output failed; retrying`, error);
      return 'store_retry';
    }
    log.warn(`job ${job.id}: copying the output failed; retrying`, error);
    return 'retry';
  } finally {
    clearTimeout(headers);
    signal.removeEventListener('abort', abort);
  }
}

/** The render service lost the job: send it again, or fail it at the attempt limit. */
async function lost(claim: ClaimedRenderJob, attempt: number, config: RenderQueueConfig) {
  if (attempt < config.maxAttempts) {
    log.warn(`job ${claim.job.id}: lost by the render service; queued again`);
    return (await requeueRenderJob(claim.lease)) ? 'requeued' : 'lease_lost';
  }
  log.warn(`job ${claim.job.id}: lost by the render service ${attempt} times; failing`);
  await failRenderJob(claim.lease, 'RENDER_LOST', 'The render service lost the job');
  return 'failed';
}

/**
 * Act on one claimed job until it leaves this worker's hands: dispatch it if
 * it is queued, then follow it at the render service to its end. Exported for
 * the contract tests.
 */
export async function runClaimedRenderJob(
  claim: ClaimedRenderJob,
  options: {
    config: RenderQueueConfig;
    signal: AbortSignal;
    /** For a queued job: the target to send it to. */
    target?: string;
    /** Called once the dispatch (if any) has settled: whether the job was sent. */
    onDispatchSettled?: (sent: boolean) => void;
  },
): Promise<Outcome> {
  const { job, lease } = claim;
  const { config } = options;
  const local = new AbortController();
  const signal = AbortSignal.any([options.signal, local.signal]);
  let cancelled = false;
  // A cancellation while the archive is on its way is not an abort: the
  // render service may already hold the job, and the dispatch cancels it there
  // once it knows the id.
  let dispatching = false;
  const heartbeat = setInterval(() => {
    void heartbeatRenderJob(lease)
      .then((status) => {
        if (status === null) local.abort();
        else if (status === 'cancelled') {
          cancelled = true;
          if (!dispatching) local.abort();
        }
      })
      .catch((error) => {
        if (!isDatabaseConnectionError(error)) log.warn(`job ${job.id}: heartbeat failed`, error);
      });
  }, config.heartbeatIntervalMs);
  heartbeat.unref?.();

  const endCancelled = async (target: string | null, renderJobId: string | null) => {
    if (target && renderJobId && !(await cancelAtRender(target, renderJobId, job.id))) {
      // Kept with its render_job_id and this lease: another claim retries
      // the cancel once the lease goes stale.
      return 'cancel_pending' as const;
    }
    await finishRenderJobCancel(lease);
    return 'cancelled' as const;
  };

  try {
    if (job.status === 'cancelled') return await endCancelled(job.renderTarget, job.renderJobId);

    let target = job.renderTarget;
    let renderJobId = job.renderJobId;
    let attempt = job.attempt;
    if (job.status === 'queued') {
      // Older uploads contain a compiled project or a multipart request, not
      // a course snapshot. Never reset their input to rebuild it from source.
      if (!job.options?.format) {
        await failRenderJob(lease, 'RENDER_FAILED', 'This video upload predates course exports');
        return 'failed';
      }
      if (!options.target) {
        await releaseRenderJob(lease);
        return 'render_busy';
      }
      let sent: Awaited<ReturnType<typeof dispatch>> = { outcome: 'dispatch_failed' };
      try {
        await prepareRenderInput(claim, signal);
        signal.throwIfAborted();
      } catch (error) {
        if (cancelled || (await heartbeatRenderJob(lease)) === 'cancelled')
          return await endCancelled(null, null);
        if (options.signal.aborted) return 'interrupted';
        if (signal.aborted || error instanceof JobLeaseLostError) return 'lease_lost';
        await failRenderJob(
          lease,
          error instanceof JobFailure ? error.code : 'EXPORT_FAILED',
          String(error),
        );
        return 'failed';
      }
      dispatching = true;
      try {
        sent = await dispatch(claim, options.target, signal, config.maxAttempts);
      } finally {
        dispatching = false;
        options.onDispatchSettled?.(sent.outcome === 'dispatched');
      }
      if (sent.outcome === 'cancelled' && sent.renderJobId) {
        return await endCancelled(options.target, sent.renderJobId);
      }
      if (sent.outcome !== 'dispatched') return sent.outcome;
      target = options.target;
      renderJobId = sent.renderJobId!;
      attempt = sent.attempt!;
      log.info(`job ${job.id}: dispatched (attempt ${attempt})`);
    } else {
      options.onDispatchSettled?.(true);
    }
    if (!target || !renderJobId) return lost(claim, attempt, config);

    let unreachableSince: number | null = null;
    for (;;) {
      await sleep(config.pollIntervalMs, signal);
      if (signal.aborted) break;
      let data: Record<string, unknown> | null = null;
      let missing = false;
      try {
        const response = await proxyFetch(
          `${target}/owner-bound/render/${encodeURIComponent(renderJobId)}`,
          {
            method: 'GET',
            headers: renderServiceOwnerHeaders(job.id),
            signal: AbortSignal.any([signal, AbortSignal.timeout(STATUS_TIMEOUT_MS)]),
          },
        );
        const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
        if (isRenderOwnerBoundResponse(response) && response.status === 404) missing = true;
        else if (isRenderOwnerBoundResponse(response) && response.ok && body) data = body;
      } catch {
        if (signal.aborted) break;
      }
      // A 404 from a reachable service means it no longer has the job (it was
      // restarted); anything else unanswered is lost only after a while.
      if (missing) return await lost(claim, attempt, config);
      if (!data) {
        unreachableSince ??= Date.now();
        if (Date.now() - unreachableSince >= config.lostAfterMs) {
          return await lost(claim, attempt, config);
        }
        continue;
      }
      const status = data.status;
      if (status !== 'succeeded') unreachableSince = null;
      const current = await heartbeatRenderJob(lease, {
        running: status === 'running' || status === 'succeeded',
        progress: typeof data.progress === 'number' ? data.progress : 0,
        stage: typeof data.currentStage === 'string' ? data.currentStage : null,
      });
      if (current === null) return 'lease_lost';
      if (current === 'cancelled') return await endCancelled(target, renderJobId);

      if (status === 'succeeded') {
        if (job.notices && typeof data.skippedVideos === 'number')
          job.notices.skippedVideos = data.skippedVideos;
        let stored: Awaited<ReturnType<typeof collect>>;
        try {
          stored = await collect(claim, target, renderJobId, signal);
        } catch {
          break; // aborted
        }
        if (stored === 'stored') return 'succeeded';
        if (stored === 'failed') return 'failed';
        if (stored === 'missing') return await lost(claim, attempt, config);
        // The app's own storage failed: copy the same finished job again on
        // the next poll; the render service is not to blame.
        if (stored === 'store_retry') continue;
        if (stored === 'retry') {
          // Bounded like an unreachable service: the same finished job is
          // copied again on the next poll, until lostAfterMs.
          unreachableSince ??= Date.now();
          if (Date.now() - unreachableSince >= config.lostAfterMs) {
            return await lost(claim, attempt, config);
          }
          continue;
        }
        break;
      }
      if (status === 'failed' || status === 'cancelled') {
        const message = typeof data.error === 'string' ? data.error : `Render ${status}`;
        await failRenderJob(lease, 'RENDER_FAILED', message);
        return 'failed';
      }
    }
    if (cancelled) return await endCancelled(target, renderJobId);
    return options.signal.aborted ? 'interrupted' : 'lease_lost';
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * For exports and imports alike, called by the runner of the imports: end
 * abandoned uploads, delete finished jobs' inputs, and drop expired jobs
 * with their outputs. Each batch is taken by the statement that changes the rows
 * (so a resumed upload or late write cannot race it) and its PostgreSQL parts
 * are deleted in the same transaction; an object store keeps its parts (see
 * `renderJobBytes`). Answers how many jobs it took.
 */
export async function sweepRenderJobs(config: RenderQueueConfig): Promise<number> {
  const { withTransaction } = await renderQueuePersistence();
  return withTransaction(async (tx) => {
    await abandonStaleRenderUploads(tx, config.staleUploadMs);
    const taken = [
      ...(await takeFinishedRenderInputs(tx)),
      ...(await takeExpiredRenderJobs(tx, config.retentionMs)),
    ];
    for (const job of taken) {
      if (job.input.length > 0) {
        await deleteRenderParts(await renderJobBytes(tx, job.id, 'input'), job.input);
      }
      if (job.output.length > 0) {
        await deleteRenderParts(await renderJobBytes(tx, job.id, 'output'), job.output);
      }
    }
    return taken.length;
  });
}

export function startRenderQueueRunner(
  options: RenderQueueRunnerOptions = {},
): RenderQueueRunnerHandle {
  const workerId = options.workerId ?? `${process.pid}:${randomUUID()}`;
  const configNow = () => ({ ...renderQueueConfig(), ...options.config });
  const running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  let stopping = false;
  let scanning = false;
  let rescan = false;

  const start = (claim: ClaimedRenderJob, config: RenderQueueConfig, target?: string) => {
    let retry = false;
    let settle!: (sent: boolean) => void;
    const dispatched = new Promise<boolean>((resolve) => (settle = resolve));
    const abort = new AbortController();
    const done = runClaimedRenderJob(claim, {
      config,
      signal: abort.signal,
      target,
      onDispatchSettled: settle,
    })
      .then(async (outcome) => {
        log.info(`job ${claim.job.id}: ${outcome}`);
        // A clean park: another worker (or this one after a restart) takes it over now.
        if (outcome === 'interrupted') await releaseRenderJob(claim.lease).catch(() => undefined);
        // A job the render service did not take waits for the next timed scan;
        // scanning now would only claim it again.
        retry = outcome === 'render_busy' || outcome === 'dispatch_failed';
      })
      .catch((error) => log.error(`job ${claim.job.id} crashed`, error))
      .finally(() => {
        settle(false);
        running.delete(claim.job.id);
        if (!stopping && !retry) void scan();
      });
    running.set(claim.job.id, { abort, done });
    return dispatched;
  };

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
        const config = configNow();
        while (!stopping) {
          // Jobs at the render service nobody follows, and cancellations, first.
          let claim = await claimRenderJob(workerId, {
            leaseTtlMs: config.leaseTtlMs,
            dispatch: false,
          });
          let target: string | undefined;
          if (!claim) {
            if (!(await hasQueuedRenderJob())) break;
            target = (await acceptingTarget()) ?? undefined;
            if (!target) break;
            claim = await claimRenderJob(workerId, {
              leaseTtlMs: config.leaseTtlMs,
              dispatch: true,
            });
            if (!claim) break;
          }
          if (stopping || running.has(claim.job.id)) {
            // This process still acts on the job under a lease that went stale:
            // hand the claim back; the stale execution is fenced.
            running.get(claim.job.id)?.abort.abort();
            await releaseRenderJob(claim.lease).catch(() => undefined);
            break;
          }
          log.info(
            `claimed ${claim.job.id} (${claim.job.status}, generation ${claim.lease.generation})`,
          );
          const dispatched = start(claim, config, target);
          // One dispatch at a time, so the next `/health` read sees it. One the
          // render service did not take ends this scan: the next one retries.
          if (claim.job.status === 'queued' && !(await dispatched)) break;
        }
      } while (rescan && !stopping);
    } catch (error) {
      if (!isDatabaseConnectionError(error)) log.error('claim scan failed', error);
    } finally {
      scanning = false;
    }
  };

  const config = configNow();
  const timer = setInterval(() => void scan(), config.scanIntervalMs);
  timer.unref?.();
  void scan();
  log.info(
    `render queue runner ${workerId} started (scan=${config.scanIntervalMs}ms, ` +
      `poll=${config.pollIntervalMs}ms, leaseTtl=${config.leaseTtlMs}ms)`,
  );

  const handle: RenderQueueRunnerHandle = {
    workerId,
    wake: () => void scan(),
    async stop(stopOptions) {
      stopping = true;
      if (runnerState[RUNNER_KEY] === handle) delete runnerState[RUNNER_KEY];
      clearInterval(timer);
      for (const execution of running.values()) execution.abort.abort();
      const deadline = Date.now() + (stopOptions?.timeoutMs ?? 15_000);
      while ((running.size > 0 || scanning) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (running.size > 0) log.warn(`stop() timed out with ${running.size} job(s) still settling`);
    },
  };
  runnerState[RUNNER_KEY] = handle;
  return handle;
}
