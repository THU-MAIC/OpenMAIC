'use client';

/**
 * Importing a course package or a PowerPoint file. The page only sends it: the Runtime creates the
 * course (`imports` of the Runtime contract), also when the page is reloaded or
 * closed meanwhile. The toasts and the following are not a component's, so
 * they stay when the user goes to another page of the app.
 */
import { toast } from 'sonner';
import {
  createRuntimeClient,
  RuntimeApiError,
  type ImportSnapshot,
} from '@/runtime/contract/generated/sdk';
import { errorText } from '@/lib/i18n/error-text';
import { createLogger } from '@/lib/logger';
import { followJob } from '@/lib/utils/follow-job';
import { sendParts, untilAnswered } from '@/lib/utils/resumable-upload';
import { sendCommand } from '@/lib/utils/runtime-command';
import { LIBRARY_CHANGED_EVENT } from '@/lib/utils/stage-storage';
import { untoldJobs } from '@/lib/utils/untold-jobs';

const log = createLogger('ImportClassroom');

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Sentences of this screen, for the codes that have one here. */
const SENTENCES: Record<string, string> = {
  IMPORT_INVALID_COURSE: 'import.error.damaged',
  IMPORT_UNSUPPORTED_VERSION: 'import.error.newerVersion',
  IMPORT_INVALID_PPTX: 'import.error.invalidPptx',
  IMPORT_PPTX_TOO_LARGE: 'import.error.pptxTooLarge',
  IMPORT_TOO_LARGE: 'import.error.tooLarge',
  ASSET_QUOTA_EXCEEDED: 'import.error.storageFull',
  ACTIVE_IMPORT_LIMIT: 'import.error.busy',
  IMPORT_QUEUE_FULL: 'import.error.busy',
};

function failureText(t: Translate, code: string | undefined, name: string) {
  if (code === 'IMPORT_INVALID_PACKAGE') {
    return errorText(
      t,
      code,
      /\.maic\.zip$/i.test(name) ? 'import.error.damaged' : 'import.error.invalidZip',
    );
  }
  return errorText(t, code, (code && SENTENCES[code]) || 'import.error.failed');
}

const runtime = () => createRuntimeClient({ baseUrl: '/api' });

const untold = untoldJobs('openmaic.imports');

function cancel(id: string): void {
  sendCommand('cancel-import', (idempotencyKey) =>
    runtime().cancelImport({ id, idempotencyKey }),
  ).catch((error) => log.warn('Cancelling the import failed:', error));
}

const following = new Set<string>();

/** Show a queued import until it has ended, and how it ended. */
async function follow(id: string, t: Translate, toastId: string | number = `import-${id}`) {
  if (following.has(id)) return;
  following.add(id);
  const show = ({ name }: Pick<ImportSnapshot, 'name'>) =>
    toast.loading(t('import.importing', { name }), {
      id: toastId,
      description: t('import.leaveHint'),
      action: { label: t('common.cancel'), onClick: () => cancel(id) },
    });
  // The toast keeps what it had unless it is taken away.
  const ended = { id: toastId, action: undefined, description: undefined };
  try {
    const job = await followJob(() => runtime().getImportSnapshot({ id }), show);
    untold.remove(id);
    if (job.status === 'succeeded') {
      window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
      toast.success(t('import.success'), ended);
    } else if (job.status === 'cancelled') toast.dismiss(toastId);
    else toast.error(failureText(t, job.errorCode, job.name), ended);
  } catch (error) {
    log.warn('Following the import failed:', error);
    // It has expired, or belongs to who used this browser before.
    if (error instanceof RuntimeApiError && error.status === 404) untold.remove(id);
    toast.dismiss(toastId);
  } finally {
    following.delete(id);
  }
}

/** Follow the imports an earlier page of this browser started. */
export function resumeImports(t: Translate): void {
  for (const id of untold.all()) void follow(id, t);
}

/** Send the file; resolves once the import no longer needs the page, or has failed. */
export async function importClassroom(file: File, folderId: string | undefined, t: Translate) {
  const { name } = file;
  const upload = new AbortController();
  const { signal } = upload;
  const toastId = toast.loading(t('import.uploading', { name, percent: 0 }));
  const show = (sent: number) =>
    toast.loading(t('import.uploading', { name, percent: Math.floor(sent * 100) }), {
      id: toastId,
      action: { label: t('common.cancel'), onClick: () => upload.abort() },
    });
  let registered: string | undefined;
  try {
    const body = { name, bytes: file.size, folderId: folderId ?? null };
    const { resource } = await sendCommand('import-course', (idempotencyKey) =>
      runtime().registerImport({ idempotencyKey, body }, { signal }),
    );
    const { id } = resource;
    registered = id;
    show(0);
    const { upload: parts } = await untilAnswered(
      () => runtime().getImportSnapshot({ id }, { signal }),
      signal,
    );
    await sendParts({
      file,
      partBytes: parts!.partBytes,
      send: (client, number, bytes) =>
        client.putImportPart({ id, number, body: bytes }, { signal }),
      onProgress: show,
      signal,
    });
    await untilAnswered(
      () =>
        sendCommand('complete-import', (idempotencyKey) =>
          runtime().completeImport({ id, idempotencyKey }),
        ),
      signal,
    );
    untold.add(id);
    void follow(id, t, toastId);
  } catch (error) {
    if (registered) cancel(registered);
    if (signal.aborted) {
      toast.dismiss(toastId);
      return;
    }
    log.error('Uploading the course failed:', error);
    const { status, code } = error instanceof RuntimeApiError ? error : {};
    // A proxy in front of the server answers 413 too.
    const tooLarge = /\.pptx$/i.test(name) ? 'IMPORT_PPTX_TOO_LARGE' : 'IMPORT_TOO_LARGE';
    const text = failureText(t, status === 413 ? tooLarge : code, name);
    toast.error(text, { id: toastId, action: undefined });
  }
}
