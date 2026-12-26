/**
 * What a run event stream sends, apart from how: the reads behind the web's
 * SSE route (`GET /api/generation-runs/:id/events`) and the Runtime kernel's
 * streams, as frames that no transport has encoded yet.
 *
 * A read hands its frames to `write` in order and stops at the first one that
 * is refused; its cursor stays behind that frame, so the next read goes on
 * from the same place. Nothing is skipped or sent twice.
 */
import {
  subscribeAgentEventWakeup,
  type AgentEventWakeupRoute,
} from '@/lib/server/agent-runtime/event-notify-bus';
import { createLogger } from '@/lib/logger';
import { isDatabaseConnectionError } from '@/lib/persistence/database-connection';

import { readGenerationRunEvents } from './store';
import type { GenerationRunEvent } from './types';

const log = createLogger('GenerationRunStream');

/** The fallback poll: NOTIFY wakes a stream within ~100 ms; this catches a lost one. */
export const RUN_EVENTS_POLL_INTERVAL_MS = 5_000;
const PAGE = 500;

/** Read what is new and write it; `write` answers false for a frame it did not take. */
export type FrameRead<Frame> = (write: (frame: Frame) => boolean) => Promise<void>;

export type RunStreamFrame =
  | { type: 'event'; event: GenerationRunEvent; phase: 'backlog' | 'live' }
  /** The backlog after `from` has been sent; live events follow. */
  | { type: 'caught_up'; from: number; seq: number }
  /** The events right after `from` were compacted away; the next one kept is `oldestSeq`. */
  | { type: 'resync'; from: number; oldestSeq: number };

/** The events of a run after `from`, in order. The caller has checked ownership. */
export function readRunFrames(runId: string, from: number): FrameRead<RunStreamFrame> {
  let cursor = from;
  let caughtUp = false;
  return async (write) => {
    for (;;) {
      const page = await readGenerationRunEvents(runId, cursor, PAGE);
      // A gap after the cursor means the events were compacted away (a
      // finished run keeps its final ones): the client reloads the
      // snapshot, then follows on from what is kept.
      if (page.length > 0 && page[0]!.seq > cursor + 1) {
        const oldestSeq = page[0]!.seq;
        if (!write({ type: 'resync', from: cursor, oldestSeq })) return;
        cursor = oldestSeq - 1;
      }
      for (const event of page) {
        if (!write({ type: 'event', event, phase: caughtUp ? 'live' : 'backlog' })) return;
        cursor = event.seq;
      }
      if (page.length < PAGE) break;
    }
    if (!caughtUp) caughtUp = write({ type: 'caught_up', from, seq: cursor });
  };
}

/** Frames read ahead of the consumer at once. */
const BATCH = 500;

/**
 * The frames of `read` as they are consumed: a batch is read only once the one
 * before it was taken, so a slow consumer holds at most one batch. Between
 * reads it waits for the wake-up or the fallback poll, and with `minGapMs` at
 * least that long after the last read began, so that a burst of wake-ups costs
 * one read. Ends when `signal` aborts; a failed read is retried by the next one.
 */
export async function* followFrames<Frame>(
  read: FrameRead<Frame>,
  options: {
    wakeup: AgentEventWakeupRoute;
    pollIntervalMs: number | (() => number);
    /** A study subscribes to its own changes and those of its current roles. */
    subscribe?: (wake: () => void) => () => void;
    minGapMs?: number;
    signal: AbortSignal;
  },
): AsyncGenerator<Frame, void, undefined> {
  const { signal, minGapMs = 0 } = options;
  let woken = false;
  let wake = () => {};
  /** For `ms`, or until the next wake-up or the abort. */
  const pause = async (ms: number) => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    wake = () => {};
  };
  const onWake = () => {
    woken = true;
    wake();
  };
  // Before the first read, so a commit racing the backlog is not left to the poll.
  const unsubscribe = options.subscribe
    ? options.subscribe(onWake)
    : subscribeAgentEventWakeup(options.wakeup, onWake);
  signal.addEventListener('abort', onWake, { once: true });
  try {
    while (!signal.aborted) {
      woken = false;
      const nextRead = performance.now() + minGapMs;
      const batch: Frame[] = [];
      let more = false;
      try {
        await read((frame) => {
          if (batch.length >= BATCH) {
            more = true;
            return false;
          }
          batch.push(frame);
          return true;
        });
      } catch (error) {
        if (!isDatabaseConnectionError(error)) {
          log.warn('A stream read failed; it is tried again', error);
        }
      }
      for (const frame of batch) {
        if (signal.aborted) return;
        yield frame;
      }
      if (more) continue;
      if (!woken)
        await pause(
          typeof options.pollIntervalMs === 'function'
            ? options.pollIntervalMs()
            : options.pollIntervalMs,
        );
      for (let left; !signal.aborted && (left = nextRead - performance.now()) > 0; ) {
        await pause(left);
      }
    }
  } finally {
    signal.removeEventListener('abort', onWake);
    unsubscribe();
  }
}
