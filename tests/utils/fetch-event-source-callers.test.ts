// @vitest-environment jsdom
/**
 * The product's stream callers on the real `FetchEventSource`: every other suite
 * for these callers drives a fake, which proves nothing about how the two fit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RunFollower } from '@/lib/generation-run-client/follower';
import { OwnerRunsWatcher } from '@/lib/generation-run-client/owner-runs';
import type { RunSnapshot } from '@/lib/generation-run-client/types';
import { watchOwnerNotifications } from '@/lib/owner-notifications-client';
import { FetchEventSource } from '@/lib/utils/fetch-event-source';

const sse = (body: string) =>
  new Response(body, { headers: { 'content-type': 'text/event-stream' } });
const refusedRedirect = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce({ type: 'opaqueredirect', body: null });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn(async () => new Response('x', { status: 429 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const movingRun = { id: 'r', seq: 1, state: 'generating', media: {}, outline: null, stageId: null };
const follower = () =>
  new RunFollower('r', {
    fetchSnapshot: async () => movingRun as unknown as RunSnapshot,
    openEvents: (url) => new FetchEventSource(url),
    onChange() {},
    random: () => 0.5,
    retryBaseMs: 1_000,
  });

describe('watchOwnerNotifications', () => {
  it('comes back as someone else after the identity it was opened for is retired', async () => {
    const init: RequestInit[] = [];
    fetchMock.mockImplementation(async (_url: string, request: RequestInit) => {
      init.push(request);
      if (init.length === 1) {
        return sse('id: 7\nevent: caught_up\ndata: {"type":"caught_up","from":7,"seq":7}\n\n');
      }
      return init.length === 2
        ? Response.json({ error: { code: 'OWNER_RETIRED', message: '' } }, { status: 403 })
        : sse('id: 2\nevent: caught_up\ndata: {"type":"caught_up","from":2,"seq":2}\n\n');
    });
    const onCaughtUp = vi.fn();
    const watch = watchOwnerNotifications({ onCaughtUp, onChange() {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCaughtUp).toHaveBeenCalledTimes(1);

    // The stream ended, its reconnection was refused, and a new one was opened.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(init.length).toBeGreaterThanOrEqual(3);
    expect(init[2]!.headers).not.toHaveProperty('last-event-id');
    expect(onCaughtUp).toHaveBeenCalledTimes(2);
    watch.close();
  });
});

describe('RunFollower', () => {
  it('backs off and retries when the stream is refused', async () => {
    const run = follower();
    await run.start();
    await vi.advanceTimersByTimeAsync(0);
    const refused = fetchMock.mock.calls.length;
    expect(refused).toBe(1);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(refused);
    run.close();
  });

  it('treats a redirect the browser refused as refused, not as a dropped connection', async () => {
    refusedRedirect(fetchMock);
    const warnings: string[] = [];
    const run = new RunFollower('r', {
      fetchSnapshot: async () => movingRun as unknown as RunSnapshot,
      openEvents: (url) => new FetchEventSource(url),
      onChange() {},
      onWarn: (message) => warnings.push(message),
      random: () => 0.5,
      retryBaseMs: 1_000,
    });
    await run.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(warnings).toEqual(['The run event stream closed']);
    run.close();
  });
});

describe('OwnerRunsWatcher', () => {
  it('reads the list again when the stream is refused', async () => {
    const running = { id: 'r', state: 'generating' } as unknown as RunSnapshot;
    const listActive = vi.fn(async () => ({ runs: [running] }));
    const warnings: string[] = [];
    const watcher = new OwnerRunsWatcher({
      listActive: listActive as never,
      fetchRun: async () => null,
      openStream: () => new FetchEventSource('/api/v1/notifications'),
      onChange() {},
      onCourseChanged() {},
      onWarn: (message) => warnings.push(message),
      random: () => 0.5,
      retryBaseMs: 1_000,
    });
    await watcher.poll();
    await vi.advanceTimersByTimeAsync(0);
    expect(warnings).toEqual(['The run list stream closed']);
    const reads = listActive.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_250);
    expect(listActive.mock.calls.length).toBeGreaterThan(reads);
    watcher.close();
  });
});
