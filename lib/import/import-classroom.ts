'use client';

/**
 * Importing a course package. The page only sends it: the Runtime creates the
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

const log = createLogger('ImportClassroom');

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Sentences of this screen, for the codes that have one here. */
const SENTENCES: Record<string, string> = {
  IMPORT_INVALID_PACKAGE: 'import.error.invalidZip',
  IMPORT_INVALID_COURSE: 'import.error.damaged',
  IMPORT_UNSUPPORTED_VERSION: 'import.error.newerVersion',
  IMPORT_TOO_LARGE: 'import.error.tooLarge',
  INVALID_SIZE: 'import.error.tooLarge',
  ASSET_QUOTA_EXCEEDED: 'import.error.storageFull',
  ACTIVE_IMPORT_LIMIT: 'import.error.busy',
  IMPORT_QUEUE_FULL: 'import.error.busy',
};

const failureText = (t: Translate, code: string | undefined) =>
  errorText(t, code, (code && SENTENCES[code]) || 'import.error.failed');

const runtime = () => createRuntimeClient({ baseUrl: '/api' });

/** The imports whose end this browser has not told the user yet, also after a reload. */
const UNTOLD_KEY = 'openmaic.imports';

function untold(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(UNTOLD_KEY) ?? '[]');
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function setUntold(id: string, waiting: boolean): void {
  try {
    const others = untold().filter((other) => other !== id);
    localStorage.setItem(UNTOLD_KEY, JSON.stringify(waiting ? [...others, id] : others));
  } catch {
    // Without storage a reloaded page does not say how the import ended.
  }
}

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
    setUntold(id, false);
    if (job.status === 'succeeded') {
      window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
      toast.success(t('import.success'), ended);
    } else if (job.status === 'cancelled') toast.dismiss(toastId);
    else toast.error(failureText(t, job.errorCode), ended);
  } catch (error) {
    log.warn('Following the import failed:', error);
    // It has expired, or belongs to who used this browser before.
    if (error instanceof RuntimeApiError && error.status === 404) setUntold(id, false);
    toast.dismiss(toastId);
  } finally {
    following.delete(id);
  }
}

/** Follow the imports an earlier page of this browser started. */
export function resumeImports(t: Translate): void {
  for (const id of untold()) void follow(id, t);
}

/** Send the package; resolves once the import no longer needs the page, or has failed. */
export async function importClassroom(file: File, folderId: string | undefined, t: Translate) {
  const upload = new AbortController();
  const { signal } = upload;
  const toastId = toast.loading(t('import.uploading', { percent: 0 }));
  const show = (sent: number) =>
    toast.loading(t('import.uploading', { percent: Math.floor(sent * 100) }), {
      id: toastId,
      action: { label: t('common.cancel'), onClick: () => upload.abort() },
    });
  let registered: string | undefined;
  try {
    const body = { name: file.name, bytes: file.size, folderId: folderId ?? null };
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
    setUntold(id, true);
    void follow(id, t, toastId);
  } catch (error) {
    if (registered) cancel(registered);
    if (signal.aborted) {
      toast.dismiss(toastId);
      return;
    }
    log.error('Uploading the course package failed:', error);
    const { status, code } = error instanceof RuntimeApiError ? error : {};
    // A proxy in front of the server answers 413 too.
    const text = failureText(t, status === 413 ? 'INVALID_SIZE' : code);
    toast.error(text, { id: toastId, action: undefined });
  }
}
