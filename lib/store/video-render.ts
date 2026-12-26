'use client';

/**
 * Global store for the one-click MP4 render (issue #866).
 *
 * The render is async and long (a 10-minute classroom takes ~10 minutes), so
 * its progress must outlive the export menu: the user can close the menu, switch
 * scenes, and reopen the menu, and still see live progress. Keeping the state in
 * a component (as the first cut did) meant it died with the menu, and the
 * re-mounted menu reset its "already rendering" ref — letting the user submit a
 * duplicate render. Hoisting the whole lifecycle here fixes both.
 *
 * The job itself lives in the Runtime (`renders` of the Runtime contract): once
 * its archive is uploaded it goes on without this page, and a page that opens
 * later follows it again ({@link VideoRenderState.adopt}).
 *
 * The store owns the submit → poll → download loop. Progress is a percentage
 * plus an estimated time remaining (extrapolated from elapsed time and smoothed
 * with an EMA); no producer stage strings are surfaced. i18n stays out of the
 * store: callers pass `t`, and toasts use sonner's global singleton so they
 * still fire if the calling component has unmounted.
 */
import { create } from 'zustand';
import { saveAs } from 'file-saver';
import { toast } from 'sonner';
import { createLogger } from '@/lib/logger';
import {
  createRuntimeClient,
  operationUrl,
  RuntimeApiError,
  type RenderSnapshot,
} from '@/runtime/contract/generated/sdk';
import { newCommandId } from '@/lib/utils/command-id';
import { pause, sendParts, untilAnswered } from '@/lib/utils/resumable-upload';
import { isAnswerLost, sendCommand } from '@/lib/utils/runtime-command';
import {
  NoScenesError,
  sanitizeFilename,
  type VideoFps,
  type VideoQuality,
  type VideoResolution,
} from '@/lib/video-export-app/export-options';
import type { Locale } from '@/lib/i18n';
import { useStageStore } from '@/lib/store/stage';
import { observeExportChanges } from '@/lib/video-export-app/observe-export-changes';
import { resolveExportStageName } from '@/lib/video-export-app/resolve-stage-name';
import { warnAboutExportGaps } from '@/lib/video-export-app/export-warnings';

type BuildExportZipResult = import('@/lib/video-export-app/build-export-zip').BuildExportZipResult;

const log = createLogger('VideoRenderStore');

const POLL_INTERVAL_MS = 3000;
/** Long enough to be seen by someone who left the page to its own. */
const READY_TOAST_MS = 15_000;
/** Below this percent the extrapolated ETA is too noisy to show. */
const ETA_MIN_PERCENT = 3;
/**
 * EMA weight for the newest *speed* sample (percent-per-ms). Lower = smoother
 * and laggier. We smooth speed rather than the whole-run average because this
 * render is not uniform (prep → frame capture, which drops 4→1 worker mid-way,
 * → encode): a recent-speed estimate reacts to those regime changes, and the
 * EMA keeps it from jittering on the producer's uneven percent updates.
 */
const SPEED_SMOOTHING = 0.3;

export type VideoRenderStatus =
  | 'idle'
  | 'compiling'
  | 'uploading'
  | 'queued'
  | 'rendering'
  | 'succeeded'
  | 'failed';

/** Minimal i18n surface the store needs, injected by callers. */
type Translate = (key: string, options?: Record<string, unknown>) => string;

export interface RenderOptions {
  resolution?: VideoResolution;
  fps?: VideoFps;
  quality?: VideoQuality;
  /** Burn subtitles into the MP4. Default false (sidecar SRT/VTT only). */
  burnInSubtitles?: boolean;
}

/** Fully-resolved render options (the store always holds concrete values). */
type ResolvedOptions = Required<RenderOptions>;

const DEFAULT_OPTIONS: ResolvedOptions = {
  resolution: '1080p',
  fps: 30,
  quality: 'standard',
  burnInSubtitles: false,
};

/** A finished video that can still be downloaded. */
export type ReadyRender = Pick<RenderSnapshot, 'id' | 'courseId' | 'name' | 'expiresAt'>;

interface VideoRenderState {
  status: VideoRenderStatus;
  /** 0..100. */
  percent: number;
  /** Estimated milliseconds remaining, or null while unknown. */
  etaMs: number | null;
  /** Position in the render queue (0 = next), or null when not queued. */
  queuePosition: number | null;
  /** The job on the server, once there is one, while it is in flight. */
  jobId: string | null;
  /** The last video that was rendered, while the server keeps it. */
  ready: ReadyRender | null;
  error: string | null;
  /**
   * The user's selected render options. Held in the store (not the menu
   * component) so they survive the menu unmounting on scene switches and, while
   * a render runs, reflect the options that render is actually using.
   */
  options: ResolvedOptions;
  setOptions: (patch: Partial<ResolvedOptions>) => void;
  /** True while a render is in flight (compiling or rendering). */
  isActive: () => boolean;
  /** `locale` is the export's, not the store's: it is baked into the emitted card chrome. */
  startRender: (t: Translate, locale: Locale) => Promise<void>;
  /**
   * Take over what the server has of this owner: follow a job that is under way,
   * and offer the open course's last video. Nothing is downloaded by itself.
   */
  adopt: (renders: readonly RenderSnapshot[], t: Translate) => void;
  /** Cancel the job in flight. */
  cancel: () => void;
  reset: () => void;
}

/** Whether a status means a render is still in flight. */
function inFlight(status: VideoRenderStatus): boolean {
  return (
    status === 'compiling' ||
    status === 'uploading' ||
    status === 'queued' ||
    status === 'rendering'
  );
}

// One in-memory retry slot; the active request and the slot share the same Blob.
let cachedZip: {
  stageId: string;
  resolution: VideoResolution;
  burnInSubtitles: boolean;
  locale: Locale;
  result: BuildExportZipResult;
} | null = null;
let exportRevision = 0;
let activeRenders = 0;
let stopObserving: (() => void) | undefined;

function releaseIdleObservers() {
  if (activeRenders === 0 && !cachedZip) {
    stopObserving?.();
    stopObserving = undefined;
  }
}

function invalidateCachedZip() {
  exportRevision += 1;
  cachedZip = null;
  releaseIdleObservers();
}

const runtime = () => createRuntimeClient({ baseUrl: '/api' });

/** The browser fetches the file itself, so a large one is never in this page's memory. */
export function downloadRender({ id, name }: Pick<ReadyRender, 'id' | 'name'>): void {
  saveAs(operationUrl('/api', 'getRenderContent', { id }), name);
}

function cancelJob(id: string): void {
  sendCommand('cancel-render', (idempotencyKey) =>
    runtime().cancelRender({ id, idempotencyKey }),
  ).catch((error) => log.warn('Cancelling the video render failed:', error));
}

/** The sentence for a refused submit, where it has one of its own. */
function rejectionMessageKey(error: unknown): string | undefined {
  if (!(error instanceof RuntimeApiError)) return undefined;
  // A proxy in front of the server answers 413 too.
  if (error.status === 413) return 'export.videoTooLarge';
  if (error.code === 'RENDER_QUEUE_FULL') return 'export.videoQueueFull';
  if (error.code === 'ACTIVE_RENDER_LIMIT') return 'export.videoRenderInProgress';
  return undefined;
}

/** What the store shows of a job in flight. */
function progressOf(job: RenderSnapshot, eta: (percent: number) => number | null) {
  if (job.status !== 'rendering') {
    const queuePosition = job.queuePosition ?? null;
    return { status: 'queued' as const, queuePosition, percent: 0, etaMs: null };
  }
  const percent = Math.round(job.progress * 100);
  return { status: 'rendering' as const, queuePosition: null, percent, etaMs: eta(percent) };
}

/** Aborted by `cancel`: ends the upload or the following of the job in flight. */
let inFlightJob = new AbortController();

/**
 * Projects the time left from the render's recent speed: the percent-per-ms
 * between two samples, EMA-smoothed. It reacts to the render's speed regime
 * changes (worker drop, encode) far better than a whole-run average. Only
 * forward progress updates the speed, so a paused stage does not blow the
 * estimate up to infinity.
 */
function createEta(): (percent: number) => number | null {
  let last: { percent: number; at: number } | null = null;
  let speed: number | null = null;
  let etaMs: number | null = null;
  return (percent) => {
    const at = Date.now();
    if (last && percent > last.percent && at > last.at) {
      const sample = (percent - last.percent) / (at - last.at);
      speed = speed == null ? sample : SPEED_SMOOTHING * sample + (1 - SPEED_SMOOTHING) * speed;
    }
    if (percent >= ETA_MIN_PERCENT && percent < 100 && speed) etaMs = (100 - percent) / speed;
    if (!last || percent > last.percent) last = { percent, at };
    return etaMs;
  };
}

/**
 * Read the job until it has ended, telling `onProgress` where it is. The job
 * does not depend on this page: while the server cannot be reached, it is
 * asked again.
 */
async function followJob(
  id: string,
  signal: AbortSignal,
  onProgress: (job: RenderSnapshot) => void,
): Promise<RenderSnapshot> {
  for (;;) {
    const job = await runtime()
      .getRenderSnapshot({ id }, { signal })
      .catch((error: unknown) => {
        if (isAnswerLost(error) || (error as RuntimeApiError).status === 503) return null;
        throw error;
      });
    if (job?.status === 'succeeded' || job?.status === 'failed' || job?.status === 'cancelled') {
      return job;
    }
    if (job && !signal.aborted) onProgress(job);
    await pause(POLL_INTERVAL_MS, signal);
  }
}

export const useVideoRenderStore = create<VideoRenderState>()((set, get) => ({
  status: 'idle',
  percent: 0,
  etaMs: null,
  queuePosition: null,
  jobId: null,
  ready: null,
  error: null,
  options: DEFAULT_OPTIONS,

  setOptions: (patch) => {
    const previous = get().options;
    const options = { ...previous, ...patch };
    if (
      options.resolution !== previous.resolution ||
      options.burnInSubtitles !== previous.burnInSubtitles
    )
      invalidateCachedZip();
    set({ options });
  },

  isActive: () => inFlight(get().status),

  reset: () => {
    invalidateCachedZip();
    set({
      status: 'idle',
      percent: 0,
      etaMs: null,
      queuePosition: null,
      jobId: null,
      ready: null,
      error: null,
    });
  },

  adopt: (renders, t) => {
    const courseId = useStageStore.getState().stage?.id;
    const done = renders.find((job) => job.status === 'succeeded' && job.courseId === courseId);
    set({ ready: done ?? null });
    const active = renders.find((job) => job.status === 'queued' || job.status === 'rendering');
    if (!active || inFlight(get().status)) return;
    inFlightJob = new AbortController();
    const { signal } = inFlightJob;
    const eta = createEta();
    const show = (job: RenderSnapshot) => set({ ...progressOf(job, eta), jobId: job.id });
    show(active);
    void followJob(active.id, signal, show)
      .then((job) => {
        if (job.status === 'succeeded') {
          set({ status: 'succeeded', percent: 100, etaMs: 0, jobId: null, ready: job });
          toast.success(t('export.videoMp4Success'), {
            duration: READY_TOAST_MS,
            action: { label: t('export.videoDownloadMp4'), onClick: () => downloadRender(job) },
          });
        } else if (job.status === 'failed') throw new Error(job.errorCode);
        else set({ status: 'idle', percent: 0, etaMs: null, queuePosition: null, jobId: null });
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        set({ status: 'failed', error: message, queuePosition: null, jobId: null });
        toast.error(t('export.videoFailed'));
      });
  },

  cancel: () => {
    const { jobId } = get();
    if (!jobId) return;
    set({ status: 'idle', percent: 0, etaMs: null, queuePosition: null, jobId: null });
    inFlightJob.abort();
    cancelJob(jobId);
  },

  startRender: async (t, locale) => {
    // Guard against a duplicate submit — the whole reason state lives here.
    if (inFlight(get().status)) return;

    activeRenders += 1;
    stopObserving ??= observeExportChanges(invalidateCachedZip);
    const { resolution, fps, quality, burnInSubtitles } = get().options;
    const { stage } = useStageStore.getState();
    const stageId = stage?.id;
    if (
      cachedZip &&
      (cachedZip.stageId !== stageId ||
        cachedZip.resolution !== resolution ||
        cachedZip.burnInSubtitles !== burnInSubtitles ||
        cachedZip.locale !== locale)
    )
      invalidateCachedZip();
    const cached = cachedZip?.result;

    set({
      status: cached ? 'rendering' : 'compiling',
      percent: 0,
      etaMs: null,
      error: null,
    });
    const toastId = toast.loading(t(cached ? 'export.videoRendering' : 'export.videoCompiling'));

    let built = cached;
    try {
      if (built && stage) {
        const currentName = await resolveExportStageName(stage);
        // The async name read can overlap an edit/reset. Never reuse a slot
        // that was released while reading, even when the name still matches.
        if (cachedZip?.result !== built || currentName !== built.stageName) {
          invalidateCachedZip();
          built = undefined;
          set({ status: 'compiling' });
          toast.loading(t('export.videoCompiling'), { id: toastId });
        }
      }
      if (!built) {
        const revision = exportRevision;
        const compileStageId = useStageStore.getState().stage?.id;
        const { buildExportZip } = await import('@/lib/video-export-app/build-export-zip');
        built = await buildExportZip({ resolution, burnInSubtitles, locale });
        // Changes during compilation (including reset or switching away and
        // back) cannot repopulate the retry slot with an obsolete snapshot.
        // Neither may an archive that skipped a video: the video can finish or
        // become fetchable with nothing here to observe it, and the retry has to
        // pick it up.
        if (compileStageId && revision === exportRevision && built.skippedVideoCount === 0) {
          cachedZip = {
            stageId: compileStageId,
            resolution,
            burnInSubtitles,
            locale,
            result: built,
          };
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ status: 'failed', error: message });
      if (error instanceof NoScenesError) {
        toast.error(t('export.videoNoScenes'), { id: toastId });
      } else {
        log.error('Video render (compile) failed:', error);
        toast.error(t('export.videoFailed'), { id: toastId });
      }
      activeRenders -= 1;
      releaseIdleObservers();
      return;
    }

    const { zipBlob, stageName } = built;
    const name = `${sanitizeFilename(stageName)}.mp4`;
    // Distinguishing uploading from rendering lets the UI show "Uploading..."
    // instead of a flat 0% while the ZIP is in transit.
    set({ status: 'uploading', queuePosition: null });
    toast.loading(t('export.videoUploading'), { id: toastId });
    inFlightJob = new AbortController();
    const { signal } = inFlightJob;
    const eta = createEta();
    // Once the job is queued it no longer needs this page: an error after that
    // is about the job, not about the upload.
    let queued = false;

    try {
      const body = { courseId: stage!.id, name, bytes: zipBlob.size, fps, quality };
      const { resource } = await sendCommand('render-video', (idempotencyKey) =>
        runtime().registerRender({ idempotencyKey, body }, { signal }),
      );
      const { id } = resource;
      set({ jobId: id });
      const registered = await untilAnswered(
        () => runtime().getRenderSnapshot({ id }, { signal }),
        signal,
      );
      await sendParts({
        file: zipBlob,
        partBytes: registered.upload!.partBytes,
        send: (parts, number, part) => parts.putRenderPart({ id, number, body: part }, { signal }),
        signal,
      });
      const complete = { id, idempotencyKey: newCommandId('complete-render') };
      await untilAnswered(() => runtime().completeRender(complete, { signal }), signal);
      queued = true;

      const job = await followJob(id, signal, (current) => {
        const before = get().status;
        const progress = progressOf(current, eta);
        set(progress);
        if (progress.status === 'queued') {
          toast.loading(
            progress.queuePosition != null
              ? t('export.videoQueuePosition', { position: progress.queuePosition + 1 })
              : t('export.videoQueued'),
            { id: toastId },
          );
        } else if (before !== 'rendering') {
          toast.loading(t('export.videoRendering'), { id: toastId });
        }
      });
      if (job.status === 'failed') throw new Error(job.errorCode);
      if (job.status === 'cancelled') {
        // From another tab.
        set({ status: 'idle', percent: 0, etaMs: null, queuePosition: null, jobId: null });
        toast.dismiss(toastId);
        return;
      }
      downloadRender(job);
      invalidateCachedZip();
      set({ status: 'succeeded', percent: 100, etaMs: 0, jobId: null, ready: job });
      toast.success(t('export.videoMp4Success'), { id: toastId });
      warnAboutExportGaps(t, built);
    } catch (error) {
      if (signal.aborted) {
        toast.dismiss(toastId);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const { jobId } = get();
      // An upload that cannot go on would hold the owner's place in the queue.
      if (jobId && !queued) cancelJob(jobId);
      set({ jobId: null, queuePosition: null });
      // Only degrade to the ZIP when the service is not set up or this server
      // cannot be reached. For real rejections (busy, too large) surface the
      // actual reason instead of silently downloading a ZIP the user didn't ask
      // for, so the failure is honest and retryable.
      const unavailable =
        !queued && (!(error instanceof RuntimeApiError) || error.code === 'RENDER_UNAVAILABLE');
      if (unavailable) {
        saveAs(zipBlob, `${sanitizeFilename(stageName)}-video.zip`);
        invalidateCachedZip();
        set({ status: 'idle', percent: 0, etaMs: null });
        toast.info(t('export.videoServiceUnavailable'), { id: toastId });
        warnAboutExportGaps(t, built);
        return;
      }
      if (error instanceof RuntimeApiError && (error.status === 400 || error.status === 413)) {
        invalidateCachedZip();
      }
      log.error('Video render failed:', error);
      set({ status: 'failed', error: message });
      toast.error(t(rejectionMessageKey(error) ?? 'export.videoFailed'), { id: toastId });
    } finally {
      activeRenders -= 1;
      releaseIdleObservers();
    }
  },
}));
