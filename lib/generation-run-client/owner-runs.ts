/**
 * The owner's active generation runs, for course lists: the list first, then,
 * while any run is in progress (preparing, outlining or generating), the
 * owner's notifications (`GET /api/v1/notifications`), which name each run
 * that changed, including the change that completes or ends it. The run is
 * then read. Runs that only wait for their owner (outline confirmation, a
 * paused step) change only through a command, so with none in progress the
 * list is read again now and then instead; an idle list needs no stream. With
 * one it is read now and then too, for a stream that went silent. A stream that is refused or dropped for good is replaced by reading the list
 * again, with a backoff.
 *
 * Each time the notifications catch up (on attach, and after every
 * reconnection) the list is read whole and what came before is ignored. So the
 * page never depends on a cursor of its own: the owner behind the cookie may
 * have changed since (an anonymous browser that signed in), and a cursor
 * belongs to one owner.
 *
 * Framework-free so it can be driven directly; `useOwnerRuns` is its React face.
 */
import type { RunLimits } from './api';
import type { NotificationFrame } from '@/runtime/contract/generated/sdk';
import { isFinishedRunState, type RunSnapshot } from './types';
import type { RunEventSource } from './follower';

export interface OwnerRunsDeps {
  listActive: (signal: AbortSignal) => Promise<{ runs: RunSnapshot[]; limits?: RunLimits }>;
  /** Null when the owner has no such run. */
  fetchRun: (runId: string, signal: AbortSignal) => Promise<RunSnapshot | null>;
  /** Null without `EventSource`: the list is read again instead. */
  openStream: (() => RunEventSource) | null;
  onChange: (runs: RunSnapshot[]) => void;
  /** A run gained its course or left the list (finished): the library should be read again. */
  onCourseChanged?: (run: RunSnapshot) => void;
  onWarn?: (message: string, error: unknown) => void;
  /** How often the list is read whatever the stream says (default 30 s). */
  idlePollMs?: number;
  /** How long one read may take before it counts as failed (default 15 s). */
  readTimeoutMs?: number;
  /** The least time between two reads for changes (default 500 ms): an outline arrives item by item. */
  changeGapMs?: number;
  retryBaseMs?: number;
  /** A [0, 1) source for the backoff's jitter (tests fix it). */
  random?: () => number;
}

const EVENT_SOURCE_CLOSED = 2;
/** With the jitter at most 30 s. */
const MAX_RETRY_MS = 24_000;

/** Keep each run's newest snapshot; finished runs leave the list. */
export function mergeOwnerRun(runs: readonly RunSnapshot[], run: RunSnapshot): RunSnapshot[] {
  const index = runs.findIndex((candidate) => candidate.id === run.id);
  if (index >= 0 && runs[index]!.seq > run.seq) return runs as RunSnapshot[];
  const rest = runs.filter((candidate) => candidate.id !== run.id);
  if (isFinishedRunState(run.state)) return rest;
  const next = [...rest];
  next.splice(index >= 0 ? index : 0, 0, run);
  return next;
}

/** A run that changes without a command from its owner. */
export function runInProgress(run: Pick<RunSnapshot, 'state'>): boolean {
  return run.state === 'preparing' || run.state === 'outlining' || run.state === 'generating';
}

export class OwnerRunsWatcher {
  private runs: RunSnapshot[] = [];
  private limits: RunLimits | undefined;
  private source: RunEventSource | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private failures = 0;
  /** Reads happen one at a time, so an older answer never replaces a newer one. */
  private reading: Promise<unknown> = Promise.resolve();
  /** Runs named by a notification and not read since. */
  private readonly changed = new Set<string>();
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly outstanding = new Set<AbortController>();

  constructor(private readonly deps: OwnerRunsDeps) {}

  get current(): { runs: RunSnapshot[]; limits: RunLimits | undefined } {
    return { runs: this.runs, limits: this.limits };
  }

  private replace(next: RunSnapshot[]): void {
    const previous = this.runs;
    this.runs = next;
    if (this.closed) return;
    this.deps.onChange(next);
    for (const run of previous) {
      // A run that left the list finished: its course is in the library now.
      if (!next.some((candidate) => candidate.id === run.id)) this.deps.onCourseChanged?.(run);
    }
    for (const run of next) {
      const before = previous.find((candidate) => candidate.id === run.id);
      if (run.stageId && before?.stageId !== run.stageId) this.deps.onCourseChanged?.(run);
    }
    this.settle();
  }

  /** Forget a run this page discarded. */
  forget(runId: string): void {
    this.runs = this.runs.filter((run) => run.id !== runId);
    if (!this.closed) this.deps.onChange(this.runs);
  }

  private schedule(delayMs: number): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, delayMs);
  }

  private settle(): void {
    if (this.closed) return;
    if (this.runs.some(runInProgress) && this.deps.openStream) {
      if (!this.source) this.open();
    } else {
      this.closeSource();
    }
    if (!this.timer) this.schedule(this.deps.idlePollMs ?? 30_000);
  }

  private closeSource(): void {
    this.source?.close();
    this.source = null;
    this.changed.clear();
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
  }

  /** Read, after the reads before it, and apply the answer unless the watcher closed. */
  private read<T>(
    request: (signal: AbortSignal) => Promise<T>,
    apply: (answer: T) => void,
  ): Promise<void> {
    const next = this.reading.then(async () => {
      if (this.closed) return;
      const controller = new AbortController();
      this.outstanding.add(controller);
      const timer = setTimeout(() => controller.abort(), this.deps.readTimeoutMs ?? 15_000);
      try {
        const answer = await request(controller.signal);
        if (!this.closed) apply(answer);
      } finally {
        clearTimeout(timer);
        this.outstanding.delete(controller);
      }
    });
    this.reading = next.catch(() => {});
    return next;
  }

  private readList(): Promise<void> {
    return this.read(this.deps.listActive, (listed) => {
      this.limits = listed.limits ?? this.limits;
      this.replace(listed.runs);
    });
  }

  private onChanged(runId: string): void {
    this.changed.add(runId);
    if (!this.changeTimer) void this.readChanged();
  }

  /** Read the changed runs, then leave the ones that change meanwhile for the next round. */
  private async readChanged(): Promise<void> {
    const source = this.source;
    const ids = [...this.changed];
    this.changed.clear();
    const round = setTimeout(() => {
      if (this.changeTimer !== round) return;
      this.changeTimer = null;
      if (this.changed.size > 0) void this.readChanged();
    }, this.deps.changeGapMs ?? 500);
    this.changeTimer = round;
    try {
      for (const id of ids) {
        await this.read(
          (signal) => this.deps.fetchRun(id, signal),
          (run) =>
            this.replace(
              run ? mergeOwnerRun(this.runs, run) : this.runs.filter((other) => other.id !== id),
            ),
        );
      }
    } catch (error) {
      if (this.source === source) this.drop('Reading a changed generation failed', error);
    }
  }

  /** Give the stream up; after the backoff the list is read and another one opened. */
  private drop(message: string, error: unknown): void {
    if (this.closed) return;
    this.closeSource();
    this.failures += 1;
    this.deps.onWarn?.(message, error);
    this.schedule(this.retryDelay());
  }

  private open(): void {
    if (this.closed || this.source || !this.deps.openStream) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const source = this.deps.openStream();
    this.source = source;
    let caughtUp = false;
    source.addEventListener('caught_up', () => {
      caughtUp = true;
      this.failures = 0;
      this.readList().catch((error) => {
        if (this.source === source) this.drop('Listing the active generations failed', error);
      });
    });
    source.addEventListener('resource_changed', (message) => {
      if (!caughtUp) return;
      let frame: NotificationFrame;
      try {
        frame = JSON.parse(message.data) as NotificationFrame;
      } catch {
        return; // a malformed frame changes nothing
      }
      if (frame.type !== 'resource_changed' || frame.resource?.type !== 'generation') return;
      const { id } = frame.resource;
      const known = this.runs.find((run) => run.id === id);
      if (!known || known.seq < frame.resourceSeq) this.onChanged(id);
    });
    source.addEventListener('error', () => {
      if (this.source !== source) return;
      // Connecting again by itself: what it missed comes before the next `caught_up`.
      caughtUp = false;
      if (source.readyState === EVENT_SOURCE_CLOSED) this.drop('The run list stream closed', null);
    });
  }

  private retryDelay(): number {
    const base = this.deps.retryBaseMs ?? 1_000;
    const delay = Math.min(base * 2 ** Math.max(0, this.failures - 1), MAX_RETRY_MS);
    return Math.round(delay * (0.75 + (this.deps.random ?? Math.random)() * 0.5));
  }

  /**
   * Read the list now (on mount, when the page is shown again). The backoff
   * is reset only by a stream that attached (it sent a frame): a list read
   * succeeding says nothing about the stream cap that refused the stream.
   */
  async poll(reason: 'timer' | 'visible' = 'timer'): Promise<void> {
    if (this.closed) return;
    if (reason === 'visible' && this.failures > 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      await this.readList();
    } catch (error) {
      if (this.closed) return;
      this.deps.onWarn?.('Listing the active generations failed', error);
      // The stream is a source of its own: its state is not known to be bad.
      if (!this.source) this.failures += 1;
      this.schedule(this.source ? (this.deps.idlePollMs ?? 30_000) : this.retryDelay());
    }
  }

  close(): void {
    this.closed = true;
    for (const controller of this.outstanding) controller.abort();
    this.closeSource();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
