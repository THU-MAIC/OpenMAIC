import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { followFrames } from '@/lib/server/generation/run/stream';

const bus = vi.hoisted(() => ({ wake: () => {} }));
vi.mock('@/lib/server/agent-runtime/event-notify-bus', () => ({
  subscribeAgentEventWakeup: (_route: unknown, wake: () => void) => {
    bus.wake = wake;
    return () => {};
  },
}));

describe('followFrames with a gap between reads', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** The times of the reads, in ms since the first one. */
  function follow(minGapMs?: number) {
    const began = performance.now();
    const reads: number[] = [];
    const abort = new AbortController();
    const frames = followFrames<never>(async () => void reads.push(performance.now() - began), {
      wakeup: { kind: 'owner-resources', ownerId: 'o' },
      pollIntervalMs: 5_000,
      minGapMs,
      signal: abort.signal,
    });
    return { reads, abort, ended: frames.next() };
  }

  it('reads at once after a quiet moment, and once for a burst, its end included', async () => {
    const { reads, abort, ended } = follow(250);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads).toEqual([0]);
    for (let n = 0; n < 60; n += 1) {
      bus.wake();
      await vi.advanceTimersByTimeAsync(10);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads).toEqual([0, 1_000, 1_250, 1_500, 1_750]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toEqual([0, 1_000, 1_250, 1_500, 1_750, 6_750]);

    // A client that leaves during the gap does not wait for it.
    bus.wake();
    await vi.advanceTimersByTimeAsync(0);
    bus.wake();
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    expect(await ended).toMatchObject({ done: true });
  });

  it('reads on every wake-up without one', async () => {
    const { reads, abort, ended } = follow();
    await vi.advanceTimersByTimeAsync(0);
    for (let n = 0; n < 3; n += 1) {
      bus.wake();
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(reads).toEqual([0, 0, 10, 20]);
    abort.abort();
    expect(await ended).toMatchObject({ done: true });
  });
});
