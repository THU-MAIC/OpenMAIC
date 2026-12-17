import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';
import type { AssistantMessageEvent, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ streamLLM: vi.fn() }));

vi.mock('@/lib/ai/llm', () => ({ streamLLM: mocks.streamLLM }));

import { createCallLlmStreamFn, hasLengthToolCallProvenance } from '@/lib/agent/runtime/stream-fn';

const ZERO_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
};

function finish(finishReason: unknown) {
  return { type: 'finish', finishReason, totalUsage: ZERO_USAGE };
}

function toolCall() {
  return {
    type: 'tool-call',
    toolCallId: 'call-1',
    toolName: 'demo',
    input: { value: 1 },
  };
}

function resultFrom(parts: Array<Record<string, unknown>>) {
  return {
    fullStream: (async function* () {
      for (const part of parts) yield part;
    })(),
    usage: new Promise(() => {}),
  };
}

async function collect(
  parts: Array<Record<string, unknown>>,
  options: { outerSignal?: AbortSignal; streamOptions?: SimpleStreamOptions } = {},
) {
  mocks.streamLLM.mockReturnValue(resultFrom(parts));
  const streamFn = createCallLlmStreamFn({
    languageModel: {} as never,
    abortSignal: options.outerSignal,
  });
  const stream = await streamFn(
    {} as never,
    { systemPrompt: 'system', messages: [], tools: [] },
    options.streamOptions,
  );
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { events, message: await stream.result() };
}

describe('createCallLlmStreamFn terminal contract', () => {
  beforeEach(() => mocks.streamLLM.mockReset());

  it.each(['openai.responses', 'openai.chat', 'anthropic.messages'])(
    'preserves optional tool parameters for %s',
    async (provider) => {
      mocks.streamLLM.mockReturnValue(resultFrom([finish('stop')]));
      const fn = createCallLlmStreamFn({ languageModel: { provider } as never });
      const parameters = {
        type: 'object',
        properties: { op: { type: 'string' }, content: { type: 'object' } },
        required: ['op'],
      };
      const stream = await fn({} as never, {
        messages: [],
        tools: [{ name: 'edit_deck', description: 'Edit', parameters } as never],
      });
      await stream.result();
      const tool = mocks.streamLLM.mock.calls[0]![0].tools.edit_deck;
      expect(tool.strict).toBe(provider === 'openai.responses' ? false : undefined);
      expect(await tool.inputSchema.jsonSchema).toEqual(parameters);
    },
  );

  it('keeps optional properties optional in the serialized Responses request', async () => {
    let body: unknown;
    const model = createOpenAI({
      apiKey: 'test-only',
      fetch: async (_, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({
          id: 'resp_test',
          object: 'response',
          created_at: 1,
          model: 'gpt-4.1',
          output: [],
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        });
      },
    }).responses('gpt-4.1');
    mocks.streamLLM.mockReturnValue(resultFrom([finish('stop')]));
    const fn = createCallLlmStreamFn({ languageModel: model });
    const parameters = {
      type: 'object',
      properties: { type: { type: 'string' }, design: { type: 'string' } },
      required: ['type'],
    };
    const stream = await fn({} as never, {
      messages: [],
      tools: [{ name: 'generate_scene', description: 'Generate', parameters } as never],
    });
    await stream.result();
    await generateText({
      model,
      prompt: 'test',
      tools: mocks.streamLLM.mock.calls[0]![0].tools,
      maxRetries: 0,
    });
    expect(body).toMatchObject({ tools: [{ name: 'generate_scene', strict: false, parameters }] });
  });

  it.each([true, false, undefined])(
    'applies tool-image capability (%s) on the actual stream path',
    async (supportsToolImages) => {
      mocks.streamLLM.mockReturnValue(resultFrom([finish('stop')]));
      const streamFn = createCallLlmStreamFn({ languageModel: {} as never, supportsToolImages });
      const stream = await streamFn({} as never, {
        messages: [
          {
            role: 'toolResult',
            toolCallId: 'preview',
            toolName: 'render_scene_preview',
            content: [{ type: 'image', data: 'cG5n', mimeType: 'image/png' }],
            isError: false,
            timestamp: 0,
          },
        ],
      });
      await stream.result();
      const messages = mocks.streamLLM.mock.calls[0][0].messages;
      if (supportsToolImages !== true) {
        expect(messages).toHaveLength(1);
        expect(JSON.stringify(messages)).not.toContain('cG5n');
        expect(JSON.stringify(messages)).toContain('does not support image input');
      } else {
        expect(messages).toHaveLength(2);
        expect(messages[1]).toMatchObject({
          content: [{ type: 'text' }, { type: 'image', image: 'cG5n' }],
        });
      }
    },
  );

  it.each([
    { name: 'plain stop', reason: 'stop', withTool: false, stopReason: 'stop', event: 'done' },
    {
      name: 'stop upgraded by a parsed tool call',
      reason: 'stop',
      withTool: true,
      stopReason: 'toolUse',
      event: 'done',
    },
    {
      name: 'tool-calls with a parsed tool call',
      reason: 'tool-calls',
      withTool: true,
      stopReason: 'toolUse',
      event: 'done',
    },
    {
      name: 'tool-calls without a parsed tool call',
      reason: 'tool-calls',
      withTool: false,
      stopReason: 'error',
      event: 'error',
    },
    {
      name: 'plain length',
      reason: 'length',
      withTool: false,
      stopReason: 'length',
      event: 'done',
    },
    {
      name: 'length with a parsed tool call',
      reason: 'length',
      withTool: true,
      stopReason: 'length',
      event: 'done',
    },
    {
      name: 'content filter',
      reason: 'content-filter',
      withTool: true,
      stopReason: 'error',
      event: 'error',
    },
    {
      name: 'provider error finish',
      reason: 'error',
      withTool: true,
      stopReason: 'error',
      event: 'error',
    },
    {
      name: 'other finish',
      reason: 'other',
      withTool: true,
      stopReason: 'error',
      event: 'error',
    },
    {
      name: 'malformed finish',
      reason: 'future-reason',
      withTool: true,
      stopReason: 'error',
      event: 'error',
    },
  ])('$name maps deterministically', async ({ reason, withTool, stopReason, event }) => {
    const parts = [
      { type: 'text-delta', text: 'visible' },
      ...(withTool ? [toolCall()] : []),
      finish(reason),
    ];

    const { events, message } = await collect(parts);
    const terminal = events.filter(
      (candidate) => candidate.type === 'done' || candidate.type === 'error',
    );

    expect(events[0]?.type).toBe('start');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.type).toBe(event);
    if (terminal[0]?.type === 'done') expect(terminal[0].message).toBe(message);
    if (terminal[0]?.type === 'error') expect(terminal[0].error).toBe(message);
    expect(message.stopReason).toBe(stopReason);
    if (event === 'error') expect(message.errorMessage?.length).toBeGreaterThan(0);

    const finalToolCalls = message.content.filter((content) => content.type === 'toolCall');
    const toolCallsRemain = stopReason === 'toolUse';
    expect(finalToolCalls).toHaveLength(toolCallsRemain ? 1 : 0);
    expect(hasLengthToolCallProvenance(message)).toBe(reason === 'length' && withTool);
  });

  it('uses only the top-level finish part as finish authority', async () => {
    const { message } = await collect([
      { type: 'finish-step', finishReason: 'length' },
      { type: 'text-delta', text: 'answer' },
      finish('stop'),
    ]);

    expect(message.stopReason).toBe('stop');
  });

  it('fails closed when fullStream ends without a terminal part', async () => {
    const { events, message } = await collect([{ type: 'text-delta', text: 'partial' }]);

    expect(events.at(-1)?.type).toBe('error');
    expect(message.stopReason).toBe('error');
    expect(message.errorMessage).toContain('without a terminal event');
  });

  it('maps top-level abort and error parts to the Pi error channel', async () => {
    const aborted = await collect([{ type: 'abort', reason: 'provider cancelled' }]);
    const failed = await collect([{ type: 'error', error: new Error('provider failed') }]);

    expect(aborted.message).toMatchObject({
      stopReason: 'aborted',
      errorMessage: 'provider cancelled',
    });
    expect(aborted.events.at(-1)).toMatchObject({ type: 'error', reason: 'aborted' });
    expect(failed.message).toMatchObject({ stopReason: 'error', errorMessage: 'provider failed' });
    expect(failed.events.at(-1)).toMatchObject({ type: 'error', reason: 'error' });
  });

  it('returns a protocol stream when provider stream setup fails', async () => {
    mocks.streamLLM.mockReturnValue({
      fullStream: (async function* () {
        throw new Error('request setup failed');
      })(),
      usage: new Promise(() => {}),
    });
    const streamFn = createCallLlmStreamFn({ languageModel: {} as never });

    let returned: ReturnType<typeof streamFn> | undefined;
    expect(() => {
      returned = streamFn({} as never, { systemPrompt: 'system', messages: [], tools: [] }, {});
    }).not.toThrow();
    const stream = await returned!;
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);

    // Keep the result assertion separate from stream iteration so a request
    // setup exception can only be observed through the Pi protocol.
    const finalMessage = await stream.result();

    expect(events.map((event) => event.type)).toEqual(['start', 'error']);
    expect(finalMessage).toMatchObject({
      stopReason: 'error',
      errorMessage: 'request setup failed',
    });
  });

  it.each(['outer', 'run'] as const)('pre-aborted %s signal prevents transport', async (owner) => {
    const outer = new AbortController();
    const run = new AbortController();
    (owner === 'outer' ? outer : run).abort(`${owner} cancelled`);

    const { events, message } = await collect([], {
      outerSignal: outer.signal,
      streamOptions: { signal: run.signal },
    });

    expect(mocks.streamLLM).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['start', 'error']);
    expect(message).toMatchObject({ stopReason: 'aborted', errorMessage: `${owner} cancelled` });
  });

  it.each(['outer', 'run'] as const)(
    'combines cancellation ownership and settles when the %s signal wins',
    async (owner) => {
      const outer = new AbortController();
      const run = new AbortController();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let transportSignal: AbortSignal | undefined;
      mocks.streamLLM.mockImplementation((...args: unknown[]) => {
        const params = args[0] as { abortSignal?: AbortSignal };
        transportSignal = params?.abortSignal;
        return {
          fullStream: (async function* () {
            await gate;
            yield finish('stop');
          })(),
          usage: new Promise(() => {}),
        };
      });
      const streamFn = createCallLlmStreamFn({
        languageModel: {} as never,
        abortSignal: outer.signal,
      });
      const stream = await streamFn(
        {} as never,
        { systemPrompt: 'system', messages: [], tools: [] },
        { signal: run.signal },
      );
      const eventsPromise = (async () => {
        const events: AssistantMessageEvent[] = [];
        for await (const event of stream) events.push(event);
        return events;
      })();

      (owner === 'outer' ? outer : run).abort(`${owner} cancelled`);
      const message = await stream.result();
      release();
      const events = await eventsPromise;

      expect(transportSignal).not.toBe(outer.signal);
      expect(transportSignal).not.toBe(run.signal);
      expect(transportSignal?.aborted).toBe(true);
      expect(message).toMatchObject({ stopReason: 'aborted', errorMessage: `${owner} cancelled` });
      expect(events.filter((event) => event.type === 'error')).toHaveLength(1);
    },
  );

  it('keeps a captured provider finish when a late abort arrives', async () => {
    const outer = new AbortController();
    const { events, message } = await collect(
      [{ type: 'text-delta', text: 'done' }, finish('stop'), { type: 'error', error: 'late' }],
      { outerSignal: outer.signal },
    );

    outer.abort('too late');

    expect(message.stopReason).toBe('stop');
    expect(events.filter((event) => event.type === 'done' || event.type === 'error')).toHaveLength(
      1,
    );
    expect(events.at(-1)?.type).toBe('done');
  });

  it('keeps a captured provider error when a late abort arrives', async () => {
    const run = new AbortController();
    const { events, message } = await collect(
      [{ type: 'error', error: new Error('provider failed') }, finish('stop')],
      { streamOptions: { signal: run.signal } },
    );

    run.abort('too late');

    expect(message).toMatchObject({ stopReason: 'error', errorMessage: 'provider failed' });
    expect(events.filter((event) => event.type === 'done' || event.type === 'error')).toHaveLength(
      1,
    );
    expect(events.at(-1)?.type).toBe('error');
  });
});

it('reports real model feedback before presentation throttling, excluding transport hints and empty deltas', async () => {
  const progress = vi.fn();
  mocks.streamLLM.mockReturnValue(
    resultFrom([
      { type: 'raw', rawValue: 'heartbeat' },
      { type: 'start' },
      { type: 'text-delta', text: '' },
      { type: 'reasoning-delta', text: 'Thinking' },
      { type: 'text-delta', text: 'Reply' },
      { type: 'tool-input-delta', delta: '{' },
      toolCall(),
      finish('tool-calls'),
    ]),
  );
  const stream = await createCallLlmStreamFn({ languageModel: {} as never, onProgress: progress })(
    {} as never,
    { messages: [], tools: [] },
  );
  await stream.result();
  expect(progress).toHaveBeenCalledTimes(5);
});

describe('per-request upstream silence guard', () => {
  afterEach(() => vi.useRealTimers());
  const start = (timeout = 1000) =>
    createCallLlmStreamFn({
      languageModel: {} as never,
      responseIdleTimeoutMs: timeout,
    })({} as never, { messages: [], tools: [] });

  it.each(['headers', 'body'] as const)(
    'settles a silent %s request even when transport ignores abort',
    async (phase) => {
      vi.useFakeTimers();
      let signal: AbortSignal | undefined;
      mocks.streamLLM.mockImplementation((options) => {
        signal = options.abortSignal;
        return phase === 'headers'
          ? new Promise(() => {})
          : {
              fullStream: (async function* () {
                await new Promise(() => {});
              })(),
            };
      });
      const stream = await start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await stream.result()).toMatchObject({
        stopReason: 'error',
        errorMessage: expect.stringContaining('[MODEL_REQUEST_IDLE_TIMEOUT]'),
      });
      expect(signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('classifies an explicit provider failure without waiting for the silence window', async () => {
    vi.useFakeTimers();
    mocks.streamLLM.mockReturnValue(
      resultFrom([{ type: 'error', error: new Error('upstream connection failed') }]),
    );
    const stream = await start();
    expect(await stream.result()).toMatchObject({
      stopReason: 'error',
      errorMessage: '[MODEL_REQUEST_FAILED] upstream connection failed',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a progressing request alive beyond the window and clears the timer on completion', async () => {
    vi.useFakeTimers();
    mocks.streamLLM.mockReturnValue({
      fullStream: (async function* () {
        for (let i = 0; i < 5; i++) {
          await new Promise((resolve) => setTimeout(resolve, 900));
          yield { type: i < 3 ? 'reasoning-delta' : 'text-delta', text: 'progress' };
        }
        yield finish('stop');
      })(),
    });
    const stream = await start();
    await vi.advanceTimersByTimeAsync(4500);
    expect((await stream.result()).stopReason).toBe('stop');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps partial text on a later silence timeout and never executes a late tool call', async () => {
    vi.useFakeTimers();
    mocks.streamLLM.mockReturnValue({
      fullStream: (async function* () {
        yield { type: 'text-delta', text: 'Saved partial reply' };
        yield toolCall();
        await new Promise((resolve) => setTimeout(resolve, 2000));
        yield finish('tool-calls');
      })(),
    });
    const stream = await start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await stream.result()).toMatchObject({
      stopReason: 'error',
      content: [{ type: 'text', text: 'Saved partial reply' }],
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await stream.result()).content).toHaveLength(1);
  });
});
