import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunEventSource } from '@/lib/generation-run-client/follower';
import { OwnerRunsWatcher } from '@/lib/generation-run-client/owner-runs';
import { startDefinitelyRefused } from '@/lib/generation-run-client/start';
import { RunApiError } from '@/lib/generation-run-client/api';
import type { RunSnapshot } from '@/lib/generation-run-client/types';

import { snapshot } from './fixtures';

class FakeStream implements RunEventSource {
  listeners = new Map<string, Array<(message: MessageEvent<string>) => void>>();
  closed = false;
  readyState = 1;
  addEventListener(type: string, listener: (message: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data: unknown) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: JSON.stringify(data) } as MessageEvent<string>);
    }
  }
  changed(id: string, resourceSeq: number) {
    this.emit('resource_changed', {
      type: 'resource_changed',
      seq: 1,
      resource: { type: 'generation', id },
      resourceSeq,
    });
  }
  /** The connection dropped; the browser opens it again by itself. */
  drop() {
    this.readyState = 0;
    for (const listener of this.listeners.get('error') ?? []) {
      listener({ data: '' } as MessageEvent<string>);
    }
  }
  refuse() {
    this.readyState = 2;
    for (const listener of this.listeners.get('error') ?? []) {
      listener({ data: '' } as MessageEvent<string>);
    }
  }
}

function setup(lists: RunSnapshot[][]) {
  const streams: FakeStream[] = [];
  const changed: string[] = [];
  const listActive = vi.fn(async () => ({
    runs: lists.length > 1 ? lists.shift()! : lists[0]!,
    limits: { maxActive: 2, maxWaiting: 10 },
  }));
  /** The snapshots the server holds, by run id. */
  const stored = new Map<string, RunSnapshot>();
  const fetchRun = vi.fn(async (id: string) => stored.get(id) ?? null);
  const watcher = new OwnerRunsWatcher({
    listActive,
    fetchRun,
    openStream: () => {
      const stream = new FakeStream();
      streams.push(stream);
      return stream;
    },
    onChange: () => {},
    onCourseChanged: (run) => changed.push(run.id),
    idlePollMs: 30_000,
    retryBaseMs: 100,
    random: () => 0.5,
  });
  const live = () => streams.filter((stream) => !stream.closed);
  /** A run changes on the server, and the open stream says so. */
  const change = async (run: RunSnapshot) => {
    stored.set(run.id, run);
    live()[0]!.changed(run.id, run.seq);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { watcher, streams, changed, listActive, fetchRun, live, change };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the owner run list', () => {
  it('holds the stream only while a run is in progress', async () => {
    const waiting = snapshot({ id: 'run-w', state: 'awaiting_outline_confirmation' });
    const { watcher, listActive, live, change } = setup([
      [waiting],
      [waiting, snapshot({ id: 'run-g', state: 'generating' })],
    ]);
    await watcher.poll();
    expect(watcher.current.runs).toHaveLength(1);
    // Only a waiting run: no stream, the list is read again later.
    expect(live()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listActive).toHaveBeenCalledTimes(2);
    expect(live()).toHaveLength(1);
    // The generating run finishes: its course is in the library, and the stream goes.
    live()[0]!.emit('caught_up', { type: 'caught_up', from: 0, seq: 3 });
    await vi.advanceTimersByTimeAsync(0);
    await change(snapshot({ id: 'run-g', state: 'completed', seq: 9, stageId: 'stage-g' }));
    expect(watcher.current.runs.map((run) => run.id)).toEqual(['run-w']);
    expect(live()).toHaveLength(0);
    watcher.close();
  });

  it('reads the list within 30 seconds although the stream says nothing', async () => {
    const running = snapshot({ id: 'run-g', state: 'generating', seq: 3 });
    const { watcher, streams, listActive, live } = setup([
      [running],
      [running],
      [{ ...running, seq: 8 }],
    ]);
    await watcher.poll();
    streams[0]!.emit('caught_up', { type: 'caught_up', from: 0, seq: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(watcher.current.runs[0]!.seq).toBe(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(watcher.current.runs[0]!.seq).toBe(8);
    // Again when that read failed, on the same stream.
    listActive.mockRejectedValueOnce(new Error('unavailable'));
    await vi.advanceTimersByTimeAsync(30_000);
    const reads = listActive.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listActive.mock.calls.length).toBe(reads + 1);
    expect(streams).toHaveLength(1);
    expect(live()).toHaveLength(1);
    watcher.close();
  });

  it('never waits more than 30 seconds between two tries of a refused stream', async () => {
    const running = snapshot({ id: 'run-g', state: 'generating' });
    const { watcher, streams } = setup([[running]]);
    await watcher.poll();
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      expect(streams).toHaveLength(attempt);
      streams.at(-1)!.refuse();
      await vi.advanceTimersByTimeAsync(30_000);
    }
    watcher.close();
  });

  it('backs off over consecutive refusals; a list read does not reset it, a stream frame does', async () => {
    const generating = snapshot({ id: 'run-g', state: 'generating' });
    const { watcher, listActive, live } = setup([[generating]]);
    await watcher.poll();
    live()[0]!.refuse();
    await vi.advanceTimersByTimeAsync(100);
    live()[0]!.refuse();
    // The second wait is twice the first, though the list read in between succeeded.
    await vi.advanceTimersByTimeAsync(100);
    expect(live()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(live()).toHaveLength(1);
    live()[0]!.refuse();
    await vi.advanceTimersByTimeAsync(300);
    expect(live()).toHaveLength(0);
    // Shown again while it waits: the backoff stands.
    await watcher.poll('visible');
    expect(live()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(live()).toHaveLength(1);
    // The stream attached: the next refusal waits the base delay again.
    live()[0]!.emit('caught_up', { type: 'caught_up', from: 0, seq: 1 });
    live()[0]!.refuse();
    await vi.advanceTimersByTimeAsync(100);
    expect(live()).toHaveLength(1);
    expect(listActive.mock.calls.length).toBeGreaterThan(3);
    watcher.close();
  });

  it('reads the list again, with a backoff, when the stream is refused', async () => {
    const generating = snapshot({ id: 'run-g', state: 'generating' });
    const { watcher, listActive, live, streams } = setup([[generating]]);
    await watcher.poll();
    expect(live()).toHaveLength(1);
    streams[0]!.refuse();
    expect(live()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(listActive).toHaveBeenCalledTimes(2);
    expect(live()).toHaveLength(1);
    watcher.close();
  });

  it('says when a run gains its course or leaves the list', async () => {
    const { watcher, changed, live, change } = setup([
      [snapshot({ id: 'run-g', state: 'generating' })],
    ]);
    await watcher.poll();
    live()[0]!.emit('caught_up', { type: 'caught_up', from: 0, seq: 1 });
    await vi.advanceTimersByTimeAsync(0);
    await change(snapshot({ id: 'run-g', state: 'generating', seq: 5, stageId: 'stage-g' }));
    expect(changed).toEqual(['run-g']);
    watcher.close();
  });

  it('reads the list whole when the notifications catch up, and nothing for the backlog', async () => {
    const own = snapshot({ id: 'run-a', state: 'generating', seq: 4 });
    // The browser signed in between: the list is another owner's now.
    const claimed = snapshot({ id: 'run-b', state: 'generating', seq: 2 });
    const { watcher, listActive, fetchRun, live } = setup([[own], [own], [claimed]]);
    await watcher.poll();
    const stream = live()[0]!;
    for (let index = 0; index < 50; index += 1) stream.changed(`old-${index}`, 9);
    stream.emit('caught_up', { type: 'caught_up', from: 0, seq: 50 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchRun).not.toHaveBeenCalled();
    expect(listActive).toHaveBeenCalledTimes(2);

    stream.drop();
    stream.changed('run-b', 2);
    stream.emit('caught_up', { type: 'caught_up', from: 0, seq: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(watcher.current.runs.map((run) => run.id)).toEqual(['run-b']);
    expect(fetchRun).not.toHaveBeenCalled();
    // One connection all along.
    expect(live()).toEqual([stream]);
    watcher.close();
  });

  it('ignores every other resource, known to it or not', async () => {
    const own = snapshot({ id: 'run-a', state: 'generating', seq: 4 });
    const { watcher, listActive, fetchRun, live } = setup([[own]]);
    await watcher.poll();
    const stream = live()[0]!;
    stream.emit('caught_up', { type: 'caught_up', from: 0, seq: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const before = watcher.current.runs;
    for (const type of ['course', 'folder', 'profile']) {
      // The id of a run it knows: only the type tells them apart.
      stream.emit('resource_changed', {
        type: 'resource_changed',
        seq: 2,
        resource: { type, id: 'run-a' },
        resourceSeq: 99,
      });
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchRun).not.toHaveBeenCalled();
    expect(listActive).toHaveBeenCalledTimes(2);
    expect(watcher.current.runs).toBe(before);
    expect(live()).toEqual([stream]);
    watcher.close();
  });

  it('reads a run that changes in a burst now and then, and ends at its latest state', async () => {
    const at = (seq: number) => snapshot({ id: 'run-g', state: 'outlining', seq });
    const { watcher, fetchRun, live, change } = setup([[at(1)]]);
    await watcher.poll();
    live()[0]!.emit('caught_up', { type: 'caught_up', from: 0, seq: 1 });
    await vi.advanceTimersByTimeAsync(0);
    for (let seq = 2; seq <= 40; seq += 1) {
      await change(at(seq));
      await vi.advanceTimersByTimeAsync(25);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(watcher.current.runs[0]!.seq).toBe(40);
    expect(fetchRun.mock.calls.length).toBeLessThanOrEqual(4);
    // What the page already shows is not read again.
    live()[0]!.changed('run-g', 40);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchRun.mock.calls.length).toBeLessThanOrEqual(4);
    watcher.close();
  });

  it('drops a run that is gone, and starts over when a changed run cannot be read', async () => {
    const one = snapshot({ id: 'run-1', state: 'generating' });
    const two = snapshot({ id: 'run-2', state: 'generating' });
    const { watcher, listActive, fetchRun, live } = setup([[one, two], [one, two], [two]]);
    await watcher.poll();
    live()[0]!.emit('caught_up', { type: 'caught_up', from: 0, seq: 1 });
    await vi.advanceTimersByTimeAsync(0);
    live()[0]!.changed('run-1', 9);
    await vi.advanceTimersByTimeAsync(0);
    expect(watcher.current.runs.map((run) => run.id)).toEqual(['run-2']);

    fetchRun.mockRejectedValueOnce(new Error('503'));
    live()[0]!.changed('run-2', 9);
    // After the gap between two reads, and the backoff.
    await vi.advanceTimersByTimeAsync(600);
    expect(listActive).toHaveBeenCalledTimes(3);
    expect(live()).toHaveLength(1);
    watcher.close();
    expect(live()).toHaveLength(0);
  });

  it('gives a read up that never answers', async () => {
    const generating = snapshot({ id: 'run-g', state: 'generating' });
    const { watcher, listActive } = setup([[generating]]);
    listActive.mockImplementationOnce(
      ((signal: AbortSignal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('timeout'))),
        )) as never,
    );
    const poll = watcher.poll();
    await vi.advanceTimersByTimeAsync(15_000);
    await poll;
    await vi.advanceTimersByTimeAsync(100);
    expect(watcher.current.runs).toHaveLength(1);
    watcher.close();
  });

  it('takes the materials of a start back only when the server refused it', () => {
    const refused = (status: number) => new RunApiError(status, undefined, undefined, 'x');
    expect(startDefinitelyRefused(refused(429))).toBe(true);
    expect(startDefinitelyRefused(refused(400))).toBe(true);
    // A lost answer may hide a run that was created: its materials are kept.
    expect(startDefinitelyRefused(refused(502))).toBe(false);
    expect(startDefinitelyRefused(new TypeError('Failed to fetch'))).toBe(false);
    expect(startDefinitelyRefused(new DOMException('aborted', 'AbortError'))).toBe(false);
  });
});
