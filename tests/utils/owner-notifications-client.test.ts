/** The page's one notification stream, shared by everything that listens to it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunEventSource } from '@/lib/generation-run-client/follower';
import { OwnerNotificationsHub, watchOwnerNotifications } from '@/lib/owner-notifications-client';

class FakeStream implements RunEventSource {
  readonly listeners = new Map<string, Array<(message: MessageEvent<string>) => void>>();
  closed = false;
  readyState = 1;
  refusalCode: string | null = null;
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
  changed(id: string, resourceSeq: number) {
    const resource = { type: 'course', id };
    this.emit('resource_changed', { type: 'resource_changed', seq: 1, resource, resourceSeq });
  }
  /** Dropped: it opens again by itself. */
  drop() {
    this.readyState = 0;
    this.emit('error');
  }
  /** Refused, as at the owner's stream limit: it stays closed. */
  refuse(code: string | null = null) {
    this.readyState = 2;
    this.refusalCode = code;
    this.emit('error');
  }
}

function setup() {
  const streams: FakeStream[] = [];
  const hub = new OwnerNotificationsHub(() => {
    const stream = new FakeStream();
    streams.push(stream);
    return stream;
  });
  const watch = () => {
    const seen: string[] = [];
    const watching = watchOwnerNotifications(
      {
        onCaughtUp: () => seen.push('caught up'),
        onChange: ({ id }, seq) => seen.push(`${id}@${seq}`),
      },
      () => hub.open(),
    );
    return { seen, ...watching };
  };
  return { hub, streams, watch };
}

const turn = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the shared notification stream', () => {
  it('is one connection for all listeners, and closes with the last', async () => {
    const { streams, watch } = setup();
    const first = watch();
    const second = watch();
    expect(streams).toHaveLength(1);
    streams[0]!.emit('caught_up');
    streams[0]!.changed('stage-a', 7);
    expect(first.seen).toEqual(['caught up', 'stage-a@7']);
    expect(second.seen).toEqual(first.seen);

    first.close();
    await turn();
    streams[0]!.changed('stage-a', 8);
    expect(streams[0]!.closed).toBe(false);
    expect(first.seen).toHaveLength(2);
    expect(second.seen).toHaveLength(3);

    second.close();
    await turn();
    expect(streams[0]!.closed).toBe(true);
  });

  it('opens again for everyone who listens when another owner signs in', async () => {
    const { hub, streams, watch } = setup();
    const first = watch();
    const second = watch();
    streams[0]!.emit('caught_up');
    hub.ownerChanged();
    expect(streams).toHaveLength(2);
    expect(streams[0]!.closed).toBe(true);
    expect(first.live()).toBe(false);

    streams[0]!.changed('stage-a', 7);
    streams[1]!.emit('caught_up');
    streams[1]!.changed('stage-b', 1);
    expect(first.seen).toEqual(['caught up', 'caught up', 'stage-b@1']);
    expect(second.seen).toEqual(first.seen);

    first.close();
    second.close();
    await turn();
    hub.ownerChanged();
    expect(streams).toHaveLength(2);
  });

  it('stays open when one listener makes way for the next', async () => {
    const { streams, watch } = setup();
    watch().close();
    const next = watch();
    await turn();
    expect(streams).toHaveLength(1);
    expect(streams[0]!.closed).toBe(false);
    next.close();
  });

  it('tells a late listener that the stream is up to date, unless it is not', async () => {
    const { streams, watch } = setup();
    const first = watch();
    streams[0]!.emit('caught_up');
    const late = watch();
    expect(late.live()).toBe(false);
    await turn();
    expect(late.seen).toEqual(['caught up']);
    expect(first.seen).toEqual(['caught up']);

    streams[0]!.drop();
    const later = watch();
    await turn();
    expect(later.seen).toEqual([]);
    expect(late.live()).toBe(false);
    // Connected again: everyone reads what the gap may have held.
    streams[0]!.changed('stage-a', 9);
    streams[0]!.emit('caught_up');
    expect(later.seen).toEqual(['caught up']);
    expect(late.seen).toEqual(['caught up', 'caught up']);
    expect(streams).toHaveLength(1);
  });

  it('tries a refused stream again, never waiting more than 30 seconds', async () => {
    const { streams, watch } = setup();
    const watching = watch();
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      expect(streams).toHaveLength(attempt);
      streams.at(-1)!.refuse();
      expect(watching.live()).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    streams.at(-1)!.emit('caught_up');
    expect(watching.live()).toBe(true);
    expect(watching.seen).toEqual(['caught up']);
    watching.close();
    await turn();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(streams).toHaveLength(9);
  });

  it('leaves a retired identity for the next one, and stops when there is none', async () => {
    const { streams, watch } = setup();
    const watching = watch();
    // As the server answers it: the cookie is dropped, and the next try is someone else's.
    streams[0]!.refuse('OWNER_RETIRED');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streams).toHaveLength(2);
    streams[1]!.emit('caught_up');
    expect(watching.live()).toBe(true);

    // The browser keeps the retired identity, whatever it is answered.
    for (let refusals = 1; refusals <= 3; refusals += 1) {
      streams.at(-1)!.refuse('OWNER_RETIRED');
      await vi.advanceTimersByTimeAsync(30_000);
    }
    await vi.advanceTimersByTimeAsync(600_000);
    expect(streams).toHaveLength(4);
    watch();
    expect(streams).toHaveLength(4);
    expect(watching.live()).toBe(false);
  });

  it('opens one stream for all of them after a refusal', async () => {
    const { streams, watch } = setup();
    watch();
    watch();
    streams[0]!.refuse();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streams).toHaveLength(2);
  });
});
