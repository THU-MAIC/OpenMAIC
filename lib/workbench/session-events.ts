/**
 * Follow one conversation's event log over the Runtime contract
 * (`GET /api/v1/sessions/:id/events?afterSeq=<seq>`): what was logged after
 * `after`, then what is logged from then on.
 *
 * A dropped connection is opened again by the source itself, from the last
 * event it had. A refusal closes the source for good, though it may well pass
 * (too many streams, a Runtime that restarts), so this opens a new one after a
 * backoff, from the last event as well. What ends it is a conversation that is
 * not, or no longer, this owner's, and a sign-in that ended.
 */
import type { RunEventSource } from '@/lib/generation-run-client/follower';
import { isSignedOut } from '@/lib/i18n/error-text';
import { FetchEventSource, type FetchEventSourceOptions } from '@/lib/utils/fetch-event-source';
import {
  operationUrl,
  type CaughtUpFrame,
  type SessionEvent,
} from '@/runtime/contract/generated/sdk';
import type { WorkbenchEvent } from './session-store';

const CLOSED = 2;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

/** Refusals that no later try will change. */
const FINAL_REFUSALS: ReadonlySet<string> = new Set([
  'NOT_FOUND',
  'OWNER_RETIRED',
  'NOT_IMPLEMENTED',
]);

export interface SessionEventHandlers {
  /** Whether to go on listening in a hidden page (see `FetchEventSourceOptions`). */
  readonly keepWhenHidden?: () => boolean;
  /**
   * An event, in order and never twice. Whether it is `live` is the server's
   * word: after a reconnection, what was missed comes as `backlog` again.
   */
  readonly onEvent: (event: WorkbenchEvent, phase: SessionEvent['phase']) => void;
  /** All there was has been sent: on attach, and after each reconnection. */
  readonly onCaughtUp: () => void;
  /** A connection is open; nothing need have come yet. */
  readonly onOpen?: () => void;
  /** The connection dropped. It is being opened again. */
  readonly onDropped: () => void;
  /** The server refused the stream, with this code. It is tried again unless `final`. */
  readonly onRefused: (code: string | null, final: boolean) => void;
}

export interface SessionEventsDeps {
  readonly open?: (url: string, options: FetchEventSourceOptions) => RunEventSource;
  /** A [0, 1) source for the backoff's jitter (tests fix it). */
  readonly random?: () => number;
}

/** The event log of a conversation after `afterSeq`, for an `EventSource`. */
export const sessionEventsUrl = (id: string, afterSeq: number): string =>
  operationUrl('/api', 'streamSessionEvents', { id, afterSeq });

/**
 * Follow the conversation until the answered function is called. `types` are
 * the events to hear of: a source tells only the listeners of a frame's name.
 */
export function followSessionEvents(
  id: string,
  after: number,
  types: readonly string[],
  handlers: SessionEventHandlers,
  {
    open = (url, options) => new FetchEventSource(url, options),
    random = Math.random,
  }: SessionEventsDeps = {},
): () => void {
  let seen = after;
  let failures = 0;
  let closed = false;
  let source: RunEventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const connect = () => {
    const current = open(sessionEventsUrl(id, seen), {
      keepWhenHidden: handlers.keepWhenHidden,
    });
    source = current;
    /** The frame, or undefined for one that is malformed or of a source left behind. */
    const read = <Frame>({ data }: MessageEvent<string>): Frame | undefined => {
      if (closed || source !== current) return undefined;
      try {
        return JSON.parse(data) as Frame;
      } catch {
        return undefined;
      }
    };
    for (const type of new Set(types)) {
      current.addEventListener(type, (message) => {
        const frame = read<SessionEvent>(message);
        if (!frame || typeof frame.seq !== 'number' || frame.seq <= seen) return;
        seen = frame.seq;
        const { seq, ts, attempt, data, phase } = frame;
        handlers.onEvent({ id: seq, ts, attempt, type: frame.type, data }, phase);
      });
    }
    current.addEventListener('caught_up', (message) => {
      const frame = read<CaughtUpFrame>(message);
      if (!frame) return;
      failures = 0;
      // The last ones may be of a type nobody asked for.
      seen = Math.max(seen, frame.seq);
      handlers.onCaughtUp();
    });
    current.addEventListener('open', () => {
      if (!closed && source === current) handlers.onOpen?.();
    });
    current.addEventListener('error', () => {
      if (closed || source !== current) return;
      if (current.readyState !== CLOSED) {
        handlers.onDropped();
        return;
      }
      source = null;
      const code = current.refusalCode ?? null;
      if (FINAL_REFUSALS.has(code ?? '') || isSignedOut(code)) {
        closed = true;
        handlers.onRefused(code, true);
        return;
      }
      failures += 1;
      const delay = Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS);
      // Jitter, so tabs refused together do not come back together.
      timer = setTimeout(connect, delay * (0.75 + random() * 0.25));
      handlers.onRefused(code, false);
    });
  };
  connect();

  return () => {
    closed = true;
    clearTimeout(timer);
    source?.close();
    source = null;
  };
}
