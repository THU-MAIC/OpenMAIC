/**
 * Server-sent events, to a Node response or as the body of a `Response`: the
 * only place that knows how a frame is written to the wire.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ServerResponse } from 'node:http';

import type { StreamItem } from './handler';

/** A comment often enough that no intermediary takes the stream for idle. */
export const SSE_HEARTBEAT_INTERVAL_MS = 25_000;

/**
 * When to send a comment after a backlog as well. WebKit gives a page the last
 * tens of kilobytes of a burst only once more bytes arrive, so without one the
 * end of a long backlog, `caught_up` with it, waits for the next heartbeat.
 */
const AFTER_BACKLOG_MS = 100;

/**
 * As bytes, not as a string: Node 24.22 and later 24.x (26.9 to 26.13) may
 * never emit `drain` after strings with characters outside ASCII, and the
 * stream would stop there for good (nodejs/node#66781).
 */
function encodeSse({ frame, cursor }: StreamItem<{ type: string }>): Buffer {
  const id = cursor === undefined ? '' : `id: ${cursor}\n`;
  return Buffer.from(`${id}event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
}

/** Resolves once the response takes more, or `signal` aborts. */
function drained(res: ServerResponse, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      res.off('drain', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    res.on('drain', done);
    signal.addEventListener('abort', done);
  });
}

/**
 * Send `frames` until they end or `signal` aborts (the client went away, or
 * the runtime is stopping). The next frame is taken only when the socket
 * accepted the one before, so a slow client never makes the runtime buffer
 * its stream.
 */
export async function sendSse(
  res: ServerResponse,
  frames: AsyncIterable<StreamItem<{ type: string }>>,
  signal: AbortSignal,
  heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
): Promise<void> {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
    'x-content-type-options': 'nosniff',
    // A stream is the last answer on its connection.
    connection: 'close',
  });
  // The client learns the stream is open before its first frame.
  res.flushHeaders();
  const ping = () => {
    if (!res.writableNeedDrain) res.write(': ping\n\n');
  };
  const heartbeat = setInterval(ping, heartbeatIntervalMs);
  let afterBacklog: ReturnType<typeof setTimeout> | undefined;
  try {
    for await (const item of frames) {
      if (signal.aborted) break;
      if (!res.write(encodeSse(item))) await drained(res, signal);
      if (item.frame.type === 'caught_up') afterBacklog = setTimeout(ping, AFTER_BACKLOG_MS);
    }
    // Someone who does not read would hold a stopping runtime; the cursor brings the rest.
    if (signal.aborted && res.writableNeedDrain) res.destroy();
    else res.end();
  } finally {
    clearInterval(heartbeat);
    clearTimeout(afterBacklog);
  }
}

const PING = Buffer.from(': ping\n\n');

/**
 * `frames` as the body of a `Response`, until they end or `signal` aborts. The
 * next frame is taken only when the reader wants one. `onCancel` releases admission
 * on every exit, including an end initiated by the producer.
 */
export function sseBody(
  frames: AsyncIterable<StreamItem<{ type: string }>>,
  signal: AbortSignal,
  onCancel: () => void,
  heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
): ReadableStream<Uint8Array> {
  // The reader pulls from a context of its own; the frames belong to this one.
  const inScope = AsyncLocalStorage.snapshot();
  const iterator = frames[Symbol.asyncIterator]();
  let open = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let afterBacklog: ReturnType<typeof setTimeout> | undefined;
  let ping = () => {};
  let onAbort = () => {};
  const finish = () => {
    if (!open) return;
    open = false;
    clearInterval(heartbeat);
    clearTimeout(afterBacklog);
    signal.removeEventListener('abort', onAbort);
    onCancel();
    // Lets go of what the frames hold when nobody asks for the next one.
    void Promise.resolve(inScope(() => iterator.return?.())).catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      ping = () => {
        if (open && (controller.desiredSize ?? 0) > 0) controller.enqueue(PING);
      };
      onAbort = () => {
        finish();
        controller.close();
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      heartbeat = setInterval(ping, heartbeatIntervalMs);
    },
    async pull(controller) {
      try {
        const { done, value } = await inScope(() => iterator.next());
        if (!open) return;
        if (done) {
          finish();
          return controller.close();
        }
        controller.enqueue(encodeSse(value));
        if (value.frame.type === 'caught_up') afterBacklog = setTimeout(ping, AFTER_BACKLOG_MS);
      } catch (error) {
        if (!open) return;
        finish();
        controller.error(error);
      }
    },
    cancel: finish,
  });
}
