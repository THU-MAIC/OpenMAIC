import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateTokens, type AgentMessage } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import type { FoldedWhiteboardRuntimeState } from '@/lib/whiteboard/runtime/types';
import type { WhiteboardRuntimeService } from '@/lib/whiteboard/runtime/store';
import type { StatelessChatRequest } from '@/lib/types/chat';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  asset: vi.fn(),
  warn: vi.fn(),
  streamLLM: vi.fn(),
}));
vi.mock('@/lib/server/proxy-fetch', () => ({ proxyFetch: mocks.fetch }));
vi.mock('@/lib/ai/llm', () => ({ streamLLM: mocks.streamLLM }));
vi.mock('@/lib/persistence/resolve-server-asset', () => ({ resolveOwnedAsset: mocks.asset }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: mocks.warn }) }));
import { buildAgent } from '@/lib/agent/runtime/build-agent';
import { createCallLlmStreamFn } from '@/lib/agent/runtime/stream-fn';
import {
  getAgentStepKey,
  type AgentStepKey,
  type AgentToolEvent,
} from '@/lib/agent/runtime/tool-observer';
import {
  createWhiteboardPreview,
  type WhiteboardPreview,
  type WhiteboardPreviewOutcome,
} from '@/lib/chat/pi/whiteboard-preview';
import { createNativeWhiteboardObservation } from '@/lib/chat/pi/whiteboard-observation';
import { createChildTailStateTransform } from '@/lib/chat/pi/child-tail-state';
import { createDirectorTailStateTransform } from '@/lib/chat/pi/director-tail-state';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII=',
  'base64',
);
const director = { actor: 'director', afterCompaction: false } as const;
const child = { agentId: 'agent', messageId: 'message' };
const empty: FoldedWhiteboardRuntimeState = { sessionId: null, lastSeq: null, whiteboard: null };
function state(
  lastSeq = 0,
  sessionId = 'session',
  boardId = 'board',
): FoldedWhiteboardRuntimeState {
  return {
    sessionId,
    lastSeq,
    whiteboard: {
      id: boardId,
      viewportSize: 1000,
      viewportRatio: 0.5625,
      elements: [
        {
          id: 'label',
          type: 'text',
          left: 20,
          top: 20,
          width: 150,
          height: 30,
          rotate: 0,
          content: `<p>Sequence ${lastSeq}</p>`,
          defaultFontName: 'Arial',
          defaultColor: '#000',
        },
      ],
    },
  } as FoldedWhiteboardRuntimeState;
}
const body = {
  messages: [],
  storeState: { scenes: [], whiteboardOpen: false },
} as unknown as StatelessChatRequest;
const service = (read: ReturnType<typeof vi.fn>) =>
  ({ read }) as unknown as WhiteboardRuntimeService;
const tailContent = (messages: AgentMessage[]) => {
  const tail = messages.at(-1);
  if (tail?.role !== 'user') throw new Error('Expected a user tail');
  return tail.content;
};
const tailText = (messages: AgentMessage[]) => {
  const content = tailContent(messages);
  return typeof content === 'string' ? content : JSON.stringify(content);
};
function stalledFetch() {
  mocks.fetch.mockImplementation(
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  );
}

beforeEach(() => {
  vi.stubEnv('RENDER_SERVICE_URL', 'http://render.test/');
  mocks.fetch.mockReset().mockImplementation(async () => new Response(png));
  mocks.warn.mockReset();
  mocks.streamLLM.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('request-scoped optional whiteboard preview', () => {
  it('does no work without render configuration or for empty boards', async () => {
    vi.stubEnv('RENDER_SERVICE_URL', '');
    expect(createWhiteboardPreview('owner', 'stage')).toBeUndefined();
    vi.stubEnv('RENDER_SERVICE_URL', 'http://render.test');
    const preview = createWhiteboardPreview('owner', 'stage')!;
    expect(await preview(empty, director)).toBeUndefined();
    const cleared = state(3);
    cleared.whiteboard!.elements = [];
    expect(await preview(cleared, director)).toBeUndefined();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('uses only the current preview to measure overflowing text for child tools', async () => {
    const key = 'x-openmaic-text-bounds';
    const raw = JSON.stringify({ renderer: '0.1.14', boxes: [[0, 20, 20, 150, 100]] });
    mocks.fetch.mockResolvedValueOnce(new Response(png, { headers: { [key]: raw } }));
    const read = vi.fn().mockResolvedValueOnce(state()).mockResolvedValueOnce(state(1));
    const observation = createNativeWhiteboardObservation();
    const transform = createChildTailStateTransform({
      ...child,
      observation,
      service: service(read),
      stageId: 'stage',
      preview: createWhiteboardPreview('owner', 'stage'),
    });
    await transform([]);
    expect(mocks.fetch.mock.calls[0][1].headers[key]).toBe('v1');
    expect(observation.textBounds?.get('label')).toMatchObject({ maxY: 120 });
    await transform([]);
    expect(observation.textBounds).toBeUndefined();
  });

  it('renders the read snapshot through the public protocol and shares pending/cached renders', async () => {
    const preview = createWhiteboardPreview('owner', 'stage')!;
    const snapshot = state();
    const [a, b] = await Promise.all([
      preview(snapshot, director),
      preview(structuredClone(snapshot), director),
    ]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({
      image: { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
    });
    expect(await preview(snapshot, director)).toEqual(a);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = mocks.fetch.mock.calls[0];
    expect(url).toBe('http://render.test/preview');
    expect(options.headers['x-openmaic-client']).toBe('owner');
    expect(JSON.parse(options.body)).toMatchObject({
      version: 1,
      stage: { id: 'stage' },
      scene: { content: { canvas: { elements: snapshot.whiteboard!.elements } } },
      viewport: { width: 1000, height: 563, deviceScaleFactor: 1 },
    });
    await preview(state(1), director);
    await preview(state(1, 'another-session'), director);
    await preview(state(1, 'another-session', 'another-board'), director);
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
    // Only the most recent entry is retained.
    await preview(snapshot, director);
    expect(mocks.fetch).toHaveBeenCalledTimes(5);
  });

  it.each([503, 200])(
    'stops after failure (%s), never substituting an older image; a new request retries',
    async (status) => {
      const preview = createWhiteboardPreview('owner', 'stage')!;
      expect(await preview(state(), director)).toBeDefined();
      mocks.fetch.mockResolvedValueOnce(new Response('not PNG', { status }));
      expect(await preview(state(1), director)).toBeUndefined();
      expect(await preview(state(), director)).toBeUndefined();
      expect(await preview(state(2), director)).toBeUndefined();
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
      expect(await createWhiteboardPreview('owner', 'stage')!(state(2), director)).toBeDefined();
      expect(mocks.fetch).toHaveBeenCalledTimes(3);
    },
  );

  it('shares failure across Director and multiple Children without changing readable text to read_failed', async () => {
    const preview = createWhiteboardPreview('owner', 'stage')!;
    mocks.fetch.mockResolvedValue(new Response('busy', { status: 429 }));
    const read = vi.fn().mockResolvedValue(state());
    const options = { preview, service: service(read), stageId: 'stage', ...child };
    const director = createDirectorTailStateTransform({
      ...options,
      body,
      getAgentResponses: () => [],
      compaction: {
        transformContext: async (m) => m,
        getTrace: () => ({ triggerCount: 0 }) as never,
        dispose() {},
      },
    });
    for (const transform of [
      createChildTailStateTransform(options),
      director,
      createChildTailStateTransform(options),
    ]) {
      const result = await transform([]);
      expect(tailText(result)).toContain('"status":"ok"');
      expect(tailText(result)).not.toContain('read_failed');
      expect(typeof tailContent(result)).toBe('string');
    }
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('sends no cached image after clear or a failed read', async () => {
    const preview = createWhiteboardPreview('owner', 'stage')!;
    const cleared = state(1);
    cleared.whiteboard!.elements = [];
    const read = vi
      .fn()
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(cleared)
      .mockRejectedValueOnce(new Error('offline'));
    const transform = createChildTailStateTransform({
      ...child,
      preview,
      service: service(read),
      stageId: 'stage',
    });
    expect(Array.isArray(tailContent(await transform([])))).toBe(true);
    const afterClear = await transform([]);
    expect(tailText(afterClear)).toContain('"lastSeq":1');
    expect(typeof tailContent(afterClear)).toBe('string');
    expect(tailText(await transform([]))).toContain('read_failed');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('refetches text and image after compaction and budgets the transient image without storing it', async () => {
    let triggers = 0;
    const outcomes: WhiteboardPreviewOutcome[] = [];
    const preview = createWhiteboardPreview('owner', 'stage', {
      onOutcome: (outcome) => {
        outcomes.push(outcome);
      },
    })!;
    const read = vi.fn().mockResolvedValueOnce(state()).mockResolvedValueOnce(state(1));
    const history: AgentMessage[] = [{ role: 'user', content: 'Question', timestamp: 0 }];
    const before = structuredClone(history);
    const transformContext = vi.fn(
      async (messages: AgentMessage[], _signal?: AbortSignal, tokens?: number) => {
        expect(messages).toEqual(before);
        expect(tokens).toBeGreaterThan(1200);
        triggers++;
        return messages;
      },
    );
    const director = createDirectorTailStateTransform({
      preview,
      service: service(read),
      stageId: 'stage',
      body: {
        ...body,
        messages: [
          { id: 'question', role: 'user', parts: [{ type: 'text', text: 'Explain this board.' }] },
        ],
      },
      getAgentResponses: () => [],
      compaction: {
        transformContext,
        getTrace: () => ({ triggerCount: triggers }) as never,
        dispose() {},
      },
    });
    const stepKey = Object.freeze({ runId: 'director-run', stepSeq: 1 });
    const result = await director(history, undefined, stepKey);
    expect(history).toEqual(before);
    // Both reads belong to one model step; only the refetched one reaches the model.
    expect(
      outcomes.map(({ stepKey, afterCompaction, boardLastSeq, status }) => ({
        stepKey,
        afterCompaction,
        boardLastSeq,
        status,
      })),
    ).toEqual([
      { stepKey, afterCompaction: false, boardLastSeq: 0, status: 'ok' },
      { stepKey, afterCompaction: true, boardLastSeq: 1, status: 'ok' },
    ]);
    expect(tailContent(result)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: expect.stringMatching(
            /^<latest_user_message>\nExplain this board\.\n<\/latest_user_message>\n\n/,
          ),
        }),
        expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
      ]),
    );
    expect(tailText(result)).toContain('Whiteboard image at lastSeq=1;');
    expect(tailText(result)).not.toContain('Sequence 0');
    expect(
      mocks.fetch.mock.calls.map(
        ([, init]) => JSON.parse(init.body).scene.content.canvas.elements[0].content,
      ),
    ).toEqual(['<p>Sequence 0</p>', '<p>Sequence 1</p>']);
    expect(
      estimateTokens({
        role: 'user',
        timestamp: 0,
        content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }],
      }),
    ).toBe(1200);
  });

  it('bounds preview work to five seconds and disables later attempts', async () => {
    vi.useFakeTimers();
    stalledFetch();
    const preview = createWhiteboardPreview('owner', 'stage')!;
    const result = preview(state(), director);
    await vi.advanceTimersByTimeAsync(4999);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][1].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'timeout', durationMs: expect.any(Number) }),
    );
    expect(await preview(state(1), director)).toBeUndefined();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('propagates Child cancellation without warning and allows a later caller to render', async () => {
    vi.useFakeTimers();
    stalledFetch();
    const controller = new AbortController();
    const preview = createWhiteboardPreview('owner', 'stage')!;
    const result = preview(state(), director, controller.signal);
    const rejected = expect(result).rejects.toThrow('Child tool deadline');
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('Child tool deadline'));
    await rejected;
    expect(mocks.fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(mocks.warn).not.toHaveBeenCalled();
    await expect(preview(state(), director, controller.signal)).rejects.toThrow(
      'Child tool deadline',
    );
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    mocks.fetch.mockResolvedValueOnce(new Response(png));
    const freshSignal = new AbortController().signal;
    const recovered = await preview(state(), director, freshSignal);
    expect(recovered?.image.data).toBe(png.toString('base64'));
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    // The cancelled Promise was discarded; the successful replacement is reusable.
    expect(await preview(state(), director, freshSignal)).toEqual(recovered);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [new DOMException('https://secret.invalid/token', 'TimeoutError'), 'timeout'],
    [new DOMException('https://secret.invalid/token', 'AbortError'), 'aborted'],
    [new Error('Preview HTTP 503'), 'http_error'],
    [
      Object.assign(new Error('https://secret.invalid/token'), {
        name: 'https://secret.invalid/name',
      }),
      'render_failed',
    ],
  ])('logs only a fixed category and duration', async (error, category) => {
    mocks.fetch.mockRejectedValue(error);
    expect(await createWhiteboardPreview('owner', 'stage')!(state(), director)).toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledWith({
      event: 'whiteboard_preview_failed',
      category,
      durationMs: expect.any(Number),
    });
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain('secret.invalid');
  });
});

describe('whiteboard preview outcomes', () => {
  function observed() {
    const outcomes: WhiteboardPreviewOutcome[] = [];
    const preview = createWhiteboardPreview('owner', 'stage', {
      onOutcome: (outcome) => {
        outcomes.push(outcome);
      },
    })!;
    return { preview, outcomes };
  }

  const finish = (finishReason: string) => ({
    type: 'finish',
    finishReason,
    totalUsage: {
      inputTokens: 0,
      outputTokens: 0,
      inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  });

  /** One Child run: a whiteboard tool step followed by a final text step. */
  async function runChild(preview: WhiteboardPreview, read: ReturnType<typeof vi.fn>) {
    const steps: (AgentStepKey | undefined)[] = [];
    const toolEvents: AgentToolEvent[] = [];
    const responses = [
      [
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'demo', input: {} },
        finish('tool-calls'),
      ],
      [{ type: 'text-delta', text: 'Done.' }, finish('stop')],
    ];
    mocks.streamLLM.mockImplementation(() => {
      steps.push(getAgentStepKey());
      const parts = responses.shift()!;
      return {
        fullStream: (async function* () {
          for (const part of parts) yield part;
        })(),
        usage: new Promise(() => {}),
      };
    });
    const agent = buildAgent({
      streamFn: createCallLlmStreamFn({ languageModel: {} as never }),
      systemPrompt: 'system',
      tools: [
        {
          name: 'demo',
          label: 'Demo',
          description: 'Test tool',
          parameters: Type.Object({}),
          execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }),
        },
      ],
      allowedToolNames: new Set(['demo']),
      transformContext: createChildTailStateTransform({
        ...child,
        preview,
        service: service(read),
        stageId: 'stage',
      }),
      toolObserver: {
        identity: { actor: 'child', ...child },
        onEvent: (event) => {
          toolEvents.push(event);
        },
      },
    });
    await agent.prompt('Draw');
    return { agent, steps, toolEvents };
  }

  it('identifies the agent, model step and board version of each preview', async () => {
    const { preview, outcomes } = observed();
    const read = vi.fn().mockResolvedValueOnce(state(4)).mockResolvedValueOnce(state(5));
    const { agent, steps, toolEvents } = await runChild(preview, read);

    expect(agent.state.errorMessage).toBeUndefined();
    expect(steps).toEqual([
      { runId: expect.any(String), stepSeq: 1 },
      { runId: steps[0]?.runId, stepSeq: 2 },
    ]);
    // The preview injected before each model call carries that call's step key,
    // which the step's tool attempts share.
    expect(outcomes).toEqual([
      {
        actor: 'child',
        agentId: 'agent',
        messageId: 'message',
        stepKey: steps[0],
        afterCompaction: false,
        boardLastSeq: 4,
        durationMs: expect.any(Number),
        status: 'ok',
      },
      expect.objectContaining({ stepKey: steps[1], boardLastSeq: 5, status: 'ok' }),
    ]);
    expect(toolEvents.map((event) => event.stepKey)).toEqual([steps[0], steps[0]]);

    const stepKey = Object.freeze({ runId: 'director-run', stepSeq: 3 });
    const director = createDirectorTailStateTransform({
      preview,
      service: service(vi.fn().mockResolvedValue(state(6))),
      stageId: 'stage',
      body,
      getAgentResponses: () => [],
      compaction: {
        transformContext: async (m) => m,
        getTrace: () => ({ triggerCount: 0 }) as never,
        dispose() {},
      },
    });
    await director([], undefined, stepKey);
    expect(outcomes.at(-1)).toEqual({
      actor: 'director',
      stepKey,
      afterCompaction: false,
      boardLastSeq: 6,
      durationMs: expect.any(Number),
      status: 'ok',
    });
  });

  it('reports an empty board as skipped, separately from a failed preview', async () => {
    const { preview, outcomes } = observed();
    const cleared = state(3);
    cleared.whiteboard!.elements = [];
    expect(await preview(empty, director)).toBeUndefined();
    expect(await preview(cleared, director)).toBeUndefined();
    mocks.fetch.mockResolvedValueOnce(new Response('busy', { status: 503 }));
    expect(await preview(state(4), director)).toBeUndefined();
    // Still an empty board after previews were disabled by the failure.
    expect(await preview(cleared, director)).toBeUndefined();

    expect(outcomes.map(({ status, boardLastSeq }) => ({ status, boardLastSeq }))).toEqual([
      { status: 'skipped_empty', boardLastSeq: null },
      { status: 'skipped_empty', boardLastSeq: 3 },
      { status: 'miss', boardLastSeq: 4 },
      { status: 'skipped_empty', boardLastSeq: 3 },
    ]);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new DOMException('deadline', 'TimeoutError'), 'timeout'],
    [new DOMException('aborted', 'AbortError'), 'aborted'],
    [new Error('Preview HTTP 503'), 'http_error'],
    [new Error('renderer crashed'), 'render_failed'],
  ])(
    'reports a failed preview (%s) and later disabled previews as misses',
    async (error, reason) => {
      const { preview, outcomes } = observed();
      mocks.fetch.mockRejectedValueOnce(error);
      expect(await preview(state(1), director)).toBeUndefined();
      expect(await preview(state(2), director)).toBeUndefined();
      expect(outcomes).toEqual([
        expect.objectContaining({ actor: 'director', status: 'miss', reason, boardLastSeq: 1 }),
        expect.objectContaining({
          status: 'miss',
          reason: 'disabled_after_failure',
          boardLastSeq: 2,
        }),
      ]);
      expect(mocks.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('reports a failed board read, so a failed refetch replaces the budget preview', async () => {
    let triggers = 0;
    const { preview, outcomes } = observed();
    const read = vi
      .fn()
      .mockResolvedValueOnce(state())
      .mockRejectedValueOnce(new Error('storage unavailable'));
    const transform = createDirectorTailStateTransform({
      preview,
      service: service(read),
      stageId: 'stage',
      body,
      getAgentResponses: () => [],
      compaction: {
        transformContext: async (messages) => {
          triggers++;
          return messages;
        },
        getTrace: () => ({ triggerCount: triggers }) as never,
        dispose() {},
      },
    });
    const stepKey = Object.freeze({ runId: 'director-run', stepSeq: 1 });
    const result = await transform([], undefined, stepKey);

    // The model receives only the read failure, with no image.
    expect(typeof tailContent(result)).toBe('string');
    expect(tailText(result)).toContain('read_failed');
    expect(
      outcomes.map(({ stepKey, afterCompaction, boardLastSeq, status, ...rest }) => ({
        stepKey,
        afterCompaction,
        boardLastSeq,
        status,
        reason: 'reason' in rest ? rest.reason : undefined,
      })),
    ).toEqual([
      { stepKey, afterCompaction: false, boardLastSeq: 0, status: 'ok', reason: undefined },
      { stepKey, afterCompaction: true, boardLastSeq: null, status: 'miss', reason: 'read_failed' },
    ]);

    // A Child read failure is reported the same way and does not disable previews.
    const childRead = vi
      .fn()
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValueOnce(state(2));
    const childTransform = createChildTailStateTransform({
      ...child,
      preview,
      service: service(childRead),
      stageId: 'stage',
    });
    expect(tailText(await childTransform([]))).toContain('read_failed');
    expect(Array.isArray(tailContent(await childTransform([])))).toBe(true);
    expect(outcomes.slice(2)).toEqual([
      expect.objectContaining({ actor: 'child', status: 'miss', reason: 'read_failed' }),
      expect.objectContaining({ actor: 'child', status: 'ok', boardLastSeq: 2 }),
    ]);
  });

  it('reports nothing for a preview cancelled by its caller', async () => {
    vi.useFakeTimers();
    stalledFetch();
    const { preview, outcomes } = observed();
    const controller = new AbortController();
    const result = preview(state(), director, controller.signal);
    const rejected = expect(result).rejects.toThrow('Child tool deadline');
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('Child tool deadline'));
    await rejected;
    expect(outcomes).toEqual([]);
  });

  it('keeps the agent run going when the observer throws or rejects', async () => {
    const throwing = createWhiteboardPreview('owner', 'stage', {
      onOutcome: () => {
        throw new Error('observer offline');
      },
    })!;
    const read = vi.fn().mockResolvedValue(state(1));
    const { agent, steps } = await runChild(throwing, read);
    expect(agent.state.errorMessage).toBeUndefined();
    expect(steps).toHaveLength(2);
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }],
    });

    const rejecting = createWhiteboardPreview('owner', 'stage', {
      onOutcome: async () => {
        throw new Error('observer offline');
      },
    })!;
    const image = await rejecting(state(2), director);
    expect(image?.image.data).toBe(png.toString('base64'));
    await vi.waitFor(() => expect(mocks.warn).toHaveBeenCalledTimes(3));
    expect(mocks.warn.mock.calls).toEqual(Array(3).fill(['Whiteboard preview observer failed']));
  });
});
const boundsHeader = 'x-openmaic-table-bounds';
function withTable(seq = 0) {
  const snapshot = state(seq);
  snapshot.whiteboard!.elements.push({
    id: 't',
    type: 'table',
    left: 100,
    top: 160,
    width: 720,
    height: 180,
    rotate: 0,
    cellMinHeight: 36,
    outline: { width: 2 },
    colWidths: [1],
    data: Array.from({ length: 11 }, (_, i) => [
      { id: String(i), text: 'row', colspan: 1, rowspan: 1 },
    ]),
  });
  return snapshot;
}
function boardOf(messages: AgentMessage[]) {
  const content = tailContent(messages);
  const text = typeof content === 'string' ? content : content[0];
  const raw = typeof text === 'string' ? text : text.type === 'text' ? text.text : '';
  return JSON.parse(raw.slice(raw.indexOf('{'))).whiteboard;
}

describe('table bounds in the current whiteboard snapshot', () => {
  const header = JSON.stringify({ renderer: '0.1.14', boxes: [[1, 100, 160, 722, 446]] });
  it('shares the PNG and its measured bounds across Director and Child without changing the frame', async () => {
    const snapshot = withTable();
    const original = structuredClone(snapshot);
    mocks.fetch.mockResolvedValueOnce(new Response(png, { headers: { [boundsHeader]: header } }));
    const options = {
      ...child,
      stageId: 'stage',
      preview: createWhiteboardPreview('owner', 'stage'),
      service: service(vi.fn().mockResolvedValue(snapshot)),
    };
    const parent = createDirectorTailStateTransform({
      ...options,
      body,
      getAgentResponses: () => [],
      compaction: {
        transformContext: async (m) => m,
        getTrace: () => ({ triggerCount: 0 }) as never,
        dispose() {},
      },
    });
    const results = await Promise.all([parent([]), createChildTailStateTransform(options)([])]);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][1].headers[boundsHeader]).toBe('v1');
    for (const result of results) {
      const board = boardOf(result);
      expect(board.elements[1]).toMatchObject({ id: 't', width: 720, height: 180 });
      expect(board.tableBounds).toEqual([
        {
          id: 't',
          source: 'preview',
          renderer: '0.1.14',
          content: { x: 100, y: 160, width: 722, height: 446 },
          onPaper: { x: 100, y: 160, width: 722, height: 402.5 },
        },
      ]);
    }
    expect(snapshot).toEqual(original);
  });

  it.each([
    null,
    'bad',
    header.replace('0.1.14', '0.2.7'),
    header.replace('[1,', '[0,'),
    header.replace('722', '-5'),
    header.replace('446', '180'),
    header.replace('100', '900'),
  ])(
    'keeps the PNG but falls back after a revision with unavailable metadata (%s)',
    async (bad) => {
      const read = vi.fn().mockResolvedValueOnce(withTable()).mockResolvedValueOnce(withTable(1));
      const transform = createChildTailStateTransform({
        ...child,
        stageId: 'stage',
        preview: createWhiteboardPreview('owner', 'stage'),
        service: service(read),
      });
      mocks.fetch
        .mockResolvedValueOnce(new Response(png, { headers: { [boundsHeader]: header } }))
        .mockResolvedValueOnce(new Response(png, { headers: bad ? { [boundsHeader]: bad } : {} }));
      expect(boardOf(await transform([])).tableBounds[0].source).toBe('preview');
      const result = await transform([]);
      expect(tailContent(result)).toContainEqual(expect.objectContaining({ type: 'image' }));
      expect(boardOf(result).tableBounds[0]).toMatchObject({
        source: 'estimate',
        content: { height: 398 },
      });
    },
  );
  it('clips both dimensions and represents fully off-paper content without inventing visible area', async () => {
    const snapshot = withTable();
    const table = snapshot.whiteboard!.elements[1];
    Object.assign(table, { left: -40, top: -10 });
    snapshot.whiteboard!.elements.push({ ...table, id: 'outside', left: 1050 });
    const transform = createChildTailStateTransform({
      ...child,
      stageId: 'stage',
      service: service(vi.fn().mockResolvedValue(snapshot)),
    });
    const board = boardOf(await transform([]));
    expect(board.tableBounds[0].onPaper).toEqual({ x: 0, y: 0, width: 680, height: 388 });
    expect(board.tableBounds[1].onPaper).toBeNull();
  });
  it('does not reuse measured bounds after timeout', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValueOnce(withTable()).mockResolvedValueOnce(withTable(1));
    const transform = createChildTailStateTransform({
      ...child,
      stageId: 'stage',
      preview: createWhiteboardPreview('owner', 'stage'),
      service: service(read),
    });
    mocks.fetch.mockResolvedValueOnce(new Response(png, { headers: { [boundsHeader]: header } }));
    expect(boardOf(await transform([])).tableBounds[0].source).toBe('preview');
    stalledFetch();
    const next = transform([]);
    await vi.advanceTimersByTimeAsync(5001);
    expect(boardOf(await next).tableBounds[0]).toMatchObject({
      source: 'estimate',
      content: { height: 398 },
    });
  });
});
