/**
 * RenderCoordinator — owns admission, queueing, job state, artifacts, and
 * cleanup while delegating rendering policy to the RenderExecutor seam.
 *
 * Admission is split from enqueue so a caller is bounded before archive
 * extraction: reserve(identity) atomically claims a slot, submit() consumes it,
 * and release() undoes it when extraction fails.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArtifactStore } from './artifact-store.js';
import { planPathForProject } from './chunk-executor.js';
import { config } from './config.js';
import { sanitizeFailureReason } from './failure-reason.js';
import type { JobStore } from './job-store.js';
import type { RenderExecutor } from './render-executor.js';
import { emitRenderEvent, type RenderEventSink, type RenderOutcome } from './events.js';
import { Semaphore } from './semaphore.js';
import type {
  AdmissionIdentity,
  RenderCancelledFailure,
  RenderExecutionResult,
  RenderFailedFailure,
  RenderJobRecord,
  RenderOptions,
  RenderOwnerId,
  RenderResourceSettlement,
} from './types.js';

/**
 * Machine-readable admission-rejection code, surfaced as `reason` on HTTP 429
 * responses so clients can react to backpressure without parsing prose.
 */
export type RenderRejectionReason =
  | 'queue_full'
  | 'per_identity_limit'
  | 'resource_unavailable'
  | 'shutting_down';

/**
 * Thrown when admission control rejects a submission (mapped to HTTP 429).
 *
 * `reason` is set when a rejection comes from an admission cap
 * ({@link RenderRejectionReason}) and left undefined for internal invariants
 * that have no client-facing remedy.
 */
export class RenderRejectedError extends Error {
  constructor(
    message: string,
    readonly reason?: RenderRejectionReason,
  ) {
    super(message);
  }
}

// Family names come from uploaded HTML; keep the warning line bounded.
const MAX_LOGGED_FONT_FAMILIES = 8;
const MAX_LOGGED_FONT_FAMILY_LENGTH = 80;

async function removeTemporaryPath(path: string, kind: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    console.warn('Failed to remove temporary render files', { kind });
  }
}

/** An accepted admission slot, returned by RenderCoordinator.reserve. */
export interface Reservation {
  readonly admissionIdentity: AdmissionIdentity;
  consumed: boolean;
}

export interface RenderSubmission {
  readonly reservation: Reservation;
  readonly ownerId: RenderOwnerId;
  readonly projectDir: string;
  readonly options: RenderOptions;
  extension?: RenderJobRecord['extension'];
  compile?: (dir: string, output: string, signal: AbortSignal) => Promise<number>;
}

interface QueuedJob {
  compile?: RenderSubmission['compile'];
  record: RenderJobRecord;
  options: RenderOptions;
  abort: AbortController;
}

export interface RenderCoordinatorOptions {
  maxConcurrency?: number;
  maxQueue?: number;
  maxJobsPerUser?: number;
  jobDeadlineMs?: number;
  /** Where lifecycle events go. Defaults to one JSON line per event on stdout. */
  onEvent?: RenderEventSink;
}

export class RenderCoordinator {
  private running = 0;
  private readonly retainedProjects = new Set<string>();
  private readonly queue: QueuedJob[] = [];
  private readonly controllers = new Map<string, AbortController>();
  private readonly activeByIdentity = new Map<AdmissionIdentity, number>();
  private pending = 0;
  /** Set once the process is asked to stop; see {@link closeAdmission}. */
  private admissionClosed = false;
  /** Called once, when admission is closed and nothing is left in the system. */
  private onIdle: (() => void) | undefined;
  private readonly maxConcurrency: number;
  private readonly maxQueue: number;
  private readonly maxJobsPerUser: number;
  private readonly jobDeadlineMs: number;
  private readonly executionGate: Semaphore;
  private readonly onEvent: RenderEventSink;
  /**
   * Timing per in-flight job, so a start can report its queue wait and a finish
   * can separate that wait from the render itself. An entry is removed by
   * `finishEvent`, which also makes the finish idempotent.
   */
  private readonly jobTiming = new Map<string, { submittedAt: number; startedAt?: number }>();

  constructor(
    private readonly executor: RenderExecutor,
    private readonly jobs: JobStore,
    private readonly artifacts: ArtifactStore,
    options: RenderCoordinatorOptions = {},
  ) {
    this.maxConcurrency = options.maxConcurrency ?? config.maxConcurrency;
    this.maxQueue = options.maxQueue ?? config.maxQueue;
    this.maxJobsPerUser = options.maxJobsPerUser ?? config.maxJobsPerUser;
    this.jobDeadlineMs = options.jobDeadlineMs ?? config.jobDeadlineMs;
    this.executionGate = new Semaphore(this.maxConcurrency);
    this.onEvent = options.onEvent ?? emitRenderEvent;
  }

  /** Run video exports within their execution budget. */
  private runWithExecutionSlot<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.executionGate.run(task, signal);
  }

  /** Total jobs occupying the system: reserved + queued + running. */
  private get inSystem(): number {
    return this.pending + this.queue.length + this.running;
  }

  /**
   * Whether the system currently has room for another job (queue below the
   * global cap). Exposed for `/health` as a deliberate aggregate-only signal:
   * no occupancy counts, and never per-identity state — identity keys are
   * client IPs when the service runs behind a trusted proxy, so publishing
   * them would leak the list of active users' addresses.
   */
  get accepting(): boolean {
    return (
      !this.admissionClosed &&
      this.executor.accepting?.() !== false &&
      this.inSystem < this.maxQueue
    );
  }

  /**
   * Stop admitting renders for good (the process received SIGTERM): `/health`
   * reports `accepting: false` from now on, so a caller that checks it sends
   * its next render elsewhere or waits. Renders already admitted keep running;
   * `onIdle` is called once nothing is reserved, queued or running (now, if
   * the system is already empty).
   */
  closeAdmission(onIdle?: () => void): void {
    this.admissionClosed = true;
    this.onIdle = onIdle;
    this.settleIfIdle();
  }

  private settleIfIdle(): void {
    if (!this.admissionClosed || this.inSystem > 0 || !this.onIdle) return;
    const onIdle = this.onIdle;
    this.onIdle = undefined;
    onIdle();
  }

  /**
   * Claim an admission slot before buffering or extracting the archive.
   * Throws {@link RenderRejectedError} with reason `queue_full` once the
   * global cap is reached, or `per_identity_limit` when this identity already
   * holds `maxJobsPerUser` active jobs.
   */
  reserve(admissionIdentity: AdmissionIdentity): Reservation {
    if (this.admissionClosed) {
      throw new RenderRejectedError('The render service is shutting down.', 'shutting_down');
    }
    if (this.executor.accepting?.() === false) {
      throw new RenderRejectedError('The resource owner is unavailable.', 'resource_unavailable');
    }
    if (this.inSystem >= this.maxQueue) {
      throw new RenderRejectedError('The render queue is full; try again shortly.', 'queue_full');
    }
    if (this.maxJobsPerUser > 0) {
      const active = this.activeByIdentity.get(admissionIdentity) ?? 0;
      if (active >= this.maxJobsPerUser) {
        throw new RenderRejectedError(
          `A render is already in progress (limit ${this.maxJobsPerUser}).`,
          'per_identity_limit',
        );
      }
    }
    this.activeByIdentity.set(
      admissionIdentity,
      (this.activeByIdentity.get(admissionIdentity) ?? 0) + 1,
    );
    this.pending += 1;
    return { admissionIdentity, consumed: false };
  }

  /** Release a reservation that will not become a job. */
  release(reservation: Reservation): void {
    if (reservation.consumed) return;
    reservation.consumed = true;
    this.pending = Math.max(0, this.pending - 1);
    this.decrementIdentity(reservation.admissionIdentity);
    this.settleIfIdle();
  }

  private decrementIdentity(identity: AdmissionIdentity): void {
    const next = (this.activeByIdentity.get(identity) ?? 0) - 1;
    if (next <= 0) this.activeByIdentity.delete(identity);
    else this.activeByIdentity.set(identity, next);
  }

  /** Enqueue a render against a held reservation and return its stable job id. */
  async submit({
    reservation,
    ownerId,
    projectDir,
    options,
    extension,
    compile,
  }: RenderSubmission): Promise<string> {
    if (reservation.consumed) throw new RenderRejectedError('Reservation already used');

    if (this.admissionClosed) {
      this.release(reservation);
      throw new RenderRejectedError('The render service is shutting down.', 'shutting_down');
    }
    if (this.executor.accepting?.() === false) {
      this.release(reservation);
      throw new RenderRejectedError('The resource owner is unavailable.', 'resource_unavailable');
    }
    reservation.consumed = true;
    this.pending = Math.max(0, this.pending - 1);

    const id = randomUUID();
    const now = Date.now();
    const record: RenderJobRecord = {
      id,
      ownerId,
      admissionIdentity: reservation.admissionIdentity,
      extension,
      status: 'queued',
      progress: 0,
      currentStage: 'queued',
      createdAtMs: now,
      updatedAtMs: now,
      projectDir,
    };
    try {
      await this.jobs.create(record);
    } catch (error) {
      this.decrementIdentity(reservation.admissionIdentity);
      throw error;
    }

    const abort = new AbortController();
    this.controllers.set(id, abort);
    this.queue.push({ record, options, abort, compile });
    this.jobTiming.set(id, { submittedAt: now });
    this.onEvent({
      event: 'render_job_submitted',
      jobId: id,
      // Exclude this job, so an idle service reports queued: 0 and "queued > 0"
      // is a usable backlog signal.
      queued: this.queue.length - 1,
      running: this.running,
    });
    this.pump();
    return id;
  }

  /** Cancel only when the immutable job owner matches the caller. */
  async cancelForOwner(id: string, ownerId: RenderOwnerId): Promise<boolean> {
    const owned = await this.jobs.getForOwner(id, ownerId);
    if (!owned) return false;
    return this.cancelOwned(owned);
  }

  /** Cancel a known-owned queued or running job through the executor signal. */
  private async cancelOwned(record: RenderJobRecord): Promise<boolean> {
    const { id } = record;
    const controller = this.controllers.get(id);
    if (!controller) return false;
    controller.abort();

    const queuedIdx = this.queue.findIndex((queued) => queued.record.id === id);
    if (queuedIdx >= 0) {
      const [queued] = this.queue.splice(queuedIdx, 1);
      this.controllers.delete(id);
      this.decrementIdentity(queued.record.admissionIdentity);
      const failure: RenderCancelledFailure = {
        code: 'cancelled',
        message: 'Render cancelled',
      };
      // Cancelling before the job ever started skips `finishNonSuccess`, so
      // close the lifecycle here too. Without this a queued-then-cancelled job
      // is submitted and then simply never heard from again, which would leave
      // any success rate computed from these events quietly wrong.
      this.finishEvent(id, 'cancelled');
      await this.jobs.update(id, {
        status: 'cancelled',
        currentStage: 'cancelled',
        failure,
      });
      await this.cleanupProject(queued.record.projectDir);
      this.settleIfIdle();
    }
    return true;
  }

  private pump(): void {
    while (this.running < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.running += 1;
      void this.run(next);
    }
  }

  /**
   * Close a job's lifecycle in the log. Also drops its submission timestamp so
   * the map cannot grow without bound across a long-lived process.
   */
  private finishEvent(
    id: string,
    outcome: RenderOutcome,
    errorCode?: string,
    failureMessage?: string,
  ): void {
    // Deleting the timing entry is also what makes this idempotent. A terminal
    // job-store write can reject *after* an outcome is known, which lands in the
    // caller's catch and would otherwise close the same job a second time with a
    // contradictory outcome — one render counted as both a success and a
    // failure, which is precisely the corruption these events exist to rule out.
    const timing = this.jobTiming.get(id);
    if (!timing) return;
    this.jobTiming.delete(id);
    const now = Date.now();
    this.onEvent({
      event: 'render_job_finished',
      jobId: id,
      outcome,
      durationMs: now - timing.submittedAt,
      ...(timing.startedAt === undefined
        ? {}
        : {
            queueWaitMs: timing.startedAt - timing.submittedAt,
            renderMs: now - timing.startedAt,
          }),
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(outcome === 'failed' && failureMessage !== undefined
        ? { failureReason: sanitizeFailureReason(failureMessage) }
        : {}),
    });
  }

  /** In-flight jobs whose timing is still tracked. Exposed for tests. */
  get trackedJobs(): number {
    return this.jobTiming.size;
  }

  private async finishNonSuccess(
    id: string,
    projectDir: string,
    result: Exclude<RenderExecutionResult, { status: 'succeeded' }>,
  ): Promise<void> {
    // Keep the fixed failure code and add only a sanitized diagnostic.
    this.finishEvent(
      id,
      result.status,
      result.status === 'failed' ? result.failure.code : undefined,
      result.status === 'failed' ? result.failure.message : undefined,
    );
    try {
      await this.jobs.update(id, {
        status: result.status,
        currentStage: result.status,
        failure: result.failure,
        error: result.failure.message,
        ...(result.performance ? { performance: result.performance } : {}),
        ...(result.metrics ? { metrics: result.metrics } : {}),
        ...(result.resources ? { resources: result.resources } : {}),
      });
    } finally {
      await this.cleanupProject(projectDir);
    }
  }

  private async run({ record, options, abort, compile }: QueuedJob): Promise<void> {
    const { id, projectDir } = record;
    const outputPath = join(projectDir, `output.${record.extension ?? 'mp4'}`);
    let resources: RenderResourceSettlement | undefined;
    try {
      const result = await this.runWithExecutionSlot(async (): Promise<RenderExecutionResult> => {
        if (this.executor.accepting?.() === false) {
          return {
            status: 'failed',
            failure: { code: 'execution_failed', message: 'The resource owner is unavailable.' },
          } satisfies RenderExecutionResult;
        }
        // Inside the slot: the wait measured here is exactly the time this job
        // spent queued behind other renders, which is the signal a busy
        // deployment needs and the one nothing else exposes.
        const timing = this.jobTiming.get(id);
        const startedAt = Date.now();
        if (timing) timing.startedAt = startedAt;
        this.onEvent({
          event: 'render_job_started',
          jobId: id,
          queueWaitMs: startedAt - (timing?.submittedAt ?? startedAt),
          queued: this.queue.length,
          running: this.running,
        });
        await this.jobs.update(id, { status: 'running', currentStage: 'preparing' });
        if (compile) {
          await this.jobs.update(id, { currentStage: 'compiling', progress: 0.02 });
          const skippedVideos = await compile(projectDir, outputPath, abort.signal);
          abort.signal.throwIfAborted();
          await this.jobs.update(id, { skippedVideos, progress: 0.2 });
          if (record.extension !== 'mp4') return { status: 'succeeded' };
        }
        return this.executor.execute({
          projectDir,
          outputPath,
          options,
          signal: abort.signal,
          deadlineMs: this.jobDeadlineMs,
          onFontFallback: ({ families }) =>
            this.onEvent({
              event: 'render_font_fallback',
              jobId: id,
              fontFallbackCount: families.length,
              fontFallbackFamilies: families
                .slice(0, MAX_LOGGED_FONT_FAMILIES)
                .map((family) => family.slice(0, MAX_LOGGED_FONT_FAMILY_LENGTH)),
            }),
          onProgress: async (progress) => {
            await this.jobs.update(id, {
              status: 'running',
              progress: compile ? 0.2 + 0.8 * progress.progress : progress.progress,
              currentStage: progress.stage,
              ...(progress.framesRendered !== undefined
                ? { framesRendered: progress.framesRendered }
                : {}),
              ...(progress.totalFrames !== undefined ? { totalFrames: progress.totalFrames } : {}),
            });
          },
        });
      }, abort.signal);

      resources = result.resources;
      if (
        result.resources &&
        (!result.resources.cleanupVerified || !result.resources.reservationReturned)
      ) {
        this.retainedProjects.add(projectDir);
      }
      if (result.status !== 'succeeded') {
        await this.finishNonSuccess(id, projectDir, result);
        return;
      }

      await this.cleanupPlan(projectDir);

      // A resource executor publishes before returning its terminal result. A
      // cancellation can arrive while that result is in IPC transit; once the
      // atomic publication is explicit, it is the winning commit decision and
      // must not be relabelled or deleted. Executors without that settlement
      // keep the existing cancellation behavior.
      if (abort.signal.aborted && result.resources?.published !== true) {
        await this.finishNonSuccess(id, projectDir, {
          status: 'cancelled',
          failure: { code: 'cancelled', message: 'Render cancelled' },
          ...(result.performance ? { performance: result.performance } : {}),
          ...(result.metrics ? { metrics: result.metrics } : {}),
          ...(result.resources ? { resources: result.resources } : {}),
        });
        return;
      }

      await this.artifacts.put(id, outputPath);
      await this.jobs.update(id, {
        status: 'succeeded',
        progress: 1,
        currentStage: 'complete',
        outputPath,
        ...(result.performance ? { performance: result.performance } : {}),
        ...(result.metrics ? { metrics: result.metrics } : {}),
        ...(result.resources ? { resources: result.resources } : {}),
      });
      // Emitted last: until the terminal write lands, "succeeded" is not yet
      // true, and the catch below would drop the artifact this event describes.
      this.finishEvent(id, 'succeeded');
    } catch (error) {
      const publicationCommitted = resources?.published === true;
      if (publicationCommitted) {
        // The root owner already crossed the atomic publication point. Store
        // bookkeeping may fail, but it must not revoke the artifact record,
        // delete the committed output, or let a late cancel relabel it. A
        // confirmed-cleanup job remains eligible for ordinary TTL expiry.
        const failure: RenderFailedFailure = {
          code: 'execution_failed',
          message: error instanceof Error ? error.message : String(error),
        };
        this.finishEvent(id, 'failed', failure.code, failure.message);
        await this.jobs
          .update(id, {
            status: 'failed',
            currentStage: 'failed',
            failure,
            error: failure.message,
            resources,
          })
          .catch((recoveryError: unknown) => {
            console.error('Failed to record committed render settlement', {
              jobId: id,
              error: recoveryError,
            });
          });
        return;
      }
      await this.artifacts.remove(id).catch(() => {});
      if (abort.signal.aborted) {
        await this.finishNonSuccess(id, projectDir, {
          status: 'cancelled',
          failure: { code: 'cancelled', message: 'Render cancelled' },
          resources,
        });
        return;
      }
      const failure: RenderFailedFailure = {
        code: 'execution_failed',
        message: error instanceof Error ? error.message : String(error),
      };
      await this.finishNonSuccess(id, projectDir, { status: 'failed', failure, resources });
    } finally {
      this.controllers.delete(id);
      this.decrementIdentity(record.admissionIdentity);
      this.running -= 1;
      this.pump();
      this.settleIfIdle();
    }
  }

  /**
   * Position of a queued job in the wait list, 0-indexed (0 = next to run).
   * Returns null when the job is not in the queue (running, terminal, or not found).
   * The HTTP layer only emits this when the job store also says `queued`; once
   * `pump()` shifts a job its position is stale, so callers omit it then.
   */
  getQueuePosition(id: string): number | null {
    const idx = this.queue.findIndex((j) => j.record.id === id);
    return idx === -1 ? null : idx;
  }

  private async cleanupPlan(dir: string): Promise<void> {
    if (this.retainedProjects.has(dir)) return;
    const plan = planPathForProject(dir);
    await Promise.all([
      removeTemporaryPath(plan, 'plan'),
      removeTemporaryPath(`${plan}.local.json`, 'manifest'),
      removeTemporaryPath(`${plan}.chunks`, 'chunks'),
    ]);
  }

  async cleanupProject(dir: string): Promise<void> {
    // Quarantined objects outlive HTTP/TTL bookkeeping and belong to the platform.
    if (this.retainedProjects.has(dir)) return;
    await Promise.all([removeTemporaryPath(dir, 'project'), this.cleanupPlan(dir)]);
  }
}

/** Create a fresh per-render project directory under the configured tmp root. */
export async function makeProjectDir(): Promise<string> {
  return mkdtemp(join(config.tmpDir, 'render-'));
}
