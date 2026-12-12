import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ streamLLM: vi.fn() }));

vi.mock('@/lib/ai/llm', () => ({ streamLLM: mocks.streamLLM }));

import { buildAgent, type BuildAgentOptions } from '@/lib/agent/runtime/build-agent';
import {
  getAgentStepKey,
  getAgentToolAttemptKey,
  type AgentLifecycleEvent,
  type AgentStepKey,
  type AgentToolAttemptKey,
  type AgentToolEvent,
} from '@/lib/agent/runtime/tool-observer';
import { createCallLlmStreamFn, hasLengthToolCallProvenance } from '@/lib/agent/runtime/stream-fn';

const ZERO_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
};

function finish(finishReason: string) {
  return { type: 'finish', finishReason, totalUsage: ZERO_USAGE };
}

function toolCall(args: unknown = { value: 1 }) {
  return {
    type: 'tool-call',
    toolCallId: 'call-1',
    toolName: 'demo',
    input: args,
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

function useResponses(responses: Array<Array<Record<string, unknown>>>) {
  mocks.streamLLM.mockImplementation(() => {
    const parts = responses.shift();
    return resultFrom(
      parts ?? [{ type: 'text-delta', text: 'unexpected transport' }, finish('stop')],
    );
  });
}

function userMessage(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() };
}

function makeTool(
  execute: AgentTool<typeof DemoParams>['execute'] = async () => ({
    content: [{ type: 'text', text: 'ok' }],
    details: { source: 'tool' },
  }),
): AgentTool<typeof DemoParams> {
  return {
    name: 'demo',
    label: 'Demo',
    description: 'Test tool',
    parameters: DemoParams,
    execute,
  };
}

const DemoParams = Type.Object({ value: Type.Number() });

function makeAgent(options: {
  tool?: AgentTool<typeof DemoParams>;
  afterToolCall?: Parameters<typeof buildAgent>[0]['afterToolCall'];
  allowedToolNames?: ReadonlySet<string>;
  toolObserver?: BuildAgentOptions['toolObserver'];
  transformContext?: BuildAgentOptions['transformContext'];
  convertToLlm?: BuildAgentOptions['convertToLlm'];
}) {
  return buildAgent({
    streamFn: createCallLlmStreamFn({ languageModel: {} as never }),
    systemPrompt: 'system',
    tools: [options.tool ?? makeTool()],
    allowedToolNames: options.allowedToolNames ?? new Set(['demo']),
    afterToolCall: options.afterToolCall,
    toolObserver: options.toolObserver,
    transformContext: options.transformContext,
    convertToLlm: options.convertToLlm,
  });
}

function transportMessages(index: number) {
  const params = mocks.streamLLM.mock.calls[index]?.[0] as { messages?: unknown[] } | undefined;
  return params?.messages ?? [];
}

function toolOutputType(index: number): unknown {
  const toolMessage = transportMessages(index).find(
    (message) => (message as { role?: string }).role === 'tool',
  ) as { content?: Array<{ output?: { type?: string } }> } | undefined;
  return toolMessage?.content?.[0]?.output?.type;
}

describe('buildAgent shared transport lifecycle', () => {
  beforeEach(() => mocks.streamLLM.mockReset());

  it('blocks a call whose arguments were not valid JSON even when all params are optional', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'must not run' }],
      details: {},
    }));
    const optionalTool = {
      ...makeTool(execute),
      parameters: Type.Object({ value: Type.Optional(Type.Number()) }),
    } as unknown as AgentTool<typeof DemoParams>;
    useResponses([
      [toolCall('{"value": 1, "note": "unescaped "quote""}'), finish('tool-calls')],
      [{ type: 'text-delta', text: 'complete' }, finish('stop')],
    ]);
    const agent = makeAgent({ tool: optionalTool });

    await agent.prompt('start');

    expect(execute).not.toHaveBeenCalled();
    const toolMessage = transportMessages(1).find(
      (message) => (message as { role?: string }).role === 'tool',
    ) as { content: Array<{ output: { type: string; value: string } }> };
    expect(toolMessage.content[0]!.output.type).toBe('error-text');
    expect(toolMessage.content[0]!.output.value).toContain('Tool arguments were not valid JSON');
    // The replayed call is a plain object without the diagnosis key.
    const assistant = transportMessages(1).find(
      (message) => (message as { role?: string }).role === 'assistant',
    ) as { content: Array<{ type: string; input?: unknown }> };
    expect(assistant.content.find((part) => part.type === 'tool-call')?.input).toEqual({});
  });

  it('executes an ordinary toolUse once and continues through the same Agent loop', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'tool success' }],
      details: { source: 'tool' },
    }));
    useResponses([
      [toolCall(), finish('tool-calls')],
      [{ type: 'text-delta', text: 'complete' }, finish('stop')],
    ]);
    const agent = makeAgent({ tool: makeTool(execute) });

    await agent.prompt('start');

    expect(execute).toHaveBeenCalledTimes(1);
    expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
    expect(toolOutputType(1)).toBe('text');
  });

  it('shares one step key across context preparation, transport and each tool in the batch', async () => {
    const steps: (AgentStepKey | undefined)[] = [];
    const transforms: (AgentStepKey | undefined)[] = [];
    const attempts: (AgentToolAttemptKey | undefined)[] = [];
    const events: (AgentToolEvent | AgentLifecycleEvent)[] = [];
    const createRunId = vi.fn(() => 'second-run');
    const responses = [
      [toolCall(), toolCall(), finish('tool-calls')],
      [{ type: 'text-delta', text: 'complete' }, finish('stop')],
      [finish('stop')],
    ];
    mocks.streamLLM.mockImplementation(() => {
      steps.push(getAgentStepKey());
      return resultFrom(responses.shift()!);
    });
    const agent = makeAgent({
      tool: makeTool(async () => {
        await Promise.resolve();
        attempts.push(getAgentToolAttemptKey());
        return { content: [{ type: 'text', text: 'ok' }], details: { source: 'tool' } };
      }),
      transformContext: async (messages, _signal, stepKey) => {
        await Promise.resolve();
        expect(getAgentStepKey()).toEqual(stepKey);
        transforms.push(stepKey);
        return messages;
      },
      toolObserver: {
        identity: { actor: 'director' },
        runId: 'first-run',
        createRunId,
        onEvent: (event) => {
          events.push(event);
        },
        onLifecycleEvent: (event) => {
          events.push(event);
        },
      },
    });

    await agent.prompt('start');

    const key = { runId: 'first-run', stepSeq: 1 };
    const followUpStep = { runId: 'first-run', stepSeq: 2 };
    expect(steps).toEqual([key, followUpStep]);
    expect(transforms).toEqual(steps);
    expect(events).toMatchObject([
      { type: 'run_start', actor: 'director', runId: 'first-run', startedAt: expect.any(Number) },
      { type: 'step_end', stepKey: key, stopReason: 'toolUse', toolCallCount: 2, localOnly: false },
      {
        type: 'tool_start',
        actor: 'director',
        stepKey: key,
        toolCallId: 'call-1',
        attemptSeq: 1,
        args: { value: 1 },
      },
      {
        type: 'tool_end',
        stepKey: key,
        toolCallId: 'call-1',
        attemptSeq: 1,
        outcome: 'ok',
        result: { content: [{ type: 'text', text: 'ok' }], details: { source: 'tool' } },
      },
      { type: 'tool_start', stepKey: key, toolCallId: 'call-1', attemptSeq: 2 },
      { type: 'tool_end', stepKey: key, toolCallId: 'call-1', attemptSeq: 2, outcome: 'ok' },
      {
        type: 'step_end',
        stepKey: followUpStep,
        stopReason: 'stop',
        toolCallCount: 0,
        localOnly: false,
      },
      {
        type: 'run_end',
        actor: 'director',
        runId: 'first-run',
        outcome: 'completed',
        stepCount: 2,
      },
    ]);
    expect(attempts).toEqual(
      [1, 2].map((attemptSeq) => ({ ...key, toolCallId: 'call-1', attemptSeq, toolName: 'demo' })),
    );
    expect(attempts.every(Object.isFrozen)).toBe(true);
    expect(getAgentStepKey()).toBeUndefined();
    expect(getAgentToolAttemptKey()).toBeUndefined();
    expect(createRunId).not.toHaveBeenCalled();

    events.length = 0;
    agent.followUp(userMessage('next cycle'));
    await agent.continue();

    expect(createRunId).toHaveBeenCalledOnce();
    expect(events).toMatchObject([
      { type: 'run_start', runId: 'second-run' },
      { type: 'step_end', stepKey: { runId: 'second-run', stepSeq: 1 } },
      { type: 'run_end', runId: 'second-run', outcome: 'completed', stepCount: 1 },
    ]);
  });

  it('links nested runs and restores the enclosing tool context', async () => {
    useResponses([
      [toolCall(), finish('tool-calls')],
      [toolCall(), finish('tool-calls')],
      [finish('stop')],
      [finish('stop')],
    ]);
    const events: AgentLifecycleEvent[] = [];
    const contexts: [AgentStepKey | undefined, AgentToolAttemptKey | undefined][] = [];
    const onLifecycleEvent = (event: AgentLifecycleEvent) => {
      events.push(event);
    };
    const captureContext = () => contexts.push([getAgentStepKey(), getAgentToolAttemptKey()]);
    const parent = makeAgent({
      toolObserver: { identity: { actor: 'director' }, runId: 'parent', onLifecycleEvent },
      tool: makeTool(async () => {
        const parentAttempt = getAgentToolAttemptKey();
        captureContext();
        const child = makeAgent({
          toolObserver: {
            identity: { actor: 'child', agentId: 'teacher', messageId: 'message' },
            runId: 'child',
            parentAttempt,
            onLifecycleEvent,
          },
          tool: makeTool(async () => {
            await Promise.resolve();
            captureContext();
            return { content: [], details: {} };
          }),
        });
        await child.prompt('child input');
        captureContext();
        return { content: [], details: {} };
      }),
    });

    await parent.prompt('parent input');

    const parentStep = { runId: 'parent', stepSeq: 1 };
    const childStep = { runId: 'child', stepSeq: 1 };
    const attempt = { toolCallId: 'call-1', attemptSeq: 1, toolName: 'demo' };
    const parentAttempt = { ...parentStep, ...attempt };
    expect(contexts).toEqual([
      [parentStep, parentAttempt],
      [childStep, { ...childStep, ...attempt }],
      [parentStep, parentAttempt],
    ]);
    expect(getAgentToolAttemptKey()).toBeUndefined();
    expect(events).toMatchObject([
      { type: 'run_start', runId: 'parent' },
      { type: 'step_end', stepKey: parentStep },
      { type: 'run_start', runId: 'child', actor: 'child', parentAttempt },
      { type: 'step_end', stepKey: childStep },
      { type: 'step_end', stepKey: { runId: 'child', stepSeq: 2 } },
      { type: 'run_end', runId: 'child', actor: 'child', parentAttempt },
      { type: 'step_end', stepKey: { runId: 'parent', stepSeq: 2 } },
      { type: 'run_end', runId: 'parent' },
    ]);
  });

  it('reports an interrupted attempt only through the lifecycle observer', async () => {
    useResponses([[toolCall(), finish('tool-calls')]]);
    const entered = Promise.withResolvers<void>();
    const onEvent = vi.fn();
    const onLifecycleEvent = vi.fn();
    const agent = makeAgent({
      tool: makeTool(async () => {
        entered.resolve();
        return new Promise(() => {});
      }),
      toolObserver: {
        identity: { actor: 'director' },
        runId: 'cancelled',
        onEvent,
        onLifecycleEvent,
      },
    });

    const prompting = agent.prompt('start');
    await entered.promise;
    agent.abort();
    await prompting;

    expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(['tool_start']);
    expect(onLifecycleEvent.mock.calls.map(([event]) => event)).toContainEqual({
      type: 'tool_aborted',
      stepKey: { runId: 'cancelled', stepSeq: 1 },
      toolCallId: 'call-1',
      attemptSeq: 1,
      toolName: 'demo',
      durationMs: expect.any(Number),
      endedAt: expect.any(Number),
    });
    expect(onLifecycleEvent.mock.lastCall?.[0]).toMatchObject({
      type: 'run_end',
      outcome: 'aborted',
    });
  });

  it('reports an unsettled tool attempt when Pi ends the run early', async () => {
    useResponses([[toolCall(), finish('tool-calls')]]);
    const onLifecycleEvent = vi.fn();
    const tool = makeTool(vi.fn());
    const agent = makeAgent({
      tool,
      toolObserver: { identity: { actor: 'director' }, runId: 'failed', onLifecycleEvent },
    });
    agent.subscribe((event) => {
      if (event.type === 'tool_execution_start') throw new Error('Pi listener failed');
    });

    await agent.prompt('start');

    expect(tool.execute).not.toHaveBeenCalled();
    expect(onLifecycleEvent.mock.calls.map(([event]) => event)).toMatchObject([
      { type: 'run_start', runId: 'failed' },
      { type: 'step_end', stepKey: { runId: 'failed', stepSeq: 1 } },
      { type: 'tool_aborted', toolCallId: 'call-1', attemptSeq: 1, toolName: 'demo' },
      { type: 'run_end', outcome: 'error', errorMessage: 'Pi listener failed', stepCount: 1 },
    ]);
  });

  it.each([false, true])(
    'observes local failures with a context transform enabled %s',
    async (transform) => {
      const onLifecycleEvent = vi.fn();
      const agent = makeAgent({
        transformContext: transform ? async (messages) => messages : undefined,
        convertToLlm: () => {
          throw new Error('local failure');
        },
        toolObserver: { identity: { actor: 'director' }, runId: 'local', onLifecycleEvent },
      });

      await agent.prompt('start');

      expect(mocks.streamLLM).not.toHaveBeenCalled();
      expect(onLifecycleEvent.mock.calls.map(([event]) => event)).toMatchObject([
        { type: 'run_start', runId: 'local' },
        {
          type: 'step_end',
          stepKey: { runId: 'local', stepSeq: 1 },
          localOnly: true,
          toolCallCount: 0,
          stopReason: 'error',
          errorMessage: 'local failure',
        },
        { type: 'run_end', runId: 'local', outcome: 'error', stepCount: 1 },
      ]);
    },
  );

  it('isolates lifecycle observer mutations, throws and rejected promises', async () => {
    useResponses([[{ type: 'text-delta', text: 'private assistant text' }, finish('stop')]]);
    const onLifecycleEvent = vi.fn((event: AgentLifecycleEvent) => {
      if (event.type === 'run_start') {
        event.runId = 'mutated';
        throw new Error('observer failed');
      }
      if (event.type === 'step_end') {
        Object.assign(event.stepKey, { runId: 'mutated' });
        return Promise.reject(new Error('observer failed'));
      }
    });
    const identity = { actor: 'director' as const, extra: 'private identity data' };
    const agent = makeAgent({ toolObserver: { identity, runId: 'original', onLifecycleEvent } });

    await agent.prompt('private input');

    expect(onLifecycleEvent.mock.lastCall?.[0]).toMatchObject({
      type: 'run_end',
      runId: 'original',
      outcome: 'completed',
    });
    expect(JSON.stringify(onLifecycleEvent.mock.calls)).not.toContain('private');
  });

  it.each([
    {
      name: 'schema rejection',
      args: { value: 'not a number' },
      allowed: true,
      settlement: 'tool_end',
    },
    { name: 'allowlist rejection', args: { value: 1 }, allowed: false, settlement: 'tool_blocked' },
  ])('observes $name without executing the tool', async ({ args, allowed, settlement }) => {
    const onEvent = vi.fn();
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    useResponses([[toolCall(args), finish('tool-calls')], [finish('stop')]]);
    const agent = makeAgent({
      tool: makeTool(execute),
      allowedToolNames: new Set(allowed ? ['demo'] : []),
      toolObserver: { identity: { actor: 'director' }, onEvent },
    });

    await agent.prompt('start');

    expect(execute).not.toHaveBeenCalled();
    expect(onEvent.mock.calls.map(([event]) => event)).toMatchObject([
      { type: 'tool_start', toolCallId: 'call-1', args },
      settlement === 'tool_end'
        ? { type: settlement, toolCallId: 'call-1', outcome: 'error', isError: true }
        : {
            type: settlement,
            toolCallId: 'call-1',
            reason: expect.stringContaining('not enabled'),
          },
    ]);
  });

  it('isolates observer mutations and both synchronous and rejected callback errors', async () => {
    const execute = vi.fn<AgentTool<typeof DemoParams>['execute']>(async () => ({
      content: [{ type: 'text' as const, text: 'original result' }],
      details: { preserved: true },
    }));
    useResponses([[toolCall(), finish('tool-calls')], [finish('stop')]]);
    const agent = makeAgent({
      tool: makeTool(execute),
      toolObserver: {
        identity: { actor: 'director' },
        onEvent: (event) => {
          if (event.type === 'tool_start') {
            (event.args as { value: number }).value = 99;
            throw new Error('observer failed');
          }
          if (event.type === 'tool_end') {
            event.result.content.length = 0;
            return Promise.reject(new Error('observer failed'));
          }
        },
      },
    });

    await agent.prompt('start');

    expect(execute.mock.calls[0]?.[1]).toEqual({ value: 1 });
    const result = agent.state.messages.find((message) => message.role === 'toolResult');
    expect(result).toMatchObject({ content: [{ type: 'text', text: 'original result' }] });
  });

  it('makes length plus parsed toolCall terminal and side-effect-free', async () => {
    let actionCount = 0;
    const execute = vi.fn(async () => {
      actionCount += 1;
      return {
        content: [{ type: 'text' as const, text: 'must not run' }],
        details: {},
      };
    });
    const allowlistHas = vi.fn(() => true);
    const allowedToolNames = { has: allowlistHas } as unknown as ReadonlySet<string>;
    const afterToolCall = vi.fn();
    const onLifecycleEvent = vi.fn();
    useResponses([[toolCall(), toolCall(), finish('length')]]);
    const agent = makeAgent({
      tool: makeTool(execute),
      afterToolCall,
      allowedToolNames,
      toolObserver: { identity: { actor: 'director' }, onLifecycleEvent },
    });

    await agent.prompt('start');

    const final = agent.state.messages.at(-1);
    expect(mocks.streamLLM).toHaveBeenCalledTimes(1);
    expect(allowlistHas).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(afterToolCall).not.toHaveBeenCalled();
    expect(actionCount).toBe(0);
    expect(final?.role).toBe('assistant');
    if (final?.role !== 'assistant') throw new Error('expected assistant message');
    expect(final.stopReason).toBe('length');
    expect(final.content.some((content) => content.type === 'toolCall')).toBe(false);
    expect(hasLengthToolCallProvenance(final)).toBe(true);
    expect(JSON.stringify(final)).not.toContain('provenance');
    expect(onLifecycleEvent.mock.calls.map(([event]) => event)).toMatchObject([
      { type: 'run_start' },
      { type: 'step_end', stopReason: 'length', localOnly: false, toolCallCount: 2 },
      { type: 'run_end', outcome: 'length_truncated', stopReason: 'length', stepCount: 1 },
    ]);
  });

  it('clears undrained queues and silently suppresses terminal-window queue calls', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.streamLLM.mockReturnValue({
      fullStream: (async function* () {
        await gate;
        yield toolCall();
        yield finish('length');
      })(),
      usage: new Promise(() => {}),
    });
    const agent = makeAgent({});
    agent.followUp(userMessage('pre-run follow-up'));
    agent.subscribe((event) => {
      if (event.type !== 'turn_end') return;
      expect(() => agent.steer(userMessage('listener steering'))).not.toThrow();
      expect(() => agent.followUp(userMessage('listener follow-up'))).not.toThrow();
    });

    const prompt = agent.prompt('start');
    await vi.waitFor(() => expect(mocks.streamLLM).toHaveBeenCalledTimes(1));
    agent.steer(userMessage('streaming steering'));
    agent.followUp(userMessage('streaming follow-up'));
    release();
    await prompt;

    expect(mocks.streamLLM).toHaveBeenCalledTimes(1);
    expect(agent.hasQueuedMessages()).toBe(false);
  });

  it('keeps pre-run steering that Pi drains into the initial provider request', async () => {
    useResponses([[toolCall(), finish('length')]]);
    const agent = makeAgent({});
    agent.steer(userMessage('pre-run steering'));

    await agent.prompt('start');

    const userText = transportMessages(0)
      .filter((message) => (message as { role?: string }).role === 'user')
      .map((message) => JSON.stringify(message))
      .join(' ');
    expect(userText).toContain('start');
    expect(userText).toContain('pre-run steering');
    expect(mocks.streamLLM).toHaveBeenCalledTimes(1);
  });

  it('preserves existing queue semantics for plain length', async () => {
    useResponses([
      [{ type: 'text-delta', text: 'truncated' }, finish('length')],
      [{ type: 'text-delta', text: 'follow-up complete' }, finish('stop')],
    ]);
    const agent = makeAgent({});
    agent.followUp(userMessage('queued follow-up'));

    await agent.prompt('start');

    expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
    const firstAssistant = agent.state.messages.find(
      (message) => message.role === 'assistant' && message.stopReason === 'length',
    );
    expect(firstAssistant?.role).toBe('assistant');
    if (firstAssistant?.role !== 'assistant') throw new Error('expected assistant message');
    expect(hasLengthToolCallProvenance(firstAssistant)).toBe(false);
  });

  it('restores queue methods after agent_end for the next independent run', async () => {
    useResponses([
      [toolCall(), finish('length')],
      [{ type: 'text-delta', text: 'next run' }, finish('stop')],
    ]);
    const agent = makeAgent({});

    await agent.prompt('start');
    agent.followUp(userMessage('after agent end'));
    expect(agent.hasQueuedMessages()).toBe(true);
    await agent.continue();

    expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
    expect(agent.hasQueuedMessages()).toBe(false);
  });

  it('normalizes only an own boolean isError true before caller hooks', async () => {
    const details = { source: 'existing-tool' };
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'existing failure' }],
      details,
      isError: true,
    }));
    const afterToolCall = vi.fn((context: { isError: boolean }) => {
      expect(context.isError).toBe(true);
      return { isError: false };
    });
    useResponses([
      [toolCall(), finish('tool-calls')],
      [{ type: 'text-delta', text: 'acknowledged' }, finish('stop')],
    ]);
    const agent = makeAgent({
      tool: makeTool(execute as never),
      afterToolCall: afterToolCall as never,
    });

    await agent.prompt('start');

    const toolResult = agent.state.messages.find((message) => message.role === 'toolResult');
    expect(afterToolCall).toHaveBeenCalledTimes(1);
    expect(toolResult).toMatchObject({
      role: 'toolResult',
      isError: true,
      content: [{ type: 'text', text: 'existing failure' }],
      details,
    });
    expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
    expect(toolOutputType(1)).toBe('error-text');
  });

  it.each([
    {
      name: 'inherited marker',
      makeResult: () =>
        Object.assign(Object.create({ isError: true }), {
          content: [{ type: 'text' as const, text: 'not an error' }],
          details: {},
        }),
    },
    {
      name: 'nested marker',
      makeResult: () => ({
        content: [{ type: 'text' as const, text: 'not an error' }],
        details: { isError: true },
      }),
    },
    {
      name: 'truthy string marker',
      makeResult: () => ({
        content: [{ type: 'text' as const, text: 'not an error' }],
        details: {},
        isError: 'true',
      }),
    },
    {
      name: 'numeric marker',
      makeResult: () => ({
        content: [{ type: 'text' as const, text: 'not an error' }],
        details: {},
        isError: 1,
      }),
    },
    {
      name: 'own boolean false marker',
      makeResult: () => ({
        content: [{ type: 'text' as const, text: 'not an error' }],
        details: {},
        isError: false,
      }),
    },
    {
      name: 'error-like text',
      makeResult: () => ({
        content: [{ type: 'text' as const, text: 'ERROR: looks bad' }],
        details: {},
      }),
    },
  ])('does not infer failure from $name', async ({ makeResult }) => {
    const observed: boolean[] = [];
    useResponses([
      [toolCall(), finish('tool-calls')],
      [{ type: 'text-delta', text: 'complete' }, finish('stop')],
    ]);
    const agent = makeAgent({
      tool: makeTool(vi.fn(async () => makeResult()) as never),
      afterToolCall: (context) => {
        observed.push(context.isError);
        return undefined;
      },
    });

    await agent.prompt('start');

    expect(observed).toEqual([false]);
    expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
    expect(toolOutputType(1)).toBe('text');
  });

  it('keeps caller error promotion monotonic for an ordinary success', async () => {
    useResponses([
      [toolCall(), finish('tool-calls')],
      [{ type: 'text-delta', text: 'complete' }, finish('stop')],
    ]);
    const agent = makeAgent({ afterToolCall: () => ({ isError: true }) });

    await agent.prompt('start');

    expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
    expect(toolOutputType(1)).toBe('error-text');
  });

  it.each(['handler throw', 'schema rejection', 'hook throw'] as const)(
    'encodes Pi-recognized failure from %s as error-text',
    async (caseName) => {
      const execute =
        caseName === 'handler throw'
          ? vi.fn(async () => {
              throw new Error('handler failed');
            })
          : vi.fn(async () => ({
              content: [{ type: 'text' as const, text: 'ok' }],
              details: {},
            }));
      useResponses([
        [
          toolCall(caseName === 'schema rejection' ? { value: 'bad' } : undefined),
          finish('tool-calls'),
        ],
        [{ type: 'text-delta', text: 'complete' }, finish('stop')],
      ]);
      const agent = makeAgent({
        tool: makeTool(execute as never),
        afterToolCall:
          caseName === 'hook throw'
            ? () => {
                throw new Error('hook failed');
              }
            : undefined,
      });

      await agent.prompt('start');

      if (caseName === 'schema rejection') expect(execute).not.toHaveBeenCalled();
      expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
      expect(toolOutputType(1)).toBe('error-text');
    },
  );
});
