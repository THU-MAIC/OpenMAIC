/**
 * A run's events without a stream held for them. The page's notifications say
 * that the run moved; its event stream is then opened after the last event
 * read, and let go once it caught up. To the follower it is the stream it knows:
 * the same frames in the same order, `caught_up` once, and an error with the
 * stream closed when the server refuses it.
 *
 * A notification may be missed, so the events are also read on a clock: now and
 * then while the notifications work, and more often while they do not.
 */
import {
  watchOwnerNotifications,
  type OwnerNotificationsWatch,
} from '@/lib/owner-notifications-client';
import { GENERATION_RUN_EVENT_TYPES } from '@/lib/server/generation/run/types';
import { FetchEventSource } from '@/lib/utils/fetch-event-source';

import { runEventsUrl } from './api';
import type { RunEventSource } from './follower';

const OPEN = 1;
const CLOSED = 2;

/** The least time between the starts of two reads: a page and its media land in quick succession. */
const READ_GAP_MS = 500;
const NOTIFIED_READ_MS = 24_000;
const UNNOTIFIED_READ_MS = 5_000;
/** A read that does not catch up by then counts as refused. */
const READ_TIMEOUT_MS = 15_000;

export interface NotifiedRunEventsDeps {
  openStream: (url: string) => RunEventSource;
  watch: typeof watchOwnerNotifications;
}

type Listener = (message: MessageEvent<string>) => void;

class NotifiedRunEvents implements RunEventSource {
  readyState = OPEN;
  refusalCode: string | null = null;
  private readonly listeners = new Map<string, Listener[]>();
  private readonly watch: OwnerNotificationsWatch;
  private stream: RunEventSource | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastReadAt = Number.NEGATIVE_INFINITY;
  private caughtUp = false;
  /** The highest seq announced since the last read began. */
  private announced = 0;

  constructor(
    private readonly runId: string,
    private cursor: number,
    private readonly deps: NotifiedRunEventsDeps,
  ) {
    this.watch = deps.watch({
      onCaughtUp: () => this.changed(Number.POSITIVE_INFINITY),
      onChange: ({ type, id }, seq) => {
        if (type === 'generation' && id === runId) this.changed(seq);
      },
    });
    this.read();
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close(): void {
    this.readyState = CLOSED;
    this.watch.close();
    this.letGo();
  }

  private emit(type: string, message: MessageEvent<string>): void {
    for (const listener of this.listeners.get(type) ?? []) {
      if (this.readyState !== CLOSED || type === 'error') listener(message);
    }
  }

  private letGo(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const stream = this.stream;
    this.stream = null;
    stream?.close();
  }

  /** Read on, unless a read under way does or the events up to `seq` are read. */
  private changed(seq: number): void {
    this.announced = Math.max(this.announced, seq);
    if (!this.stream && this.announced > this.cursor) {
      this.readIn(this.lastReadAt + READ_GAP_MS - Date.now());
    }
  }

  private readIn(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.read(), Math.max(0, delayMs));
  }

  private read(): void {
    this.lastReadAt = Date.now();
    this.announced = 0;
    const stream = this.deps.openStream(runEventsUrl(this.runId, this.cursor));
    this.stream = stream;
    this.timer = setTimeout(() => this.fail(new MessageEvent('error')), READ_TIMEOUT_MS);
    const forward = (type: string, before?: Listener) =>
      stream.addEventListener(type, (message) => {
        if (this.stream !== stream) return;
        before?.(message);
        this.emit(type, message);
      });
    for (const type of GENERATION_RUN_EVENT_TYPES)
      forward(type, (message) => this.advance(message));
    forward('resync');
    stream.addEventListener('caught_up', (message) => {
      if (this.stream !== stream) return;
      this.letGo();
      this.readIn(this.watch.live() ? NOTIFIED_READ_MS : UNNOTIFIED_READ_MS);
      this.changed(0);
      if (this.caughtUp) return;
      this.caughtUp = true;
      this.emit('caught_up', message);
    });
    stream.addEventListener('error', (message) => {
      // Connecting again by itself, unless it was refused.
      if (this.stream !== stream || stream.readyState !== CLOSED) return;
      this.refusalCode = stream.refusalCode ?? null;
      this.fail(message);
    });
  }

  private advance(message: MessageEvent<string>): void {
    try {
      const { seq } = JSON.parse(message.data) as { seq?: unknown };
      if (typeof seq === 'number') this.cursor = Math.max(this.cursor, seq);
    } catch {
      // Not an event; the follower ignores it as well.
    }
  }

  private fail(message: MessageEvent<string>): void {
    this.close();
    this.emit('error', message);
  }
}

export function openNotifiedRunEvents(
  runId: string,
  after: number,
  deps: NotifiedRunEventsDeps = {
    // Read to its end and closed: nothing to let go of in a hidden page.
    openStream: (url) => new FetchEventSource(url, { keepWhenHidden: () => true }),
    watch: watchOwnerNotifications,
  },
): RunEventSource {
  return new NotifiedRunEvents(runId, after, deps);
}
