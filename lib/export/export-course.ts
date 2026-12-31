'use client';

/**
 * Exporting a course. The Runtime makes the file from the saved course
 * (`exports` of the Runtime contract), also when the page is reloaded or closed
 * meanwhile. The toasts and the following are not a component's, so they stay
 * when the user goes to another page of the app.
 */
import { saveAs } from 'file-saver';
import { toast } from 'sonner';
import {
  createRuntimeClient,
  operationUrl,
  RuntimeApiError,
  type ExportFormat,
  type ExportSnapshot,
  type StartExportBody,
} from '@/runtime/contract/generated/sdk';
import { errorText } from '@/lib/i18n/error-text';
import { createLogger } from '@/lib/logger';
import { isVideoFormat, useCourseExports, type VideoInProgress } from '@/lib/store/course-exports';
import { flushStageSave, hasUnsavedCourseEdit } from '@/lib/store/stage';
import { followJob } from '@/lib/utils/follow-job';
import { sendCommand } from '@/lib/utils/runtime-command';
import { untoldJobs } from '@/lib/utils/untold-jobs';
import { createEta } from './export-eta';

const log = createLogger('ExportCourse');

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Sentences of this screen, for the codes that have one here. */
const SENTENCES: Record<string, string> = {
  ACTIVE_EXPORT_LIMIT: 'export.error.active',
  EXPORT_QUEUE_FULL: 'export.error.busy',
  EXPORT_TOO_LARGE: 'export.error.tooLarge',
  EXPORT_PROJECT_UNAVAILABLE: 'export.error.projectUnavailable',
  EXPORT_EMPTY: 'export.nothingToExport',
  RENDER_UNAVAILABLE: 'export.error.videoUnavailable',
};

/** Where one of them is another for a format. */
const FORMAT_SENTENCES: Partial<Record<ExportFormat, Record<string, string>>> = {
  pptx: { EXPORT_TOO_LARGE: 'export.error.slidesTooLarge', EXPORT_EMPTY: 'export.noSlides' },
  'resource-pack': { EXPORT_TOO_LARGE: 'export.error.slidesTooLarge' },
  html: { EXPORT_TOO_LARGE: 'export.error.htmlTooLarge' },
  video: { EXPORT_TOO_LARGE: 'export.error.videoTooLarge' },
  'video-project': { EXPORT_TOO_LARGE: 'export.error.videoTooLarge' },
  'subtitles-srt': { EXPORT_EMPTY: 'export.subtitlesEmpty' },
  'subtitles-vtt': { EXPORT_EMPTY: 'export.subtitlesEmpty' },
};

function failureText(t: Translate, code: string | undefined, format: ExportFormat): string {
  const sentence = code && (FORMAT_SENTENCES[format]?.[code] ?? SENTENCES[code]);
  return errorText(t, code, sentence || 'export.exportFailed');
}

const runtime = () => createRuntimeClient({ baseUrl: '/api' });
const untold = untoldJobs('openmaic.exports');

/** A file that was ready before its cancellation arrived is not wanted any more either. */
const cancelled = new Set<string>();

export function cancelExport(id: string): void {
  cancelled.add(id);
  sendCommand('cancel-export', (idempotencyKey) =>
    runtime().cancelExport({ id, idempotencyKey }),
  ).catch((error) => log.warn('Cancelling the export failed:', error));
}

/** From here on an offline page opens slowly. */
const LARGE_PAGE_BYTES = 100 * 1024 * 1024;

/** What there is to know about the file, in sentences. */
function noticesOf({ format, name, bytes = 0, notices }: ExportSnapshot, t: Translate): string[] {
  const { missingMedia = 0, skippedVideos = 0, unavailableHosts = [] } = notices ?? {};
  const zipped = format === 'html' && name.endsWith('.zip');
  const slow = format === 'html' && !zipped && bytes > LARGE_PAGE_BYTES;
  return [
    ...(zipped ? [t('export.htmlZipFallback'), t('export.htmlZipFallbackDesc')] : []),
    ...(slow ? [t('export.htmlLarge', { size: Math.round(bytes / 1024 / 1024) })] : []),
    ...(missingMedia ? [t('export.mediaMissing', { count: missingMedia })] : []),
    ...(skippedVideos && isVideoFormat(format)
      ? [t('export.videoSkippedClips', { count: skippedVideos })]
      : []),
    ...(unavailableHosts.length
      ? [t('export.needsNetwork', { hosts: unavailableHosts.join(', ') })]
      : []),
  ];
}

/** The browser fetches the file itself, so a large one is never in this page's memory. */
export function saveExport({ id, name }: Pick<ExportSnapshot, 'id' | 'name'>): void {
  saveAs(operationUrl('/api', 'getExportContent', { id }), name);
}

/**
 * The file is there. The page that asked for it saves it at once; a page opened
 * later offers it, since a download out of nowhere would surprise.
 */
function deliver(job: ExportSnapshot, t: Translate, toastId: string | number, asked: boolean) {
  const { id, name } = job;
  // Native downloads have no completion callback. Allow retries while the toast is visible.
  const forget = () => untold.remove(id);
  const save = () => saveExport(job);
  const notices = noticesOf(job, t);
  const show = notices.length ? toast.warning : toast.success;
  if (asked) save();
  show(asked ? t('export.exportSuccess') : t('export.ready', { name }), {
    id: toastId,
    description: notices.join(' ') || undefined,
    duration: asked ? undefined : Infinity,
    closeButton: true,
    action: {
      label: t('export.download'),
      onClick: (event) => {
        event.preventDefault();
        save();
      },
    },
    onDismiss: forget,
    onAutoClose: forget,
  });
}

const following = new Set<string>();

type ExportTarget = Pick<ExportSnapshot, 'format' | 'courseId'>;

function setProgress({ format, courseId }: ExportTarget, progress: VideoInProgress | null): void {
  if (!isVideoFormat(format)) {
    useCourseExports.setState({ busy: progress !== null });
    return;
  }
  useCourseExports.setState((state) => {
    const videoByCourse = new Map(state.videoByCourse);
    if (progress) videoByCourse.set(courseId, progress);
    else videoByCourse.delete(courseId);
    return { videoByCourse };
  });
}

/** Where an export is: in the queue of the videos, or being made. */
export function progressText({ status, queuePosition }: ExportSnapshot, t: Translate): string {
  if (status !== 'queued' || queuePosition === undefined) return t('export.exporting');
  return t('export.videoQueuePosition', { position: queuePosition + 1 });
}

/**
 * Show an export until it has ended, and how it ended. `asked` is what this
 * page asked for; undefined for an export it only goes on with.
 */
async function follow(id: string, t: Translate, toastId: string | number, asked?: ExportTarget) {
  if (following.has(id)) return;
  following.add(id);
  let target = asked;
  const eta = createEta();
  const show = (job: ExportSnapshot) => {
    target = job;
    setProgress(job, { job, etaMs: eta(job.progress) });
    if (isVideoFormat(job.format)) return;
    toast.loading(progressText(job, t), {
      id: toastId,
      description: t('export.keepsExporting'),
      action: { label: t('common.cancel'), onClick: () => cancelExport(id) },
    });
  };
  try {
    const job = await followJob(() => runtime().getExportSnapshot({ id }), show);
    const dropped = cancelled.has(id) || job.status === 'cancelled';
    target = job;
    if (job.status === 'succeeded' && !dropped) {
      if (job.format === 'video') {
        useCourseExports.setState(({ videos }) => ({
          videos: [job, ...videos.filter((other) => other.id !== id)],
        }));
      }
      return deliver(job, t, toastId, asked !== undefined);
    }
    untold.remove(id);
    if (dropped) toast.dismiss(toastId);
    else {
      // The toast keeps what it had unless it is taken away.
      const ended = { id: toastId, action: undefined, description: undefined };
      toast.error(failureText(t, job.errorCode, job.format), ended);
    }
  } catch (error) {
    log.warn('Following the export failed:', error);
    // It has expired, or belongs to who used this browser before.
    if (error instanceof RuntimeApiError && error.status === 404) untold.remove(id);
    toast.dismiss(toastId);
  } finally {
    following.delete(id);
    if (target) setProgress(target, null);
  }
}

/** Read from the server whether it makes videos, and which ones it has. */
export async function refreshVideos(): Promise<readonly ExportSnapshot[]> {
  const { videoAvailable, exports } = await runtime().listExports({});
  const videos = exports.filter((job) => job.format === 'video' && job.status === 'succeeded');
  useCourseExports.setState({ videoAvailable, videos });
  return exports;
}

/**
 * Follow the exports an earlier page of this browser started. A video is also
 * followed when it was asked for in another browser of the same person: it
 * takes long, and only one is made at a time.
 */
export function resumeExports(t: Translate, { videos }: { videos: boolean }): void {
  const resume = (id: string) => void follow(id, t, `export-${id}`);
  untold.all().forEach(resume);
  if (!videos) return;
  refreshVideos()
    .then((exports) => {
      for (const { id, format, status } of exports) {
        if (isVideoFormat(format) && ['queued', 'exporting'].includes(status)) resume(id);
      }
    })
    .catch((error) => log.warn('Reading the exports failed:', error));
}

/** Whether what the user did here is on the server, where the export is made. */
async function saved(courseId: string): Promise<boolean> {
  try {
    await flushStageSave();
  } catch (error) {
    log.warn('Saving the course before its export failed:', error);
    return false;
  }
  return !hasUnsavedCourseEdit(courseId);
}

/** Export a course; resolves once its file is saved, or the export has ended otherwise. */
export async function exportCourse(
  courseId: string,
  body: StartExportBody,
  t: Translate,
): Promise<void> {
  const target = { courseId, format: body.format };
  setProgress(target, { job: null, etaMs: null });
  // The dialog of the videos shows how far one is; a toast only says how it ended.
  const toastId = isVideoFormat(body.format)
    ? `export-${courseId}-${body.format}`
    : toast.loading(t('export.exporting'));
  const fail = (text: string) => {
    setProgress(target, null);
    toast.error(text, { id: toastId });
  };
  if (!(await saved(courseId))) return fail(t('export.error.unsaved'));
  let id: string;
  try {
    const { resource } = await sendCommand('export-course', (idempotencyKey) =>
      runtime().startExport({ id: courseId, idempotencyKey, body }),
    );
    id = resource.id;
  } catch (error) {
    log.error('Starting the export failed:', error);
    return fail(
      failureText(t, error instanceof RuntimeApiError ? error.code : undefined, body.format),
    );
  }
  untold.add(id);
  await follow(id, t, toastId, target);
}
