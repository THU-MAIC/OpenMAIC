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
import { runPolledTask } from '@/lib/media/polled-task';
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
const MAX_POLL_ATTEMPTS = Math.ceil((60 * 60 * 1000) / POLL_INTERVAL_MS);
const MAX_CONSECUTIVE_POLL_FAILURES = 3;
const RETRYABLE_POLL_STATUSES = new Set([502, 503, 504]);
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

interface JobStatusResponse {
  jobId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress?: number;
  currentStage?: string;
  queuePosition?: number;
  error?: string;
  done?: boolean;
}

interface VideoRenderState {
  status: VideoRenderStatus;
  /** 0..100. */
  percent: number;
  /** Estimated milliseconds remaining, or null while unknown. */
  etaMs: number | null;
  /** Position in the render queue (0 = next), or null when not queued. */
  queuePosition: number | null;
  filename: string | null;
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

function rejectionMessageKey(status: number | null, reason?: string): string | undefined {
  if (status === 413) return 'export.videoTooLarge';
  if (status !== 429) return undefined;
  if (reason === 'queue_full') return 'export.videoQueueFull';
  if (reason === 'per_identity_limit') return 'export.videoRenderInProgress';
  return undefined;
}

export const useVideoRenderStore = create<VideoRenderState>()((set, get) => ({
  status: 'idle',
  percent: 0,
  etaMs: null,
  queuePosition: null,
  filename: null,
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
      filename: null,
      error: null,
    });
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
      filename: null,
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
    const filename = `${sanitizeFilename(stageName)}.mp4`;
    // The upload to the render service starts now. Distinguishing uploading from
    // rendering lets the UI show "Uploading..." instead of a flat 0% while the
    // ZIP is in transit and the server hasn't started the render yet.
    set({ status: 'uploading', filename, queuePosition: null });

    // ETA via recent speed: track the previous (percent, timestamp) sample,
    // derive an instantaneous percent-per-ms rate, EMA-smooth it, and project
    // the remaining percent onto it. Reacts to the render's speed regime
    // changes (worker drop, encode) far better than a whole-run average.
    let lastPercent: number | null = null;
    let lastTs = 0;
    let smoothedSpeed: number | null = null; // percent per ms
    // Set once the service accepts the job. Lets the catch below distinguish a
    // *submit* failure (nothing started) from a failure after the render began
    // (hard error, and cancel the server job to free its slot).
    let submittedJobId: string | null = null;
    // HTTP status of a failed submit, so the catch can tell "service genuinely
    // unavailable" (degrade to ZIP) from a real rejection like 429/413/5xx
    // (surface the error instead of an unsolicited download). null = fetch threw.
    let submitStatus: number | null = null;
    let submitReason: string | undefined;
    let consecutivePollFailures = 0;

    try {
      const form = new FormData();
      form.append('project', zipBlob, 'project.zip');
      form.append('fps', String(fps));
      form.append('quality', quality);
      form.append('format', 'mp4');

      toast.loading(t('export.videoUploading'), { id: toastId });

      const mp4 = await runPolledTask<Blob>({
        label: 'render-video',
        intervalMs: POLL_INTERVAL_MS,
        maxAttempts: MAX_POLL_ATTEMPTS,
        submit: async () => {
          const res = await fetch('/api/export-video/render', { method: 'POST', body: form });
          const data = (await res.json().catch(() => ({}))) as {
            jobId?: string;
            error?: string;
            details?: string;
            reason?: string;
          };
          if (!res.ok || !data.jobId) {
            submitStatus = res.status;
            submitReason = data.reason;
            const detail = [data.error, data.details].filter(Boolean).join(': ');
            return { status: 'failed', message: detail || `HTTP ${res.status}` };
          }
          submittedJobId = data.jobId;
          return { status: 'submitted', taskId: data.jobId };
        },
        poll: async (jobId) => {
          // The accepted job can outlive a temporary loss of its status route.
          const res = await fetch(`/api/export-video/render/${jobId}`).catch((error: unknown) => {
            if (
              error instanceof TypeError &&
              ++consecutivePollFailures < MAX_CONSECUTIVE_POLL_FAILURES
            ) {
              return null;
            }
            throw error;
          });
          if (!res) return { status: 'pending' };

          const data = (await res.json().catch(() => ({}))) as JobStatusResponse;
          if (!res.ok) {
            if (
              RETRYABLE_POLL_STATUSES.has(res.status) &&
              ++consecutivePollFailures < MAX_CONSECUTIVE_POLL_FAILURES
            ) {
              return { status: 'pending' };
            }
            return { status: 'failed', message: data.error || `HTTP ${res.status}` };
          }
          consecutivePollFailures = 0;

          const percent = Math.round((data.progress ?? 0) * 100);

          // Derive a recent speed (percent/ms) from the delta since the last
          // sample, EMA-smooth it, then project the remaining percent. Only
          // forward progress updates the speed; stalls/regressions are ignored
          // so a paused stage doesn't blow the ETA up to infinity.
          const now = Date.now();
          let etaMs = get().etaMs;
          if (lastPercent != null && percent > lastPercent && now > lastTs) {
            const sample = (percent - lastPercent) / (now - lastTs);
            smoothedSpeed =
              smoothedSpeed == null
                ? sample
                : SPEED_SMOOTHING * sample + (1 - SPEED_SMOOTHING) * smoothedSpeed;
          }
          if (percent >= ETA_MIN_PERCENT && percent < 100 && smoothedSpeed && smoothedSpeed > 0) {
            etaMs = (100 - percent) / smoothedSpeed;
          }
          if (lastPercent == null || percent > lastPercent) {
            lastPercent = percent;
            lastTs = now;
          }

          const jobQueuePosition =
            typeof data.queuePosition === 'number' ? data.queuePosition : null;
          if (data.status === 'queued') {
            set({ status: 'queued', queuePosition: jobQueuePosition, percent: 0, etaMs: null });
            toast.loading(
              jobQueuePosition != null
                ? t('export.videoQueuePosition', { position: jobQueuePosition + 1 })
                : t('export.videoQueued'),
              { id: toastId },
            );
          } else if (data.status === 'running') {
            if (get().status === 'queued' || get().status === 'uploading') {
              set({ status: 'rendering', queuePosition: null });
              toast.loading(t('export.videoRendering'), { id: toastId });
            }
            set({ percent, etaMs });
          } else {
            set({ percent, etaMs });
          }

          if (data.status === 'succeeded') {
            const dl = await fetch(`/api/export-video/render/${jobId}/download`);
            if (!dl.ok) return { status: 'failed', message: `download HTTP ${dl.status}` };
            return { status: 'done', result: await dl.blob() };
          }
          if (data.status === 'failed' || data.status === 'cancelled') {
            return { status: 'failed', message: data.error || data.status };
          }
          return { status: 'pending', detail: data.currentStage };
        },
      });

      saveAs(mp4, filename);
      invalidateCachedZip();
      set({ status: 'succeeded', percent: 100, etaMs: 0 });
      toast.success(t('export.videoMp4Success'), { id: toastId });
      warnAboutExportGaps(t, built);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (submittedJobId == null) {
        // The submit never succeeded. Only degrade to the ZIP when the service
        // is genuinely unavailable — not configured (501) or unreachable (fetch
        // threw, submitStatus null). For real rejections (429 busy, 413 too
        // large, 5xx) surface the actual reason instead of silently downloading
        // a ZIP the user didn't ask for, so the failure is honest and retryable.
        const unavailable = submitStatus == null || submitStatus === 501;
        if (unavailable) {
          saveAs(zipBlob, `${sanitizeFilename(stageName)}-video.zip`);
          invalidateCachedZip();
          set({ status: 'idle', percent: 0, etaMs: null });
          toast.info(t('export.videoServiceUnavailable'), { id: toastId });
          warnAboutExportGaps(t, built);
        } else {
          if (submitStatus === 400 || submitStatus === 413) invalidateCachedZip();
          set({ status: 'failed', error: message, queuePosition: null });
          const key = rejectionMessageKey(submitStatus, submitReason);
          toast.error(t(key ?? 'export.videoFailed'), { id: toastId });
        }
      } else {
        // The render started but failed / timed out. Cancel the server job so it
        // doesn't hold a concurrency slot and scratch space, then surface the error.
        void fetch(`/api/export-video/render/${submittedJobId}`, { method: 'DELETE' }).catch(
          () => {},
        );
        log.error('Video render failed:', error);
        set({ status: 'failed', error: message, queuePosition: null });
        toast.error(t('export.videoFailed'), { id: toastId });
      }
    } finally {
      activeRenders -= 1;
      releaseIdleObservers();
    }
  },
}));
