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
  type ExportNotices,
  type ExportSnapshot,
  type StartExportBody,
} from '@/runtime/contract/generated/sdk';
import { errorText } from '@/lib/i18n/error-text';
import { createLogger } from '@/lib/logger';
import { setExportBusy } from '@/lib/store/export-busy';
import { flushStageSave, hasUnsavedCourseEdit } from '@/lib/store/stage';
import { followJob } from '@/lib/utils/follow-job';
import { sendCommand } from '@/lib/utils/runtime-command';
import { untoldJobs } from '@/lib/utils/untold-jobs';

const log = createLogger('ExportCourse');

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Sentences of this screen, for the codes that have one here. */
const SENTENCES: Record<string, string> = {
  ACTIVE_EXPORT_LIMIT: 'export.error.active',
  EXPORT_QUEUE_FULL: 'export.error.busy',
  EXPORT_TOO_LARGE: 'export.error.tooLarge',
  EXPORT_PROJECT_UNAVAILABLE: 'export.error.projectUnavailable',
};

const failureText = (t: Translate, code: string | undefined) =>
  errorText(t, code, (code && SENTENCES[code]) || 'export.exportFailed');

const runtime = () => createRuntimeClient({ baseUrl: '/api' });
const untold = untoldJobs('openmaic.exports');

function cancel(id: string): void {
  sendCommand('cancel-export', (idempotencyKey) =>
    runtime().cancelExport({ id, idempotencyKey }),
  ).catch((error) => log.warn('Cancelling the export failed:', error));
}

/** What the file lacks, in sentences. */
function lacking(t: Translate, { missingMedia, unavailableHosts }: ExportNotices): string[] {
  return [
    ...(missingMedia ? [t('export.mediaMissing', { count: missingMedia })] : []),
    ...(unavailableHosts.length
      ? [t('export.needsNetwork', { hosts: unavailableHosts.join(', ') })]
      : []),
  ];
}

/**
 * The file is there. The page that asked for it saves it at once; a page opened
 * later offers it, since a download out of nowhere would surprise.
 */
function deliver(job: ExportSnapshot, t: Translate, toastId: string | number, asked: boolean) {
  const { id, name } = job;
  // Native downloads have no completion callback. Allow retries while the toast is visible.
  const forget = () => untold.remove(id);
  const save = () => saveAs(operationUrl('/api', 'getExportContent', { id }), name);
  const notices = job.notices ? lacking(t, job.notices) : [];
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

/** Show an export until it has ended, and how it ended. */
async function follow(id: string, t: Translate, toastId: string | number, asked: boolean) {
  if (following.has(id)) return;
  following.add(id);
  const show = () => {
    setExportBusy('classroomZip', true);
    toast.loading(t('export.exporting'), {
      id: toastId,
      description: t('export.keepsExporting'),
      action: { label: t('common.cancel'), onClick: () => cancel(id) },
    });
  };
  try {
    const job = await followJob(() => runtime().getExportSnapshot({ id }), show);
    if (job.status === 'succeeded') return deliver(job, t, toastId, asked);
    untold.remove(id);
    if (job.status === 'cancelled') toast.dismiss(toastId);
    else {
      // The toast keeps what it had unless it is taken away.
      const ended = { id: toastId, action: undefined, description: undefined };
      toast.error(failureText(t, job.errorCode), ended);
    }
  } catch (error) {
    log.warn('Following the export failed:', error);
    // It has expired, or belongs to who used this browser before.
    if (error instanceof RuntimeApiError && error.status === 404) untold.remove(id);
    toast.dismiss(toastId);
  } finally {
    following.delete(id);
    setExportBusy('classroomZip', false);
  }
}

/** Follow the exports an earlier page of this browser started. */
export function resumeExports(t: Translate): void {
  for (const id of untold.all()) void follow(id, t, `export-${id}`, false);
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
  setExportBusy('classroomZip', true);
  const toastId = toast.loading(t('export.exporting'));
  const fail = (text: string) => {
    setExportBusy('classroomZip', false);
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
    return fail(failureText(t, error instanceof RuntimeApiError ? error.code : undefined));
  }
  untold.add(id);
  await follow(id, t, toastId, true);
}
