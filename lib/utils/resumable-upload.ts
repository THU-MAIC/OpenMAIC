/**
 * Sending a file to the Runtime in parts. A request whose answer was lost is
 * sent again, so an upload goes on by itself after the connection was gone,
 * from the part it had reached.
 */
import {
  createRuntimeClient,
  type RuntimeApiError,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import { isAnswerLost } from '@/lib/utils/runtime-command';

/** How long an upload keeps trying while the browser says it is online. */
const GIVE_UP_AFTER_MS = 60_000;
const RETRY_MS = 1_000;
const MAX_RETRY_MS = 8_000;
/** A part none of whose bytes move for so long was lost with its connection. */
const STALLED_AFTER_MS = 30_000;

const aborted = () => new DOMException('The upload was cancelled', 'AbortError');

const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/** Resolves after `ms`, or as soon as the browser is online again. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(aborted());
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
export async function untilAnswered<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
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
        reject(new TypeError('Failed to upload the part'));
      };
      xhr.onerror = lost;
      xhr.onabort = lost;
      signal?.addEventListener('abort', cancel);
      moving();
      xhr.send(init?.body as XMLHttpRequestBodyInit);
    });
}

export interface PartsUpload {
  readonly file: Blob;
  readonly partBytes: number;
  /** Sends part `number`, from 1. A part may be sent twice. */
  readonly send: (parts: RuntimeClient, number: string, body: ArrayBuffer) => Promise<unknown>;
  /** Hears the share of the file's bytes sent, 0 to 1. */
  readonly onProgress?: (sent: number) => void;
  readonly signal?: AbortSignal;
}

/** Send every part of `file`, one after the other. */
export async function sendParts({ file, partBytes, send, onProgress, signal }: PartsUpload) {
  let before = 0;
  const report = (bytes: number) => onProgress?.(Math.min(1, (before + bytes) / file.size));
  const parts = createRuntimeClient({ baseUrl: '/api', fetch: fetchReporting(report) });
  for (let number = 1; before < file.size; number += 1) {
    const body = await file.slice(before, before + partBytes).arrayBuffer();
    await untilAnswered(() => send(parts, String(number), body), signal);
    before += body.byteLength;
    report(0);
  }
}
