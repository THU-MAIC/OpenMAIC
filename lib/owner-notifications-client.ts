/**
 * The page's one connection to `GET /api/v1/notifications`, which names each of
 * the owner's resources that changes. The course lists, the open course and the
 * run that produces it all listen here: every stream holds one of the browser's
 * few connections, and one of the streams the server grants an owner.
 *
 * The connection opens with the first listener and closes with the last. It
 * starts at the present (`tail`), so a listener reads what it shows each time
 * the stream catches up, on attach and after every reconnection, and from then
 * on when it is told of a change. A stream that is refused (a 429 at the
 * owner's stream limit) or closed for good closes for every listener, and each
 * tries again after its own backoff.
 *
 * `OWNER_RETIRED` refuses an identity whose work was claimed into an account.
 * The answer drops the cookie, so the next try is made as someone else. If it
 * is refused so again and again, the browser keeps the old identity, and no
 * try will do better: the page stops until it is loaded again.
 *
 * Nothing tells a silent stream from a dead one: listeners also read now and
 * then on a clock of their own.
 */
import { ownerNotificationsUrl } from '@/lib/generation-run-client/api';
import type { RunEventSource } from '@/lib/generation-run-client/follower';
import { FetchEventSource } from '@/lib/utils/fetch-event-source';
import type { NotificationFrame, ResourceRef } from '@/runtime/contract/generated/sdk';

/** Refusals of a retired identity in a row after which the stream is left closed. */
const MAX_RETIRED_REFUSALS = 3;

const CONNECTING = 0;
const CLOSED = 2;

type Listener = (message: MessageEvent<string>) => void;

/** One listener's view of the shared stream. */
class SharedStream implements RunEventSource {
  private readonly listeners = new Map<string, Listener[]>();
  readyState = CONNECTING;

  constructor(private readonly leave: (stream: SharedStream) => void) {}

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emit(type: string, message: MessageEvent<string>): void {
    for (const listener of this.listeners.get(type) ?? []) listener(message);
  }

  close(): void {
    this.readyState = CLOSED;
    this.listeners.clear();
    this.leave(this);
  }
}

export class OwnerNotificationsHub {
  private source: RunEventSource | null = null;
  private readonly streams = new Set<SharedStream>();
  /** The frame the stream caught up with, while it is up to date. */
  private caughtUp: MessageEvent<string> | null = null;
  private retiredRefusals = 0;

  constructor(private readonly connect: () => RunEventSource) {}

  open(): RunEventSource {
    const stream = new SharedStream((left) => this.onLeft(left));
    this.streams.add(stream);
    if (!this.source) {
      this.start();
    } else if (this.caughtUp) {
      // Joining a stream that caught up before: told so once its listeners are on.
      queueMicrotask(() => {
        if (this.caughtUp) stream.emit('caught_up', this.caughtUp);
      });
    }
    return stream;
  }

  private start(): void {
    // Its listeners go on with their own clocks.
    if (this.retiredRefusals >= MAX_RETIRED_REFUSALS) return;
    const source = this.connect();
    this.source = source;
    source.addEventListener('caught_up', (message) => {
      if (this.source !== source) return;
      this.caughtUp = message;
      this.retiredRefusals = 0;
      this.emit('caught_up', message);
    });
    source.addEventListener('resource_changed', (message) => {
      if (this.source === source) this.emit('resource_changed', message);
    });
    source.addEventListener('error', (message) => {
      if (this.source !== source) return;
      this.caughtUp = null;
      const closed = source.readyState === CLOSED;
      if (closed) {
        this.source = null;
        if (source.refusalCode === 'OWNER_RETIRED') this.retiredRefusals += 1;
      }
      const streams = [...this.streams];
      if (closed) this.streams.clear();
      for (const stream of streams) stream.readyState = closed ? CLOSED : CONNECTING;
      for (const stream of streams) stream.emit('error', message);
    });
  }

  /** The stream tells only the owner it was opened for: follow the one signed in now. */
  ownerChanged(): void {
    const previous = this.source;
    this.source = null;
    this.caughtUp = null;
    this.retiredRefusals = 0;
    previous?.close();
    for (const stream of this.streams) stream.readyState = CONNECTING;
    this.emit('error', new MessageEvent('error'));
    if (this.streams.size > 0 && !this.source) this.start();
  }

  private emit(type: string, message: MessageEvent<string>): void {
    for (const stream of [...this.streams]) stream.emit(type, message);
  }

  private onLeft(stream: SharedStream): void {
    this.streams.delete(stream);
    // Another course opening right after this one closed keeps the connection.
    queueMicrotask(() => {
      if (this.streams.size > 0) return;
      this.source?.close();
      this.source = null;
      this.caughtUp = null;
    });
  }
}

const hub = new OwnerNotificationsHub(() => new FetchEventSource(ownerNotificationsUrl()));
if (typeof window !== 'undefined') {
  window.addEventListener?.('auth-change', () => hub.ownerChanged());
}

/** Join the page's notification stream. */
export const openOwnerNotifications = (): RunEventSource => hub.open();

/** The longest a listener waits before it tries a refused stream again. */
const MAX_RETRY_MS = 30_000;

export interface OwnerNotificationsWatch {
  /** Whether changes are being announced right now. */
  live(): boolean;
  close(): void;
}

/** Listen for as long as the watch is open, joining again whenever the stream closes. */
export function watchOwnerNotifications(
  handlers: {
    /** The stream caught up: what changed before is not announced, read it. */
    onCaughtUp: () => void;
    onChange: (resource: ResourceRef, resourceSeq: number) => void;
  },
  open: () => RunEventSource = openOwnerNotifications,
): OwnerNotificationsWatch {
  let source: RunEventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let live = false;
  let failures = 0;

  const join = () => {
    const joined = open();
    source = joined;
    joined.addEventListener('caught_up', () => {
      live = true;
      failures = 0;
      handlers.onCaughtUp();
    });
    joined.addEventListener('resource_changed', (message) => {
      if (!live) return;
      let frame: NotificationFrame;
      try {
        frame = JSON.parse(message.data) as NotificationFrame;
      } catch {
        return; // a malformed frame changes nothing
      }
      if (frame.type === 'resource_changed') handlers.onChange(frame.resource, frame.resourceSeq);
    });
    joined.addEventListener('error', () => {
      live = false;
      if (joined.readyState !== CLOSED || source !== joined) return;
      source = null;
      failures += 1;
      const delay = Math.min(1_000 * 2 ** (failures - 1), MAX_RETRY_MS);
      // Jitter, so tabs refused together do not come back together.
      timer = setTimeout(join, delay * (0.75 + Math.random() * 0.25));
    });
  };
  join();

  return {
    live: () => live,
    close: () => {
      if (timer) clearTimeout(timer);
      live = false;
      const joined = source;
      source = null;
      joined?.close();
    },
  };
}
