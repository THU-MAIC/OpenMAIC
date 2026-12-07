// @vitest-environment jsdom
/**
 * The stream hook's silence watchdog (#2450): when the SSE stream goes quiet
 * past the server's 25 s heartbeat while the run still reads queued /
 * running, the hook reconciles the run status from the session meta REST
 * read instead of leaving the workbench stuck on a finished run.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useWorkbenchStream } from '@/lib/workbench/use-workbench-session';
import {
  createInitialSessionState,
  useWorkbenchStore,
  type WorkbenchEvent,
} from '@/lib/workbench/session-store';
import { useQuestionAutoConfirm } from '@/lib/workbench/question-auto-confirm';

interface Wire {
  readonly send: (text: string) => void;
  readonly drop: () => void;
}

let wires: Wire[];
let fetchMock: ReturnType<typeof vi.fn>;
let metaStatus: string;
let metaError: string | undefined;
/** When set, the next session meta read waits for this deferred instead of answering. */
let metaDeferred: Promise<Response> | null = null;

function answerEventsWithStreamsAndMeta() {
  fetchMock.mockImplementation(async (url: string | unknown) => {
    const target = String(url ?? '');
    if (target.includes('/events')) {
      let dropped = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          wires.push({
            send: (text) => controller.enqueue(new TextEncoder().encode(text)),
            drop: () => {
              if (dropped) return;
              dropped = true;
              controller.error(new Error('dropped'));
            },
          });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (metaDeferred) {
      const pending = metaDeferred;
      metaDeferred = null;
      return pending;
    }
    return new Response(
      JSON.stringify({
        id: 's1',
        status: metaStatus,
        prompt: 'Make a course',
        ...(metaError ? { error: metaError } : {}),
      }),
      { status: 200 },
    );
  });
}

const sse = (event: WorkbenchEvent & { phase?: string }) =>
  `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

const event = (
  id: number,
  ts: number,
  type: string,
  data: Record<string, unknown>,
  phase: 'live' | 'backlog',
): WorkbenchEvent & { phase: string } => ({ id, ts, attempt: 1, type, data, phase });

const RUN_START = (phase: 'live' | 'backlog') =>
  event(1, 30_000, 'session_start', { prompt: 'Make a course' }, phase);
const QUESTION = (phase: 'live' | 'backlog') =>
  event(4, 31_200, 'user_question', { question: 'Build this plan?' }, phase);

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('location', { href: 'https://app.example/page' });
  wires = [];
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  metaStatus = 'running';
  metaError = undefined;
  metaDeferred = null;
  answerEventsWithStreamsAndMeta();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useWorkbenchStore.setState(createInitialSessionState() as never);
  useQuestionAutoConfirm.setState({ live: [], stopped: [], autoConfirmed: [] });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Attach the stream to a session, as the workspace does. */
async function attachStream(sessionId: string) {
  await act(async () => {
    useWorkbenchStore.setState({
      ...createInitialSessionState(),
      sessionId,
      status: 'connecting',
      replaying: true,
    } as never);
  });
  await act(async () => {
    root.render(createElement(Host, { sessionId }));
  });
  await act(async () => vi.advanceTimersByTimeAsync(0));
}

function Host({ sessionId }: { sessionId: string }) {
  useWorkbenchStream(sessionId);
  return null;
}

describe('a run whose stream goes silent', () => {
  it('reconciles a server-settled failure from REST and stops reading running', async () => {
    await attachStream('s1');
    wires[0]!.send(sse(RUN_START('live')));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(useWorkbenchStore.getState().status).toBe('running');
    // The server settled the run while the stream stayed quiet.
    metaStatus = 'failed';
    metaError = 'provider 502';
    await act(async () => vi.advanceTimersByTimeAsync(35_000));
    const state = useWorkbenchStore.getState();
    expect(state.status).toBe('failed');
    expect(state.error).toBe('provider 502');
    // The gap indicator the run opened is closed with it.
    expect(state.chat.some((n) => n.kind === 'waiting')).toBe(false);
  });

  it('leaves a still-live run alone when REST agrees it is running', async () => {
    await attachStream('s1');
    wires[0]!.send(sse(RUN_START('live')));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () => vi.advanceTimersByTimeAsync(70_000));
    const state = useWorkbenchStore.getState();
    expect(state.status).toBe('running');
    expect(state.error).toBeNull();
  });

  it('discards a stale read when a frame lands while it is in flight', async () => {
    await attachStream('s1');
    wires[0]!.send(sse(RUN_START('live')));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    // The next meta read hangs: the server's answer is still on its way
    // when a frame proves the stream alive again.
    let resolveMeta!: (response: Response) => void;
    metaDeferred = new Promise<Response>((resolve) => {
      resolveMeta = resolve;
    });
    await act(async () => vi.advanceTimersByTimeAsync(35_000));
    wires[0]!.send(sse(QUESTION('live')));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    resolveMeta(
      new Response(JSON.stringify({ id: 's1', status: 'failed', error: 'provider 502' }), {
        status: 200,
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(useWorkbenchStore.getState().status).toBe('running');
  });
});
