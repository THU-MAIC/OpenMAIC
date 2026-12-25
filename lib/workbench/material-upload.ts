/**
 * Uploads a file into the owner's library over the Runtime contract: it is
 * registered, sent in parts and completed. A request whose answer was lost is
 * sent again, so an upload goes on by itself after the connection was gone,
 * from the part it had reached. Each of them may be repeated: the commands
 * carry their key, and a part sent twice takes its own place.
 *
 * An upload that fails or is cancelled is given up on the server too, which
 * otherwise does so after a day.
 */
import {
  createRuntimeClient,
  RuntimeApiError,
  type MaterialSnapshot,
} from '@/runtime/contract/generated/sdk';
import { newCommandId } from '@/lib/utils/command-id';
import { isAnswerLost } from '@/lib/utils/runtime-command';

import { UploadRefusedError } from './upload-refused';

/** How long an upload keeps trying while the browser says it is online. */
const GIVE_UP_AFTER_MS = 60_000;
const RETRY_MS = 1_000;
const MAX_RETRY_MS = 8_000;
/** A part none of whose bytes move for so long was lost with its connection. */
const STALLED_AFTER_MS = 30_000;

/** What the server itself refuses a file for: the app says these in the reader's language. */
const OWN_REFUSALS: ReadonlySet<string> = new Set([
  'INVALID_SIZE',
  'UNSUPPORTED_TYPE',
  'MATERIAL_QUOTA_EXCEEDED',
]);

const aborted = () => new DOMException('The upload was cancelled', 'AbortError');

const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/** Resolves after `ms`, or as soon as the browser is online again. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const end = (settle: () => void) => () => {
      clearTimeout(timer);
      globalThis.removeEventListener?.('online', resume);
      signal?.removeEventListener('abort', cancel);
      settle();
    };
    const resume = end(resolve);
    const cancel = end(() => reject(aborted()));
    const timer = setTimeout(resume, ms);
    globalThis.addEventListener?.('online', resume);
    signal?.addEventListener('abort', cancel);
  });
}

/** Send a request until it is answered. The time offline does not count. */
async function untilAnswered<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let failingSince: number | undefined;
  for (let delay = RETRY_MS; ; delay = Math.min(delay * 2, MAX_RETRY_MS)) {
    if (signal?.aborted) throw aborted();
    try {
      return await send();
    } catch (error) {
      if (signal?.aborted) throw aborted();
      // 503: the runtime is starting again, or busy with the owner's other work.
      const again = isAnswerLost(error) || (error as RuntimeApiError).status === 503;
      if (!again) throw error;
      if (offline()) failingSince = undefined;
      else if (Date.now() - (failingSince ??= Date.now()) >= GIVE_UP_AFTER_MS) throw error;
    }
    await pause(delay, signal);
  }
}

/** `fetch` for a part, over XMLHttpRequest: `fetch` does not say how much was sent. */
function fetchReporting(onSent: (bytes: number) => void): typeof fetch {
  return (url, init) =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const signal = init?.signal;
      let stalled: ReturnType<typeof setTimeout> | undefined;
      const moving = () => {
        clearTimeout(stalled);
        stalled = setTimeout(() => xhr.abort(), STALLED_AFTER_MS);
      };
      const cancel = () => xhr.abort();
      const end = () => {
        clearTimeout(stalled);
        signal?.removeEventListener('abort', cancel);
      };
      xhr.open(init?.method ?? 'GET', String(url));
      new Headers(init?.headers).forEach((value, name) => xhr.setRequestHeader(name, value));
      xhr.upload.onprogress = (event) => {
        moving();
        onSent(event.loaded);
      };
      xhr.onload = () => {
        end();
        resolve(new Response(xhr.responseText, { status: xhr.status }));
      };
      const lost = () => {
        end();
        reject(new TypeError('Failed to upload the material'));
      };
      xhr.onerror = lost;
      xhr.onabort = lost;
      signal?.addEventListener('abort', cancel);
      moving();
      xhr.send(init?.body as XMLHttpRequestBodyInit);
    });
}

function asRefusal(error: unknown): never {
  if (!(error instanceof RuntimeApiError)) throw error;
  const { status, code, message } = error;
  // `HTTP_413` and the like: not an answer of the server, but of what is in front of it.
  const unnamed = code === `HTTP_${status}`;
  if (status >= 500 || unnamed || OWN_REFUSALS.has(code)) throw error;
  console.warn(`[materials] the upload was refused: ${code}: ${message}`);
  throw new UploadRefusedError(status, code, message);
}

/**
 * The material `file` became, as the server knows it. `onProgress` hears the
 * share of its bytes sent, 0 to 1. Rejects with an {@link UploadRefusedError},
 * the `RuntimeApiError` of another failure, or an `AbortError` when `signal`
 * cancels it.
 */
export async function uploadMaterialFile(
  file: File,
  {
    mimeType,
    onProgress,
    signal,
  }: { mimeType?: string; onProgress?: (sent: number) => void; signal?: AbortSignal } = {},
): Promise<MaterialSnapshot> {
  let before = 0;
  const report = (bytes: number) => onProgress?.(Math.min(1, (before + bytes) / file.size));
  const runtime = createRuntimeClient({ baseUrl: '/api' });
  const parts = createRuntimeClient({ baseUrl: '/api', fetch: fetchReporting(report) });
  const request = { signal };

  const register = {
    idempotencyKey: newCommandId('upload-material'),
    body: { name: file.name, bytes: file.size, ...(mimeType ? { mimeType } : {}) },
  };
  const registered = untilAnswered(() => runtime.registerMaterial(register, request), signal);
  const { id } = (await registered.catch(asRefusal)).resource;
  try {
    const read = () => runtime.getMaterialSnapshot({ id }, request);
    const { partBytes } = (await untilAnswered(read, signal)).upload!;
    for (let number = 1; before < file.size; number += 1) {
      const body = await file.slice(before, before + partBytes).arrayBuffer();
      const part = { id, number: String(number), body };
      await untilAnswered(() => parts.putMaterialPart(part, request), signal);
      before += body.byteLength;
      report(0);
    }
    const complete = { id, idempotencyKey: newCommandId('complete-material') };
    await untilAnswered(() => runtime.completeMaterial(complete, request), signal);
    return await untilAnswered(read, signal);
  } catch (error) {
    const give = { id, idempotencyKey: newCommandId('give-up-upload') };
    void runtime.deleteMaterial(give).catch(() => undefined);
    throw error;
  }
}
