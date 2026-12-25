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

  describe('in a page that was in the background', () => {
    const show = (state: DocumentVisibilityState) => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
      document.dispatchEvent(new Event('visibilitychange'));
    };
    /** A stream that stays open after what it says, until it is aborted. */
    const lasting = (body: string, { signal }: RequestInit) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body));
            signal!.addEventListener('abort', () => controller.error(signal!.reason));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const caughtUp = (seq: number) =>
      `id: ${seq}\nevent: caught_up\ndata: {"type":"caught_up","from":${seq},"seq":${seq}}\n\n`;
    afterEach(() => vi.restoreAllMocks());

    it('has the lists read again once, instead of telling each change it missed', async () => {
      const init: RequestInit[] = [];
      fetchMock.mockImplementation(async (_url: string, request: RequestInit) => {
        init.push(request);
        return lasting(
          init.length === 1
            ? caughtUp(7)
            : `id: 8\nevent: resource_changed\ndata: {"type":"resource_changed","seq":8,"resource":{"type":"course","id":"c"},"resourceSeq":3}\n\n${caughtUp(8)}`,
          request,
        );
      });
      const onCaughtUp = vi.fn();
      const onChange = vi.fn();
      const watch = watchOwnerNotifications({ onCaughtUp, onChange });
      await vi.advanceTimersByTimeAsync(0);
      show('hidden');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(init).toHaveLength(1);
      expect(init[0]!.signal!.aborted).toBe(true);

      show('visible');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(init).toHaveLength(2);
      expect(init[1]!.headers).toHaveProperty('last-event-id', '7');
      expect(onCaughtUp).toHaveBeenCalledTimes(2);
      expect(onChange).not.toHaveBeenCalled();
      watch.close();
    });

    it('starts over as someone else when the identity changed meanwhile', async () => {
      const init: RequestInit[] = [];
      fetchMock.mockImplementation(async (_url: string, request: RequestInit) => {
        init.push(request);
        return init.length === 2
          ? Response.json({ error: { code: 'OWNER_RETIRED', message: '' } }, { status: 403 })
          : lasting(caughtUp(init.length), request);
      });
      const onCaughtUp = vi.fn();
      const watch = watchOwnerNotifications({ onCaughtUp, onChange() {} });
      await vi.advanceTimersByTimeAsync(0);
      show('hidden');
      await vi.advanceTimersByTimeAsync(60_000);
      show('visible');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(init).toHaveLength(3);
      expect(init[2]!.headers).not.toHaveProperty('last-event-id');
      expect(onCaughtUp).toHaveBeenCalledTimes(2);
      watch.close();
    });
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
