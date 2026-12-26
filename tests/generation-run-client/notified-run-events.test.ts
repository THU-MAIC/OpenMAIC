/** A run followed through the page's notifications, with no stream held for it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RunFollower,
  type RunEventSource,
  type RunFollowerState,
} from '@/lib/generation-run-client/follower';
import {
  openNotifiedRunEvents,
  type NotifiedRunEventsDeps,
} from '@/lib/generation-run-client/notified-run-events';
import type { RunSnapshot } from '@/lib/generation-run-client/types';

import { snapshot } from './fixtures';

const RUN = 'run-AAAAAAAAAAAAAAAA';

class FakeSource implements RunEventSource {
  readonly listeners = new Map<string, Array<(message: MessageEvent<string>) => void>>();
  closed = false;
  readyState = 1;
  refusalCode: string | null = null;
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (message: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: JSON.stringify(data) } as MessageEvent<string>);
    }
  }
  frame(seq: number, type: string, data: Record<string, unknown> = {}) {
    this.emit(type, { seq, type, data });
  }
  refuse(code: string | null = null) {
    this.refusalCode = code;
    this.readyState = 2;
    this.emit('error');
  }
}

function setup(first: RunSnapshot = snapshot({ id: RUN, state: 'generating', seq: 4 })) {
  const streams: FakeSource[] = [];
  const states: RunFollowerState[] = [];
  let handlers!: Parameters<NotifiedRunEventsDeps['watch']>[0];
  let live = true;
  const unwatch = vi.fn();
  const fetchSnapshot = vi.fn(async () => first);
  const follower = new RunFollower(RUN, {
    fetchSnapshot,
    openEvents: (_url, after) =>
      openNotifiedRunEvents(RUN, after, {
        openStream: (url) => {
          const source = new FakeSource(url);
          streams.push(source);
          return source;
        },
        watch: (given) => {
          handlers = given;
          return { live: () => live, close: unwatch };
        },
      }),
    onChange: (state) => states.push(state),
    retryBaseMs: 100,
    random: () => 0.5,
  });
  return {
    follower,
    streams,
    fetchSnapshot,
    unwatch,
    open: () => streams.filter((stream) => !stream.closed),
    afterSeqs: () =>
      streams.map(({ url }) => new URL(url, 'http://test').searchParams.get('afterSeq')),
    changed: (seq: number, id = RUN) => handlers.onChange({ type: 'generation', id }, seq),
    caughtUp: () => handlers.onCaughtUp(),
    setLive: (value: boolean) => (live = value),
    view: () => states.at(-1)!.view!,
    last: () => states.at(-1)!,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('a run followed through the notifications', () => {
  it('tells the follower that the sign-in has ended', async () => {
    const { follower, streams, last } = setup();
    await follower.start();
    streams[0]!.refuse('INVALID_CREDENTIAL');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(last().status).toBe('signed-out');
    expect(streams).toHaveLength(1);
    follower.close();
  });

  it('reads its events when it is named, from where it stopped, and holds nothing in between', async () => {
    const run = setup();
    await run.follower.start();
    expect(run.open()).toHaveLength(1);
    const from = Number(run.afterSeqs()[0]);
    run.streams[0]!.emit('caught_up', { type: 'caught_up', from, seq: 4 });
    expect(run.last().caughtUp).toBe(true);
    expect(run.open()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1_000);
    run.changed(6);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.open()).toHaveLength(1);
    run.streams[1]!.frame(5, 'step_started', { step: 'scene:1:content' });
    run.streams[1]!.frame(6, 'step_completed', { step: 'scene:1:content' });
    run.streams[1]!.emit('caught_up', { type: 'caught_up', from: 4, seq: 6 });
    expect(run.view().seq).toBe(6);
    expect(run.open()).toHaveLength(0);

    // Named for what was read already, or for another run: nothing to read.
    await vi.advanceTimersByTimeAsync(1_000);
    run.changed(6);
    run.changed(9, 'run-BBBBBBBBBBBBBBBB');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.streams).toHaveLength(2);

    run.changed(7);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.afterSeqs()[2]).toBe('6');
    run.follower.close();
    expect(run.open()).toHaveLength(0);
    expect(run.unwatch).toHaveBeenCalled();
  });

  it('reads on after a change named while it was reading, once for a burst', async () => {
    const run = setup();
    await run.follower.start();
    for (const seq of [5, 6, 7]) run.changed(seq);
    run.streams[0]!.emit('caught_up', { type: 'caught_up', from: 0, seq: 4 });
    expect(run.open()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(run.streams).toHaveLength(2);
    // It names nothing more: the run is read again only on the clock.
    run.streams[1]!.emit('caught_up', { type: 'caught_up', from: 4, seq: 4 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run.streams).toHaveLength(2);
    run.follower.close();
  });

  it('reads within 30 seconds what was never named, and sooner while notifications are down', async () => {
    const run = setup();
    await run.follower.start();
    run.streams[0]!.emit('caught_up');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(run.streams).toHaveLength(2);
    run.setLive(false);
    run.streams[1]!.emit('caught_up');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run.streams).toHaveLength(3);
    // Notifications are back: what they missed is read.
    run.streams[2]!.emit('caught_up');
    run.setLive(true);
    await vi.advanceTimersByTimeAsync(1_000);
    run.caughtUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.streams).toHaveLength(4);
    run.follower.close();
  });

  it('leaves a refused stream to the backoff of the follower, which reads the snapshot', async () => {
    const run = setup();
    await run.follower.start();
    for (let attempt = 1; attempt <= 9; attempt += 1) {
      expect(run.streams).toHaveLength(attempt);
      expect(run.fetchSnapshot).toHaveBeenCalledTimes(attempt);
      run.streams.at(-1)!.refuse();
      expect(run.open()).toHaveLength(0);
      for (let waited = 0; run.open().length === 0; waited += 1_000) {
        expect(waited).toBeLessThan(30_000);
        await vi.advanceTimersByTimeAsync(1_000);
      }
    }
    run.follower.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.streams).toHaveLength(10);
  });

  it('gives up a stream that never catches up', async () => {
    const run = setup();
    await run.follower.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(run.streams[0]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(run.open()).toHaveLength(1);
    run.follower.close();
  });

  it('lets go once the run waits for its owner or is over', async () => {
    const run = setup();
    await run.follower.start();
    run.streams[0]!.frame(5, 'state', { state: 'completed', step: null });
    run.streams[0]!.emit('caught_up');
    expect(run.view().state).toBe('completed');
    expect(run.unwatch).toHaveBeenCalled();
    expect(run.open()).toHaveLength(0);
    run.follower.close();
  });
});
