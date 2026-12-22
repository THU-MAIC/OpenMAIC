/**
 * Tests for the promoted stream-fn adapter — `toModelMessages` conversion.
 */
import { describe, it, expect } from 'vitest';
import {
  toModelMessages,
  createPartMapper,
  createCallLlmStreamFn,
} from '@/lib/agent/runtime/stream-fn';
import { getModel } from '@/lib/ai/providers';
import { withRequestStateTail } from '@/lib/agent/runtime/request-state-tail';
import type { ToolCallProviderMetadata } from '@/lib/agent/runtime/provider-metadata';
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Message as PiMessage,
  ToolCall,
} from '@earendil-works/pi-ai';

function emptyPartial(): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'unknown' as never,
    provider: 'unknown' as never,
    model: 'test',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 0,
  };
}

describe('createPartMapper — reasoning/thinking channel', () => {
  it('closes each card with its own public topic before emitting any answer text', () => {
    const partial = emptyPartial();
    const closed: unknown[] = [];
    const spoken: string[] = [];
    const mapper = createPartMapper(
      partial,
      (event) => {
        if (event.type === 'thinking_end')
          closed.push(structuredClone(partial.content[event.contentIndex]));
        if (event.type === 'text_delta') spoken.push(event.delta);
      },
      { headlineLocale: 'zh-CN' },
    );
    for (const topic of ['空列表的平均值', '保留原次序']) {
      mapper.handle({ type: 'reasoning-delta', text: 'Sample' });
      mapper.handle({ type: 'reasoning-end' });
      const before = closed.length;
      mapper.handle({ type: 'text-delta', text: '[[to' });
      mapper.handle({ type: 'text-delta', text: 'pic:' + topic + ']' });
      expect(closed).toHaveLength(before);
      mapper.handle({ type: 'text-delta', text: ']' });
      expect(closed.at(-1)).toMatchObject({
        headline: { text: topic, locale: 'zh-CN' },
        headlineEndedAt: expect.any(Number),
      });
      mapper.handle({ type: 'text-delta', text: '正文。' });
    }
    mapper.finalize();
    expect(spoken).toEqual(['正文。', '正文。']);
  });

  it.each([
    { chunks: ['A plain answer.'], body: 'A plain answer.' },
    { chunks: ['[[topic:中文]]', 'Answer'], body: 'Answer' },
    { chunks: ['[[topic:' + 'x'.repeat(150), 'hidden tail]', ']    code'], body: '    code' },
    { chunks: ['[[topic:rows[ids[', 'x'.repeat(150), ']] discarded]]Answer'], body: 'Answer' },
    { chunks: ['[[topic:Read items[0]]', 'Answer'], body: 'Answer' },
    { chunks: ['[[topic:unfinished'], body: '' },
    { chunks: ['[[topic:broken\nAnswer'], body: 'Answer' },
  ])('preserves the reply when a topic is absent or invalid: $body', ({ chunks, body }) => {
    const partial = emptyPartial();
    const mapper = createPartMapper(partial, () => {}, { headlineLocale: 'en-US' });
    mapper.handle({ type: 'reasoning-delta', text: 'Sample' });
    for (const text of chunks) mapper.handle({ type: 'text-delta', text });
    mapper.finalize();
    expect(partial.content[0]).not.toHaveProperty('headline');
    expect(
      partial.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
    ).toBe(body);
  });

  it.each(['读取 tasks[0]', '比较 index[ids[0]] 对应元素', '检查 [[1], [2]]'])(
    'keeps bracketed code in the topic at every chunk boundary: %s',
    (title) => {
      const header = `[[topic:${title}]]`;
      const text = '[查看文件](#pbl-file=main.py)';
      for (let split = 1; split <= header.length; split++) {
        const partial = emptyPartial();
        const deltas: string[] = [];
        const mapper = createPartMapper(
          partial,
          (event) => {
            if (event.type === 'text_delta') deltas.push(event.delta);
          },
          { headlineLocale: 'zh-CN' },
        );
        mapper.handle({ type: 'reasoning-delta', text: 'Sample' });
        mapper.handle({ type: 'text-delta', text: header.slice(0, split) });
        mapper.handle({ type: 'text-delta', text: header.slice(split) + text });
        mapper.finalize();
        expect(partial.content[0]).toMatchObject({ headline: { text: title } });
        expect(deltas.join('')).toBe(text);
      }
    },
  );

  it('binds the topic to the last metadata-only reasoning item and preserves provider replay', () => {
    const partial = emptyPartial();
    const closed: unknown[] = [];
    const mapper = createPartMapper(
      partial,
      (event) => {
        if (event.type === 'thinking_end')
          closed.push(structuredClone(partial.content[event.contentIndex]));
      },
      { keepReasoningMetadata: true, headlineLocale: 'en-US' },
    );
    const providerMetadata = { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'opaque' } };
    mapper.handle({ type: 'reasoning-delta', text: 'First' });
    mapper.handle({ type: 'reasoning-end' });
    mapper.handle({ type: 'reasoning-start' });
    mapper.handle({ type: 'reasoning-end', providerMetadata });
    mapper.handle({ type: 'text-delta', text: '[[topic:Compare' });
    mapper.handle({ type: 'text-delta', text: ' inputs]]Answer' });
    mapper.finalize();
    expect(closed).toHaveLength(2);
    expect(closed[0]).not.toHaveProperty('headline');
    expect(closed[1]).toMatchObject({
      thinking: '',
      providerMetadata,
      headlineEndedAt: expect.any(Number),
      headline: { text: 'Compare inputs', locale: 'en-US' },
    });
    expect(
      toModelMessages([partial], { includeReasoning: true, headlineLocale: 'en-US' }),
    ).toMatchObject([
      {
        content: [
          { type: 'reasoning', text: 'First' },
          { type: 'reasoning', text: '', providerOptions: providerMetadata },
          { type: 'text', text: '[[topic:Compare inputs]]' },
          { type: 'text', text: 'Answer' },
        ],
      },
    ]);
    expect(toModelMessages([partial])).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
    ]);
  });

  it('finishes a tool-only card without borrowing a later title', () => {
    const partial = emptyPartial();
    const mapper = createPartMapper(partial, () => {}, { headlineLocale: 'en-US' });
    mapper.handle({ type: 'reasoning-delta', text: 'Sample' });
    mapper.handle({ type: 'tool-call', toolCallId: 'ex', toolName: 'example', input: {} });
    mapper.finalize();
    expect(partial.content).toMatchObject([
      { type: 'thinking', headlineEndedAt: expect.any(Number) },
      { type: 'toolCall' },
    ]);
    expect(partial.content[0]).not.toHaveProperty('headline');
  });

  it('leaves an encrypted item without a public topic empty across a tool boundary', () => {
    const partial = emptyPartial();
    const mapper = createPartMapper(partial, () => {}, {
      keepReasoningMetadata: true,
      headlineLocale: 'en-US',
    });
    const providerMetadata = { openai: { itemId: 'rs_2', reasoningEncryptedContent: 'opaque' } };
    mapper.handle({ type: 'reasoning-start' });
    mapper.handle({ type: 'reasoning-end', providerMetadata });
    mapper.handle({ type: 'tool-call', toolCallId: 'ex', toolName: 'example', input: {} });
    mapper.finalize();
    expect(partial.content).toMatchObject([
      { type: 'thinking', thinking: '', providerMetadata, headlineEndedAt: expect.any(Number) },
      { type: 'toolCall' },
    ]);
    expect(partial.content[0]).not.toHaveProperty('headline');
  });

  it('maps reasoning-delta parts to thinking_start + thinking_delta and accumulates a thinking content block', () => {
    const partial = emptyPartial();
    const events: AssistantMessageEvent[] = [];
    const mapper = createPartMapper(partial, (e) => events.push(e));

    mapper.handle({ type: 'reasoning-start' });
    mapper.handle({ type: 'reasoning-delta', text: 'We ' });
    mapper.handle({ type: 'reasoning-delta', text: 'think' });

    const types = events.map((e) => e.type);
    expect(types).toEqual(['thinking_start', 'thinking_delta', 'thinking_delta']);
    expect(partial.content).toHaveLength(1);
    expect(partial.content[0]).toEqual({ type: 'thinking', thinking: 'We think' });
  });

  it('replays a reasoning item with encrypted content even without a visible summary', () => {
    const partial = emptyPartial();
    const mapper = createPartMapper(partial, () => {}, { keepReasoningMetadata: true });
    const providerMetadata = { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'opaque' } };
    mapper.handle({ type: 'reasoning-start' });
    mapper.handle({ type: 'reasoning-end', providerMetadata });
    expect(toModelMessages([partial], { includeReasoning: true })).toMatchObject([
      {
        content: [{ type: 'reasoning', text: '', providerOptions: providerMetadata }],
      },
    ]);
  });

  it('adds no block for reasoning metadata a model will not replay', () => {
    const partial = emptyPartial();
    const mapper = createPartMapper(partial, () => {});
    mapper.handle({
      type: 'reasoning-end',
      providerMetadata: { openai: { itemId: 'rs_1', reasoningEncryptedContent: null } },
    });
    expect(partial.content).toEqual([]);
  });

  it('emits thinking_end with the full reasoning when the reasoning part ends', () => {
    const partial = emptyPartial();
    const events: AssistantMessageEvent[] = [];
    const mapper = createPartMapper(partial, (e) => events.push(e));

    mapper.handle({ type: 'reasoning-delta', text: 'done' });
    mapper.handle({ type: 'reasoning-end' });

    const end = events.find((e) => e.type === 'thinking_end') as Extract<
      AssistantMessageEvent,
      { type: 'thinking_end' }
    >;
    expect(end).toBeDefined();
    expect(end.content).toBe('done');
  });

  it('keeps thinking and text as separate content blocks, thinking first', () => {
    const partial = emptyPartial();
    const events: AssistantMessageEvent[] = [];
    const mapper = createPartMapper(partial, (e) => events.push(e));

    mapper.handle({ type: 'reasoning-delta', text: 'reasoning' });
    mapper.handle({ type: 'reasoning-end' });
    mapper.handle({ type: 'text-delta', text: 'answer' });
    mapper.finalize();

    expect(partial.content).toEqual([
      { type: 'thinking', thinking: 'reasoning' },
      { type: 'text', text: 'answer' },
    ]);
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      'thinking_start',
      'thinking_delta',
      'thinking_end',
      'text_start',
      'text_delta',
      'text_end',
    ]);
  });

  it('finalize closes an unterminated thinking block', () => {
    const partial = emptyPartial();
    const events: AssistantMessageEvent[] = [];
    const mapper = createPartMapper(partial, (e) => events.push(e));
    mapper.handle({ type: 'reasoning-delta', text: 'x' });
    mapper.finalize();
    expect(events.some((e) => e.type === 'thinking_end')).toBe(true);
  });

  it('opens a SECOND thinking block when reasoning resumes after it ended (same turn)', () => {
    const partial = emptyPartial();
    const events: AssistantMessageEvent[] = [];
    const mapper = createPartMapper(partial, (e) => events.push(e));

    mapper.handle({ type: 'reasoning-delta', text: 'first' });
    mapper.handle({ type: 'reasoning-end' });
    mapper.handle({ type: 'text-delta', text: 'answer' });
    mapper.handle({ type: 'reasoning-delta', text: 'second' });
    mapper.handle({ type: 'reasoning-end' });
    mapper.finalize();

    // Two distinct thinking blocks, not one merged block.
    const thinking = partial.content.filter((c) => (c as { type: string }).type === 'thinking');
    expect(thinking).toEqual([
      { type: 'thinking', thinking: 'first' },
      { type: 'thinking', thinking: 'second' },
    ]);
    expect(events.filter((e) => e.type === 'thinking_start')).toHaveLength(2);
    expect(events.filter((e) => e.type === 'thinking_end')).toHaveLength(2);
  });

  it('preserves order for a reasoning→text→reasoning→text interleave in one turn', () => {
    const partial = emptyPartial();
    const events: AssistantMessageEvent[] = [];
    const mapper = createPartMapper(partial, (e) => events.push(e));

    mapper.handle({ type: 'reasoning-delta', text: 'r1' });
    mapper.handle({ type: 'reasoning-end' });
    mapper.handle({ type: 'text-delta', text: 't1' });
    mapper.handle({ type: 'reasoning-delta', text: 'r2' });
    mapper.handle({ type: 'reasoning-end' });
    mapper.handle({ type: 'text-delta', text: 't2' });
    mapper.finalize();

    // Stream order must be preserved as four distinct blocks — t2 must NOT be
    // merged back into the first text block.
    expect(partial.content).toEqual([
      { type: 'thinking', thinking: 'r1' },
      { type: 'text', text: 't1' },
      { type: 'thinking', thinking: 'r2' },
      { type: 'text', text: 't2' },
    ]);
  });

  it('ignores empty reasoning deltas (no thinking block created)', () => {
    const partial = emptyPartial();
    const events: AssistantMessageEvent[] = [];
    const mapper = createPartMapper(partial, (e) => events.push(e));
    mapper.handle({ type: 'reasoning-delta', text: '' });
    expect(events).toHaveLength(0);
    expect(partial.content).toHaveLength(0);
  });
});

describe('toModelMessages', () => {
  it('preserves assistant thinking as an AI SDK reasoning part', () => {
    const messages: PiMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'keep this reasoning' },
          { type: 'text', text: 'answer' },
        ],
        api: 'unknown' as never,
        provider: 'unknown' as never,
        model: 'test',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: 0,
      },
    ];

    const result = toModelMessages(messages, { includeReasoning: true });
    expect((result[0] as { content: unknown }).content).toEqual([
      { type: 'reasoning', text: 'keep this reasoning' },
      { type: 'text', text: 'answer' },
    ]);
  });

  it('converts assistant toolCall with providerMetadata to tool-call part with providerOptions', () => {
    const toolCallWithMeta: ToolCall & { providerMetadata?: ToolCallProviderMetadata } = {
      type: 'toolCall',
      id: 'call-1',
      name: 'myTool',
      arguments: { x: 1 },
      providerMetadata: { google: { thoughtSignature: 's' } },
    };

    const messages: PiMessage[] = [
      {
        role: 'assistant',
        content: [toolCallWithMeta],
        api: 'unknown' as never,
        provider: 'unknown' as never,
        model: 'test',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: 0,
      },
    ];

    const result = toModelMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('assistant');
    const parts = (result[0] as { content: Array<Record<string, unknown>> }).content;
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe('tool-call');
    expect(parts[0].toolCallId).toBe('call-1');
    expect(parts[0].toolName).toBe('myTool');
    expect(parts[0].providerOptions).toEqual({ google: { thoughtSignature: 's' } });
  });

  it('converts toolResult message to AI SDK tool role message', () => {
    const messages: PiMessage[] = [
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'myTool',
        content: [{ type: 'text', text: 'result text' }],
        isError: false,
        timestamp: 0,
      },
    ];

    const result = toModelMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('tool');
    const content = (result[0] as { content: Array<Record<string, unknown>> }).content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('tool-result');
    expect(content[0].toolCallId).toBe('call-1');
    expect(content[0].toolName).toBe('myTool');
    expect(content[0].output).toEqual({ type: 'text', value: 'result text' });
  });

  it('encodes failed toolResult content as AI SDK error-text', () => {
    const messages: PiMessage[] = [
      {
        role: 'toolResult',
        toolCallId: 'call-error',
        toolName: 'myTool',
        content: [{ type: 'text', text: 'failure detail' }],
        isError: true,
        timestamp: 0,
      },
    ];

    const result = toModelMessages(messages);
    const content = (result[0] as { content: Array<Record<string, unknown>> }).content;

    expect(content[0].output).toEqual({ type: 'error-text', value: 'failure detail' });
  });
});

describe('createCallLlmStreamFn — reasoning round-trip on the driver wire', () => {
  function sseBody(chunks: unknown[]): Response {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  }

  function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
    return {
      id: 'chatcmpl-driver',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'deepseek-v4-pro',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
  }

  function priorTurnMessages(): PiMessage[] {
    return [
      {
        role: 'user',
        content: [{ type: 'text', text: 'find it' }],
        timestamp: 0,
      },
      {
        ...emptyPartial(),
        content: [
          { type: 'thinking', thinking: 'use the lookup tool' },
          { type: 'toolCall', id: 'call-1', name: 'lookup', arguments: {} },
        ],
      } as PiMessage,
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'lookup',
        content: [{ type: 'text', text: '{"found":true}' }],
        isError: false,
        timestamp: 0,
      } as PiMessage,
    ];
  }

  function emptyThinkingTurnMessages(): PiMessage[] {
    return [
      {
        role: 'user',
        content: [{ type: 'text', text: 'find it' }],
        timestamp: 0,
      },
      {
        ...emptyPartial(),
        content: [
          { type: 'thinking', thinking: '' },
          { type: 'toolCall', id: 'call-1', name: 'lookup', arguments: {} },
        ],
      } as PiMessage,
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'lookup',
        content: [{ type: 'text', text: '{"found":true}' }],
        isError: false,
        timestamp: 0,
      } as PiMessage,
    ];
  }

  async function driveDeepseekTurn(
    thinkingConfig?: { enabled?: boolean },
    messages: PiMessage[] = priorTurnMessages(),
    headlineLocale?: string,
    chunks = [chunk({ content: 'done' }), chunk({}, 'stop')],
  ) {
    const requestBodies: Array<Record<string, unknown>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseBody(chunks);
    }) as typeof globalThis.fetch;

    try {
      const { model } = getModel({
        providerId: 'deepseek',
        modelId: 'deepseek-v4-pro',
        apiKey: 'sk-test',
      });
      const streamFn = createCallLlmStreamFn({
        languageModel: model,
        thinkingConfig,
        headlineLocale,
        omitMaxOutputTokens: true,
      });
      const stream = streamFn(
        { id: 'maic-connector' } as never,
        withRequestStateTail({ systemPrompt: 'sys', messages }, 'Sample host state.'),
        undefined,
      );
      let final: AssistantMessage | undefined;
      for await (const event of stream as AsyncIterable<AssistantMessageEvent>)
        if (event.type === 'done') final = event.message;
      return { requestBodies, final };
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it('carries the prior thinking block as reasoning_content when thinking is on', async () => {
    const { requestBodies } = await driveDeepseekTurn({ enabled: true });

    expect(requestBodies).toHaveLength(1);
    const assistant = (requestBodies[0]?.messages as Array<Record<string, unknown>>).find(
      (message) => message.role === 'assistant',
    );
    expect(assistant?.reasoning_content).toBe('use the lookup tool');
  });

  it('handles actual thinking blocks even when a teaching call requests a direct reply', async () => {
    for (const enabled of [true, false]) {
      const { requestBodies, final } = await driveDeepseekTurn(
        { enabled },
        priorTurnMessages(),
        'en-US',
        [
          chunk({ reasoning_content: 'Sample' }),
          chunk({ content: '[[topic:Default names]]Hello!' }),
          chunk({}, 'stop'),
        ],
      );
      expect(requestBodies).toHaveLength(1);
      const wire = requestBodies[0]!.messages as { role: string; content: string }[];
      expect(wire.at(-1)?.content).toContain('[[topic:TITLE]]');
      expect(wire.at(-1)?.content).toContain('en-US');
      expect(final?.content).toMatchObject([
        { type: 'thinking', headline: { text: 'Default names', locale: 'en-US' } },
        { type: 'text', text: 'Hello!' },
      ]);
    }
  });

  it('restores the public topic before speech and tools on the next teaching pass', async () => {
    const messages = priorTurnMessages();
    const preceding = messages[1] as AssistantMessage;
    Object.assign(preceding.content[0]!, { headline: { text: 'Input shape', locale: 'en-US' } });
    preceding.content.splice(1, 0, { type: 'text', text: 'Compare these inputs.' });
    const { requestBodies, final } = await driveDeepseekTurn(
      { enabled: false },
      messages,
      'en-US',
      [
        chunk({ reasoning_content: 'Sample' }),
        chunk({ content: '[[topic:Output shape]]Now compare their outputs.' }),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call-2',
              type: 'function',
              function: { name: 'lookup', arguments: '{}' },
            },
          ],
        }),
        chunk({}, 'tool_calls'),
      ],
    );
    const wire = requestBodies[0]!.messages as { role: string; content: string }[];
    const history = wire.find((m) => m.role === 'assistant');
    expect(history?.content).toMatch(/\[\[topic:Input shape\]\]\s*Compare these inputs\./);
    expect(history).not.toHaveProperty('reasoning_content');
    expect(wire.at(-1)?.content).toContain('full speech, then native tools');
    expect(wire.at(-1)?.content).not.toContain('A direct reply with no thinking block');
    expect(wire[0]!.content).not.toContain('A direct reply with no thinking block');
    expect(final?.content).toMatchObject([
      { type: 'thinking', headline: { text: 'Output shape', locale: 'en-US' } },
      { type: 'text', text: 'Now compare their outputs.' },
      { type: 'toolCall', id: 'call-2' },
    ]);
    const nextTurn = [...messages, messages[0]!];
    for (const view of [
      toModelMessages(messages),
      toModelMessages(messages, { headlineLocale: 'zh-CN' }),
      toModelMessages(nextTurn, { headlineLocale: 'en-US' }),
    ])
      expect(JSON.stringify(view)).not.toContain('[[topic:');
  });

  it('requests a separate topic after a tool and passes untitled speech through without retrying', async () => {
    const messages = priorTurnMessages();
    const preceding = messages[1] as AssistantMessage;
    Object.assign(preceding.content[0]!, { headline: { text: 'Input shape', locale: 'en-US' } });
    preceding.content.splice(1, 0, { type: 'text', text: 'Compare these inputs.' });
    const { requestBodies, final } = await driveDeepseekTurn({ enabled: true }, messages, 'en-US', [
      chunk({ reasoning_content: 'Check the result.' }),
      chunk({ content: 'The' }),
      chunk({ content: ' second input is longer.' }),
      chunk({}, 'stop'),
    ]);
    expect(requestBodies).toHaveLength(1);
    const wire = requestBodies[0]!.messages as { role: string; content: string }[];
    expect(wire.at(-2)?.role).toBe('tool');
    expect(wire.at(-1)?.content).toContain('The previous topic covers only the earlier step');
    expect(wire.at(-1)?.content).toContain('[[topic:TITLE]]');
    expect(wire[0]!.content).not.toContain('The previous topic');
    expect(final?.content).toMatchObject([
      { type: 'thinking', thinking: 'Check the result.', headlineEndedAt: expect.any(Number) },
      { type: 'text', text: 'The second input is longer.' },
    ]);
    expect(final?.content[0]).not.toHaveProperty('headline');
  });

  it('strips the private marker instead of shipping it on a disabled turn', async () => {
    const { requestBodies } = await driveDeepseekTurn({ enabled: false });

    expect(requestBodies).toHaveLength(1);
    const assistant = (requestBodies[0]?.messages as Array<Record<string, unknown>>).find(
      (message) => message.role === 'assistant',
    );
    expect(assistant?.reasoning_content).toBeUndefined();
    expect(String(assistant?.content ?? '')).not.toContain('openmaic:kimi-reasoning');
  });

  it('round-trips an empty prior thinking block as an empty field without the marker', async () => {
    const { requestBodies } = await driveDeepseekTurn(
      { enabled: true },
      emptyThinkingTurnMessages(),
    );

    expect(requestBodies).toHaveLength(1);
    const assistant = (requestBodies[0]?.messages as Array<Record<string, unknown>>).find(
      (message) => message.role === 'assistant',
    );
    expect(assistant?.reasoning_content).toBe('');
    expect(String(assistant?.content ?? '')).not.toContain('openmaic:kimi-reasoning');
  });

  it('drops an empty prior thinking block without a trace on a disabled turn', async () => {
    const { requestBodies } = await driveDeepseekTurn(
      { enabled: false },
      emptyThinkingTurnMessages(),
    );

    expect(requestBodies).toHaveLength(1);
    const assistant = (requestBodies[0]?.messages as Array<Record<string, unknown>>).find(
      (message) => message.role === 'assistant',
    );
    expect(assistant?.reasoning_content).toBeUndefined();
    expect(String(assistant?.content ?? '')).not.toContain('openmaic:kimi-reasoning');
  });
});
