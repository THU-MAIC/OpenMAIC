// @vitest-environment jsdom
/**
 * `useWorkbenchStream` on the real `FetchEventSource`, with the request held the
 * way the browser's scheduler holds a low-priority one.
 */
import { act, createElement, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getClientTranslation } from '@/lib/i18n';
import { useWorkbenchStore } from '@/lib/workbench/session-store';
import { useWorkbenchStream } from '@/lib/workbench/use-workbench-session';

const onGone = vi.fn();

function Harness({ sessionId }: { sessionId: string }) {
  const attach = useWorkbenchStore((state) => state.attach);
  useLayoutEffect(() => {
    attach(sessionId, null);
  }, [attach, sessionId]);
  useWorkbenchStream(sessionId, onGone);
  return null;
}

const encoder = new TextEncoder();
const frame = (id: number, type: string, data: unknown) =>
  `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ id, seq: id, type, data, ts: 1, sessionId: 's' })}\n\n`;
const CAUGHT_UP = 'event: caught_up\ndata: {"type":"caught_up","from":0,"seq":0}\n\n';

let root: Root;
let release: () => void;
/** Answers the request that is held with a refusal instead. */
let refuse: (status: number, code: string) => void;
let stream: ReadableStreamDefaultController<Uint8Array>;

beforeEach(async () => {
  onGone.mockClear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (!String(url).includes('/events')) {
        return Promise.resolve(
          new Response('{}', { headers: { 'content-type': 'application/json' } }),
        );
      }
      return new Promise<Response>((resolve) => {
        refuse = (status, code) =>
          resolve(Response.json({ error: { code, message: code } }, { status }));
        release = () =>
          resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  stream = controller;
                },
              }),
              { headers: { 'content-type': 'text/event-stream' } },
            ),
          );
      });
    }),
  );
  await act(async () => root.render(createElement(Harness, { sessionId: 's' })));
});

afterEach(async () => {
  await act(async () => root.unmount());
  useWorkbenchStore.getState().detach();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const open = () =>
  act(async () => {
    release();
    await vi.advanceTimersByTimeAsync(0);
  });
const send = (text: string) =>
  act(async () => {
    stream.enqueue(encoder.encode(text));
    await vi.advanceTimersByTimeAsync(1);
  });
const store = () => useWorkbenchStore.getState();

describe('replay on a stream the browser holds back', () => {
  it('replays the opening and a matching follow-up once each with their command keys', async () => {
    await open();
    await send(
      frame(1, 'user_message', { text: 'More', delivery: 'queued', clientRequestId: 'first' }) +
        frame(2, 'session_start', { prompt: 'More' }) +
        frame(3, 'user_message', { text: 'More', delivery: 'steer', clientRequestId: 'second' }) +
        CAUGHT_UP,
    );
    expect(store().chat.filter((node) => node.kind === 'user')).toMatchObject([
      { text: 'More', clientRequestId: 'first' },
      { text: 'More', clientRequestId: 'second' },
    ]);
  });

  it.each([1_000, 20_001, 60_000, 119_000])(
    'an old course link stays history when the request waits %i ms',
    async (heldMs) => {
      await advance(heldMs);
      expect(store().replaying).toBe(true);
      await open();
      await send(frame(1, 'stage_link', { stageId: 'old-course' }) + CAUGHT_UP);
      expect(store().stageLinkStageIds).toEqual(['old-course']);
      expect(store().replayedStageLinkCount).toBe(1);
      expect(store().replaying).toBe(false);
      expect(store().attached).toBe(true);
    },
  );

  it('an old course link stays history when the reconnect waits in the queue', async () => {
    await open();
    await send(frame(1, 'session_start', {}));
    await act(async () => {
      stream.error(new Error('cut'));
      await vi.advanceTimersByTimeAsync(0);
    });
    // The retry fires after 3 s, and the browser then holds the new request.
    await advance(30_000);
    expect(store().replaying).toBe(true);
    await open();
    await send(frame(2, 'stage_link', { stageId: 'old-course' }) + CAUGHT_UP);
    expect(store().replayedStageLinkCount).toBe(1);
  });

  it('an old course link stays history while a slow replay is still arriving', async () => {
    await open();
    for (let id = 1; id <= 25; id++) {
      await send(frame(id, 'session_start', {}));
      await advance(999);
    }
    expect(store().replaying).toBe(true);
    await send(frame(30, 'stage_link', { stageId: 'old-course' }) + CAUGHT_UP);
    expect(store().replayedStageLinkCount).toBe(1);
  });

  it('gives up 20 s after the last replay frame', async () => {
    await open();
    await advance(15_000);
    await send(frame(1, 'session_start', {}));
    await advance(19_998);
    expect(store().replaying).toBe(true);
    await advance(2);
    expect(store().replaying).toBe(false);
  });

  it('the backstop still ends a replay that keeps dropping', async () => {
    await open();
    for (let elapsed = 0; elapsed < 120_000; elapsed += 10_000) {
      await act(async () => {
        stream.error(new Error('cut'));
        await vi.advanceTimersByTimeAsync(0);
      });
      await advance(4_000);
      await open();
      await advance(6_000);
    }
    expect(store().replaying).toBe(false);
  });

  it('still gives up on an open stream that never sends caught_up', async () => {
    await advance(30_000);
    await open();
    await advance(19_999);
    expect(store().replaying).toBe(true);
    await advance(1);
    expect(store().replaying).toBe(false);
  });

  it('ends the wait on a stream that never opens', async () => {
    await advance(119_999);
    expect(store().replaying).toBe(true);
    await advance(1);
    expect(store().replaying).toBe(false);
  });
});

describe('a stream the server refuses', () => {
  const refused = (status: number, code: string) =>
    act(async () => {
      refuse(status, code);
      await vi.advanceTimersByTimeAsync(0);
    });

  it('is tried again at the limit of open streams, and opens the conversation once one is free', async () => {
    await refused(429, 'TOO_MANY_STREAMS');
    // Longer than a stream that never opens is waited for: a late log is still history.
    for (let tries = 0; tries < 6; tries += 1) {
      await advance(30_000);
      await refused(429, 'TOO_MANY_STREAMS');
    }
    expect(store()).toMatchObject({ replaying: true, attached: false });
    await advance(30_000);
    await open();
    await send(frame(1, 'stage_link', { stageId: 'old-course' }) + CAUGHT_UP);
    expect(store()).toMatchObject({ replaying: false, attached: true, replayedStageLinkCount: 1 });
  });

  it('goes on from the last event after the Runtime restarted', async () => {
    await open();
    await send(frame(3, 'session_start', { prompt: 'Tides' }) + CAUGHT_UP);
    await act(async () => {
      stream.error(new Error('cut'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(store().attached).toBe(false);
    await advance(3_000);
    await refused(503, 'RUNTIME_UNAVAILABLE');
    expect(onGone).not.toHaveBeenCalled();
    await advance(1_000);
    expect(String(vi.mocked(fetch).mock.lastCall?.[0])).toMatch(/events\?afterSeq=3$/);
    await open();
    await send(CAUGHT_UP);
    expect(store()).toMatchObject({ attached: true, status: 'running' });
  });

  it('tells the page once that the conversation is gone, and asks for it no more', async () => {
    await open();
    await send(frame(1, 'session_start', { prompt: 'Tides' }) + CAUGHT_UP);
    await act(async () => {
      stream.close();
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await refused(404, 'NOT_FOUND');
    expect(onGone.mock.calls).toEqual([[store().sessionId]]);
    const requests = vi.mocked(fetch).mock.calls.length;
    await advance(120_000);
    expect(vi.mocked(fetch).mock.calls).toHaveLength(requests);
    expect(onGone).toHaveBeenCalledOnce();
  });

  it('says that the sign-in has ended, and goes on from there after a sign-in', async () => {
    await open();
    await send(
      frame(1, 'session_start', { prompt: 'Tides' }) +
        frame(2, 'tool_execution_start', { toolCallId: 'c', toolName: 'read_course', args: {} }) +
        CAUGHT_UP,
    );
    const before = store().chat;
    await act(async () => {
      stream.close();
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await refused(401, 'INVALID_CREDENTIAL');

    expect(store()).toMatchObject({ status: 'idle', attached: false });
    expect(store().chat.at(-1)).toMatchObject({
      kind: 'system',
      tone: 'error',
      text: getClientTranslation('errors.UNAUTHENTICATED'),
    });
    // How the tool ends is not known: it is neither running nor failed.
    expect(store().chat.some((node) => node.kind === 'tool')).toBe(false);
    expect(onGone).not.toHaveBeenCalled();
    const requests = vi.mocked(fetch).mock.calls.length;
    await advance(300_000);
    expect(vi.mocked(fetch).mock.calls).toHaveLength(requests);

    // Shown again before the sign-in: the notice stays, once.
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await refused(401, 'INVALID_CREDENTIAL');
    expect(store().chat.filter((node) => node.tone === 'error')).toHaveLength(1);

    await act(async () => void window.dispatchEvent(new Event('auth-change')));
    // A sign-in makes the page read other things as well.
    const asked = vi
      .mocked(fetch)
      .mock.calls.slice(requests)
      .map(([url]) => String(url));
    expect(asked.filter((url) => /events\?afterSeq=2$/.test(url))).toHaveLength(2);
    await open();
    expect(store()).toMatchObject({ status: 'running', chat: before });
    await send(frame(3, 'session_end', { status: 'succeeded' }) + CAUGHT_UP);
    expect(store()).toMatchObject({ status: 'succeeded', attached: true });
  });
});
