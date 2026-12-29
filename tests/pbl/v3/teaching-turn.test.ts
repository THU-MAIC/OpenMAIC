import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import {
  validateToolArguments,
  type AssistantMessage,
  type Context,
  type Message,
  type ToolCall,
} from '@earendil-works/pi-ai';

vi.mock('server-only', () => ({}));
const mocks = vi.hoisted(() => {
  const query = vi.fn();
  return {
    query,
    /** The connection a transaction hands to its work. */
    db: { query },
    get: vi.fn(),
    binding: vi.fn(),
    lease: vi.fn(),
    commit: vi.fn(),
    userMessages: [] as Record<string, unknown>[],
    /** The role session's access to the project environment. */
    grant: vi.fn(),
    /** The sandbox service of that environment, as far as a teaching turn uses it. */
    sandbox: {
      get: vi.fn(),
      listFiles: vi.fn(),
      readText: vi.fn(),
      readTexts: vi.fn(),
      compareAndWriteText: vi.fn(),
      mutateFile: vi.fn(),
    },
  };
});
vi.mock('@/lib/server/agent-runtime/store', () => ({
  getAgentSessionStore: async () => ({
    listUserMessages: async () => mocks.userMessages,
    assertActiveLease: mocks.lease,
  }),
}));
vi.mock('@/lib/server/pbl-v3/store', () => ({
  LearningStore: {
    open: async () => ({
      pool: { query: mocks.query },
      get: mocks.get,
      binding: mocks.binding,
      waitForExclusive: async (_id: string, work: () => Promise<unknown>) => work(),
      transaction: async (work: (db: unknown) => Promise<unknown>) => work(mocks.db),
      commit: mocks.commit,
    }),
  },
}));
vi.mock('@/lib/server/sandbox/store', () => ({
  SandboxStore: {
    open: async () => ({
      get: async (_ownerId: string, id: string) => ({
        id,
        state: 'running',
        workspace_ready: true,
      }),
      sessionGrant: mocks.grant,
    }),
  },
}));
vi.mock('@/lib/server/sandbox/service', () => ({
  SandboxService: { forAgentSession: async () => mocks.sandbox },
}));

import { requestStateTail } from '@/lib/agent/runtime/request-state-tail';
import { toolCallArguments } from '@/lib/agent/runtime/tool-call-arguments';
import { SandboxError, sandboxConflict, sandboxInvalid } from '@/lib/sandbox/errors';
import { installedProject, type InstalledProject } from '@/lib/server/pbl-v3/catalog';
import {
  prepareTeachingContinuation,
  needsArtifactSummary,
  teachingRunnerConfig,
  teachingTurn,
  withTeachingRequest,
} from '@/lib/server/pbl-v3/runner-tools';
import { fourStageStudyProject } from '@/lib/server/pbl-v3/project-package';
import { digest, filesFingerprint, stageKey } from '@/lib/server/pbl-v3/runtime';
import { stageArtifactOnDisk, type ProduceStage } from '@/lib/server/pbl-v3/stage-artifact';
import type { RoleBinding, Study } from '@/lib/server/pbl-v3/store';
import type { TeachingHistoryWindow } from '@/lib/server/pbl-v3/teaching-context';
import { isProjectSource } from '@/lib/server/pbl-v3/workspace-files';
import { startOrchestration } from '@/lib/pbl/v3/domain/orchestration/transition';
import type { EngineTransition } from '@/lib/pbl/v3/domain/orchestration/events';
import type { AgentRole } from '@/lib/pbl/v3/domain/project/project-schema';

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const user = (content: string, timestamp = 1): Message => ({ role: 'user', content, timestamp });
function assistant(
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'test',
    model: 'test',
    stopReason,
    timestamp: 2,
    usage,
  };
}
const say = (text: string) => assistant([{ type: 'text', text }]);
const call = (name: string, id = name, text?: string) =>
  assistant(
    [
      ...(text === undefined ? [] : [{ type: 'text' as const, text }]),
      { type: 'toolCall', id, name, arguments: {} },
    ],
    'toolUse',
  );
const result = (toolName: string, isError = false, toolCallId = toolName): Message => ({
  role: 'toolResult',
  toolCallId,
  toolName,
  content: [{ type: 'text', text: isError ? 'Hash mismatch' : '{"written":true}' }],
  isError,
  timestamp: 3,
});

describe('whether a teaching turn has a reply for its input', () => {
  it('requires a visible artifact summary after the last successful write, with optional whiteboard actions', () => {
    const saved = [
      user('Start'),
      call('write_file', 'save', 'I will update the plan.'),
      result('write_file'),
    ];
    expect(needsArtifactSummary(saved)).toBe(true);
    expect(
      needsArtifactSummary([
        ...saved,
        say('The decision is implemented in PLAN.md.'),
        call('wb_close'),
        result('wb_close'),
      ]),
    ).toBe(false);
    expect(needsArtifactSummary([...saved, user('Where is it?')])).toBe(false);
  });
  it('finds none in a turn that has not been answered', () => {
    expect(teachingTurn([])).toStrictEqual({ spoke: false });
    expect(teachingTurn([user('Help me start.')])).toStrictEqual({ spoke: false });
  });

  it.each([
    ['an empty reply', assistant([])],
    ['a reply of blank text', assistant([{ type: 'text', text: ' \n\t' }])],
    ['a reply that is only thinking', assistant([{ type: 'thinking', thinking: 'Consider.' }])],
    [
      'blank text beside thinking',
      assistant([
        { type: 'thinking', thinking: 'Consider.' },
        { type: 'text', text: '' },
      ]),
    ],
  ])('does not count %s as a reply', (_case, reply) => {
    expect(teachingTurn([user('Help me start.'), reply]).spoke).toBe(false);
  });

  it('does not count tool calls, or the text tools return, as a reply', () => {
    expect(
      teachingTurn([
        user('Help me start.'),
        call('read_file'),
        result('read_file'),
        call('wb_draw_text'),
        result('wb_draw_text'),
        call('write_file'),
        result('write_file'),
        call('manage_file'),
        result('manage_file', true),
      ]),
    ).toStrictEqual({ spoke: false });
  });

  it('counts text wherever it was said in the turn', () => {
    // Beside a tool call, in the same message.
    expect(
      teachingTurn([
        user('Explain.'),
        call('wb_open', 'open', 'Look at the board.'),
        result('wb_open', false, 'open'),
      ]).spoke,
    ).toBe(true);
    // Before the tools, with nothing said after them.
    expect(
      teachingTurn([
        user('Explain.'),
        say('Let me read the file.'),
        call('read_file'),
        result('read_file'),
        assistant([]),
      ]).spoke,
    ).toBe(true);
    // After thinking.
    expect(
      teachingTurn([
        user('Explain.'),
        assistant([
          { type: 'thinking', thinking: 'Consider.' },
          { type: 'text', text: 'A parameter names an input.' },
        ]),
      ]).spoke,
    ).toBe(true);
  });

  it.each(['write_file', 'manage_file'])(
    'reports nothing about what a successful %s saved',
    (tool) => {
      // What a role wrote is read from the files, never from the transcript.
      expect(teachingTurn([user('Write it.'), call(tool), result(tool)])).toStrictEqual({
        spoke: false,
      });
      expect(
        teachingTurn([user('Write it.'), call(tool), result(tool), say('The plan is in PLAN.md.')]),
      ).toStrictEqual({ spoke: true });
    },
  );

  it('looks only at what follows the latest input', () => {
    const earlier = [
      user('Write the plan.'),
      call('write_file'),
      result('write_file'),
      say('The plan is in PLAN.md.'),
    ];
    expect(teachingTurn(earlier)).toStrictEqual({ spoke: true });
    expect(teachingTurn([...earlier, user('Can you explain step 2?', 4)])).toStrictEqual({
      spoke: false,
    });
    // Neither thinking nor a tool result after the new input makes the earlier words its reply.
    expect(
      teachingTurn([
        ...earlier,
        user('Can you explain step 2?', 4),
        assistant([{ type: 'thinking', thinking: 'Consider.' }]),
        call('read_file'),
        result('read_file'),
      ]),
    ).toStrictEqual({ spoke: false });
  });
});

function agentWith(messages: Message[]) {
  return { state: { messages: messages as AgentMessage[] } } as unknown as Agent;
}
const window = (extra: Partial<TeachingHistoryWindow> = {}): TeachingHistoryWindow => ({
  stageKey: 'greeting:2',
  studentTurns: 1,
  ...extra,
});
const INSTRUCTION = 'Runtime continuation: do the remaining work.';

describe('preparing one more pass for a finished turn', () => {
  it('takes a trailing empty reply out of the request view', () => {
    const input = user('Help me start.');
    const durable = [input, assistant([])];
    const agent = agentWith(durable);
    const history = window();
    expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(true);
    expect(agent.state.messages).toEqual([input]);
    expect(history.continuationInstruction).toBe(INSTRUCTION);
    // Nothing was shown, so there is nothing to quote back.
    expect(history.deliveredReply).toBe('');
    // The list the transcript was read from is not edited in place.
    expect(durable).toHaveLength(2);
  });

  it('keeps what the learner already saw as a quotation', () => {
    const input = user('Write the plan.');
    const agent = agentWith([
      input,
      assistant([
        { type: 'thinking', thinking: 'Private reasoning.' },
        { type: 'text', text: 'I will write three steps.' },
        { type: 'text', text: 'They follow your decision.' },
      ]),
    ]);
    const history = window();
    expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(true);
    expect(agent.state.messages).toEqual([input]);
    expect(history.deliveredReply).toBe('I will write three steps.\nThey follow your decision.');
    expect(history.deliveredReply).not.toContain('Private reasoning');
  });

  it('continues from the tool result a reply followed', () => {
    const turn = [user('Write the plan.'), call('read_file'), result('read_file')];
    const agent = agentWith([...turn, say('Here is what the file says.')]);
    const history = window();
    expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(true);
    expect(agent.state.messages).toEqual(turn);
    expect(history.deliveredReply).toBe('Here is what the file says.');
  });

  it('takes every trailing reply, in the order it was said', () => {
    const input = user('Write the plan.');
    const agent = agentWith([input, say('First part.'), assistant([]), say('Second part.')]);
    const history = window();
    expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(true);
    expect(agent.state.messages).toEqual([input]);
    expect(history.deliveredReply).toBe('First part.\n\nSecond part.');
  });

  it('adds to what an earlier pass of the same turn already showed', () => {
    const agent = agentWith([user('Write the plan.'), say('And one more thing.')]);
    const history = window({ deliveredReply: 'I will write three steps.' });
    expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(true);
    expect(history.deliveredReply).toBe('I will write three steps.\n\nAnd one more thing.');
  });

  it('accepts a turn whose tail is already an input or a tool result', () => {
    for (const messages of [
      [user('Help me start.')],
      [user('Write it.'), call('write_file'), result('write_file')],
    ]) {
      const agent = agentWith(messages);
      const history = window();
      expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(true);
      expect(agent.state.messages).toEqual(messages);
      expect(history.continuationInstruction).toBe(INSTRUCTION);
    }
  });

  it.each([
    ['a reply cut off by length', assistant([{ type: 'text', text: 'Partial' }], 'length')],
    ['a failed reply', assistant([{ type: 'text', text: 'Partial' }], 'error')],
    ['an aborted reply', assistant([], 'aborted')],
    ['a reply still waiting on its tools', call('read_file', 'pending', 'Reading.')],
    [
      'a finished reply that names a tool call',
      assistant([
        { type: 'text', text: 'Done.' },
        { type: 'toolCall', id: 'stray', name: 'read_file', arguments: {} },
      ]),
    ],
  ])('refuses %s, changing nothing', (_case, tail) => {
    const messages = [user('Help me start.'), tail];
    const agent = agentWith(messages);
    const history = window({ deliveredReply: 'Earlier.' });
    expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(false);
    expect(agent.state.messages).toBe(messages);
    expect(history).toEqual(window({ deliveredReply: 'Earlier.' }));
  });

  it('refuses when a finished reply sits on an unanswered tool call', () => {
    const messages = [user('Help me start.'), call('read_file'), say('Here it is.')];
    const agent = agentWith(messages);
    const history = window();
    expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(false);
    // The reply it looked past is still in place.
    expect(agent.state.messages).toBe(messages);
    expect(history).toEqual(window());
  });

  it('refuses when nothing is left to continue from', () => {
    for (const messages of [[], [say('A reply with no input before it.')]]) {
      const agent = agentWith(messages);
      const history = window();
      expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(false);
      expect(history.continuationInstruction).toBeUndefined();
    }
  });

  it('refuses a tail that is neither an input nor a tool result', () => {
    const custom = { role: 'compactionSummary', summary: 'Earlier work.' } as unknown as Message;
    for (const messages of [
      [user('Help me start.'), custom],
      [user('Help me start.'), custom, say('A reply.')],
    ]) {
      const agent = agentWith(messages);
      const history = window();
      expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(false);
      expect(agent.state.messages).toBe(messages);
      expect(history).toEqual(window());
    }
  });
});

const model = { id: 'test', api: 'openai-completions' } as Parameters<StreamFn>[0];
const live = (facts: Record<string, unknown>) =>
  JSON.stringify({ stageKey: 'greeting:2', ...facts });

describe('the request a teaching turn sends', () => {
  it('budgets rendered headings, link labels, diagram descriptions and visible code across a tool call', async () => {
    const markdown = [
      '## 两条路径',
      '查看[计划](#pbl-file=PLAN.md)：**先检查**。',
      '```mermaid\nflowchart LR\naccDescr: 检查之后保存\nA --> B\n```',
      '```python\nsave(item)\n```',
    ].join('\n\n');
    const plain = '两条路径\n\n查看计划：先检查。\n\n检查之后保存\n\nsave(item)';
    const stream = vi.fn<StreamFn>();
    const send = withTeachingRequest(
      stream,
      window({ replyLength: { target: 80, ceiling: 120 } }),
      () => '',
    );
    for (const text of [markdown, plain]) {
      await send(model, {
        messages: [user('question'), call('read_file', 'file', text), result('read_file')],
      });
    }
    const tails = stream.mock.calls.map(([, request]) => requestStateTail(request));
    expect(tails[0]).toEqual(tails[1]);
    expect(tails[0]).toContain('93 remaining');
  });

  it('counts learner-facing prose once across tools, retry and continuation; a fresh question starts over', async () => {
    const history = window({
      replyLength: { target: 80, ceiling: 120 },
      interruptedReply: { text: ['看[计划](pbl-file:PLAN.md)', '旧句'], tools: [] },
      deliveredReply: '续句',
    });
    const stream = vi.fn<StreamFn>();
    const send = withTeachingRequest(stream, history, () => '');
    const context: Context = {
      messages: [
        user('earlier'),
        say('前'.repeat(120)),
        user('question'),
        call('read_file', 'file', '看[计划](pbl-file:PLAN.md)'),
        result('read_file'),
        assistant([{ type: 'thinking', thinking: 'unseen'.repeat(200) }]),
      ],
    };
    await send(model, context);
    expect(requestStateTail(stream.mock.calls[0]![1])).toContain('113 remaining');
    await withTeachingRequest(
      stream,
      window({ replyLength: history.replyLength }),
      () => '',
    )(model, { ...context, messages: [...context.messages, user('new question')] });
    expect(requestStateTail(stream.mock.calls[1]![1])).toContain('120 remaining');
    expect(stream.mock.calls[0]![2]).toBeUndefined();
  });
  it('narrows the transcript to the step and puts the changing facts in the tail', async () => {
    const earlier = [user('I chose a formatted string.', 0), say('Good, that is recorded.')];
    const input = user('Please write the plan.', 5);
    const context: Context = { systemPrompt: 'STEP PROMPT', messages: [...earlier, input] };
    const before = structuredClone(context);
    const streamFn = vi.fn<StreamFn>();
    const request = withTeachingRequest(
      streamFn,
      window({ initialContext: '\nThis run: {"startedBy":"learner_message"}' }),
      () => live({ pendingRun: null }),
    );
    await request(model, context);
    const sent = streamFn.mock.calls[0]![1];
    expect(sent.messages).toEqual([input]);
    // The step prompt is the stable head; earlier steps follow it as quoted reference.
    expect(sent.systemPrompt!.startsWith('STEP PROMPT\n')).toBe(true);
    expect(sent.systemPrompt).toContain('I chose a formatted string.');
    const tail = requestStateTail(sent);
    expect(tail.startsWith('\nThis run: {"startedBy":"learner_message"}')).toBe(true);
    expect(tail).toContain('{"stageKey":"greeting:2","pendingRun":null}');
    expect(sent.systemPrompt).not.toContain('pendingRun');
    // The durable context gains no tail and loses no message.
    expect(context).toEqual(before);
    expect(requestStateTail(context)).toBe('');
  });

  it('reads the facts again for every request and keeps the head byte-stable', async () => {
    const context: Context = { systemPrompt: 'STEP PROMPT', messages: [user('Write it.')] };
    const streamFn = vi.fn<StreamFn>();
    let run: string | null = null;
    const request = withTeachingRequest(streamFn, window(), () => live({ pendingRun: run }));
    await request(model, context);
    run = 'build-7';
    await request(model, context);
    const [first, second] = streamFn.mock.calls.map((sent) => sent[1]);
    expect(requestStateTail(first!)).toContain('"pendingRun":null');
    expect(requestStateTail(second!)).toContain('"pendingRun":"build-7"');
    expect(second!.systemPrompt).toBe(first!.systemPrompt);
    expect(second!.messages).toEqual(first!.messages);
  });

  it('leaves a finished empty reply out of the request, and in the transcript', async () => {
    const input = user('Help me start.');
    const empty = assistant([]);
    const followUp = user('Are you there?', 4);
    const context: Context = { systemPrompt: 'STEP PROMPT', messages: [input, empty, followUp] };
    const streamFn = vi.fn<StreamFn>();
    await withTeachingRequest(streamFn, window({ studentTurns: 2 }), () => '')(model, context);
    expect(streamFn.mock.calls[0]![1].messages).toEqual([input, followUp]);
    expect(context.messages).toEqual([input, empty, followUp]);
  });

  it('keeps every reply that says or does something, and leaves out one that only thought', async () => {
    const thought = assistant([{ type: 'thinking', thinking: 'Consider.' }]);
    const blank = assistant([
      { type: 'thinking', thinking: 'Consider.' },
      { type: 'text', text: ' \n' },
    ]);
    const kept = [
      user('Help me start.'),
      call('read_file'),
      result('read_file'),
      say('Here is the file.'),
    ];
    const followUp = user('Thanks.', 4);
    const messages = [...kept, thought, blank, followUp];
    const streamFn = vi.fn<StreamFn>();
    await withTeachingRequest(
      streamFn,
      window({ studentTurns: 2 }),
      () => '',
    )(model, {
      systemPrompt: 'STEP PROMPT',
      messages,
    });
    // A finished frame with no words and no call would be rejected by strict providers.
    expect(streamFn.mock.calls[0]![1].messages).toEqual([...kept, followUp]);
    expect(messages).toHaveLength(7);
  });

  it('sends a continuation as an instruction in the tail, quoting what was already shown', async () => {
    const input = user('Please write the plan.');
    const shown = 'I will write three steps into PLAN.md.';
    const durable = [input, say(shown)];
    const agent = agentWith(durable);
    const history = window({ initialContext: '\nThis run: {}' });
    expect(prepareTeachingContinuation(agent, history, INSTRUCTION)).toBe(true);
    const streamFn = vi.fn<StreamFn>();
    await withTeachingRequest(streamFn, history, () => live({ pendingRun: null }))(model, {
      systemPrompt: 'STEP PROMPT',
      messages: agent.state.messages as Message[],
    });
    const sent = streamFn.mock.calls[0]![1];
    // The reply is not replayed as an assistant frame, and no learner frame is invented.
    expect(sent.messages).toEqual([input]);
    expect(sent.systemPrompt).toBe('STEP PROMPT');
    const tail = requestStateTail(sent);
    expect(tail.split(INSTRUCTION)).toHaveLength(2);
    expect(tail.split(JSON.stringify(shown))).toHaveLength(2);
    // Live facts come first; the instruction for this pass is the last thing the model reads.
    expect(tail.indexOf('"pendingRun":null')).toBeLessThan(tail.indexOf(INSTRUCTION));
    expect(tail.indexOf(INSTRUCTION)).toBeLessThan(tail.indexOf(JSON.stringify(shown)));
  });

  it('builds the request again when the facts change while context is being prepared', async () => {
    const context: Context = { systemPrompt: 'STEP PROMPT', messages: [user('Write it.')] };
    const facts = [live({ revision: 1 }), live({ revision: 2 }), live({ revision: 2 })];
    const liveContext = vi.fn(() => facts.shift()!);
    const projector = vi.fn(async (prepared: Context) => prepared);
    const streamFn = vi.fn<StreamFn>();
    await withTeachingRequest(streamFn, window(), liveContext, projector)(model, context);
    expect(projector).toHaveBeenCalledTimes(2);
    expect(requestStateTail(projector.mock.calls[0]![0])).toContain('"revision":1');
    expect(requestStateTail(projector.mock.calls[1]![0])).toContain('"revision":2');
    // The request that goes out carries the facts that were current when it was sent.
    expect(requestStateTail(streamFn.mock.calls[0]![1])).toContain('"revision":2');
    expect(requestStateTail(streamFn.mock.calls[0]![1])).not.toContain('"revision":1');
  });

  it('prepares once when the facts hold still', async () => {
    const projector = vi.fn(async (prepared: Context) => prepared);
    const streamFn = vi.fn<StreamFn>();
    await withTeachingRequest(
      streamFn,
      window(),
      () => live({ revision: 1 }),
      projector,
    )(model, {
      messages: [user('Write it.')],
    });
    expect(projector).toHaveBeenCalledOnce();
    expect(streamFn).toHaveBeenCalledOnce();
  });

  it('refuses to send when the facts keep changing under it', async () => {
    let revision = 0;
    const streamFn = vi.fn<StreamFn>();
    await expect(
      withTeachingRequest(
        streamFn,
        window(),
        () => live({ revision: ++revision }),
        async (prepared: Context) => prepared,
      )(model, { messages: [user('Write it.')] }),
    ).rejects.toThrow('The teaching state changed during context preparation.');
    expect(streamFn).not.toHaveBeenCalled();
  });

  it('does not open a request for a run that was cancelled meanwhile', async () => {
    const controller = new AbortController();
    const streamFn = vi.fn<StreamFn>();
    const request = withTeachingRequest(streamFn, window(), () => {
      controller.abort();
      return '';
    });
    await expect(
      request(model, { messages: [user('Write it.')] }, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(streamFn).not.toHaveBeenCalled();
  });
});

const TEACH = 0;
const DECIDE = 1;
const PLAN = 2;
const CODE = 3;
const TESTS = 4;
const RECAP = 6;
const project = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
/** The same course, with plan steps whose prompt is given PLAN.md as it stands. */
const planInPrompt: InstalledProject = {
  ...project,
  definition: {
    ...project.definition,
    milestones: project.definition.milestones.map((milestone) => ({
      ...milestone,
      stages: milestone.stages.map((stage) =>
        stage.kind === 'produce' && stage.writes === 'plan'
          ? { ...stage, reads: [...stage.reads, 'plan' as const] }
          : stage,
      ),
    })),
  },
};
const roles: Record<number, AgentRole> = {
  [TEACH]: 'discussion',
  [DECIDE]: 'discussion',
  [PLAN]: 'planner',
  [CODE]: 'coder',
  [TESTS]: 'mentor',
  [RECAP]: 'mentor',
};
const input = {
  sessionId: 'pbl-role-session',
  ownerId: 'owner',
  workerId: 'worker',
  attempt: 1,
  signal: new AbortController().signal,
};
const ENVIRONMENT = 'environment';
/** The plan accepted at the end of each milestone's plan step: each one extends the last. */
const FIRST_PLAN = '## Greeting\n\n1. Return a formatted greeting.\n';
const PLANS = [FIRST_PLAN, FIRST_PLAN + '\n## Normalize\n\n1. Trim the name first.\n'];
/** The source file as the course ships it, and as the plan was accepted with. */
const STARTER_CODE = project.files['src/greeting.py']!;
const WRITTEN_CODE = 'def greet(name):\n    return f"Hello, {name}!"\n';
/** The work of a plan or code step, as the file that holds it. */
const work = (stageIndex: number, milestoneIndex = 0): [path: string, text: string] =>
  stageIndex === PLAN ? ['PLAN.md', PLANS[milestoneIndex]!] : ['src/greeting.py', WRITTEN_CODE];

describe('what the host records when a teaching turn ends', () => {
  let row: Study;
  /** The course the study follows. */
  let course: InstalledProject;
  /** The project files as the sandbox holds them. */
  let disk: Record<string, string>;
  /** Files saved over the ones the step began with, before the run is configured. */
  let saved: Record<string, string>;
  /** Files of the course that the workspace does not have when the run is configured. */
  let absent: string[];
  let committed: EngineTransition[];

  /** A role session at one step, woken by the host on entry or by a learner message. */
  async function turn(
    stageIndex: number,
    startedBy: 'entry' | 'learner' = 'entry',
    alreadyOpen = false,
    milestoneIndex = 0,
    revisedDecision = false,
  ) {
    if (revisedDecision) course = fourStageStudyProject(course);
    const state = startOrchestration(course.definition).state;
    const milestones = course.definition.milestones;
    const milestoneId = milestones[milestoneIndex]!.id;
    state.position = { milestoneIndex, milestoneId, stageIndex };
    // The step begins with the files, and the accepted plans, the steps before it left.
    const files = { ...course.files };
    for (let index = 0; index <= milestoneIndex; index++) {
      if (index === milestoneIndex && stageIndex <= PLAN) break;
      files['PLAN.md'] = PLANS[index]!;
      state.collected[milestones[index]!.id]!.plan = {
        id: `plan-${index}`,
        kind: 'plan',
        milestoneId: milestones[index]!.id,
        revision: 0,
        contentHash: digest(PLANS[index]!),
        contentLength: PLANS[index]!.length,
        workspaceRevisionId: filesFingerprint(files),
      };
    }
    disk = { ...files, ...saved };
    for (const path of absent) delete disk[path];
    if (revisedDecision) {
      const current = state.collected[milestoneId]!;
      current.preserveExistingWork = true;
      state.position.stageIndex = stageIndex === PLAN ? 1 : 2;
      if (current.plan) current.plan.workspaceRevisionId = filesFingerprint(disk);
    }
    if (alreadyOpen) state.collected[milestoneId]!.openedStages = [state.position.stageIndex];
    row = {
      id: 'study',
      owner_id: 'owner',
      stage_id: 'classroom-stage',
      project_id: course.ref.id,
      project_version: course.ref.version,
      project: course,
      revision: 0,
      state,
      environment_id: ENVIRONMENT,
      environment_checked_at: new Date(),
      environment_recovery: null,
      evaluation: null,
    } as Study;
    mocks.binding.mockResolvedValue({
      session_id: input.sessionId,
      study_id: row.id,
      role: roles[stageIndex],
      stage_key: stageKey(row),
      feedback_seq: 1,
    } as RoleBinding);
    mocks.userMessages = [
      {
        seq: 1,
        ts: 1,
        text: startedBy === 'entry' ? 'The learner entered this step.' : 'Can you help?',
        delivery: 'queued',
        materials: [],
        ...(startedBy === 'entry' ? { pblOpening: true } : {}),
      },
    ];
    return teachingRunnerConfig(input);
  }
  type Config = Awaited<ReturnType<typeof turn>>;
  const entered = user('The learner entered this step.');
  const answered = [entered, say('Here is what this step is about.')];
  const wrote = (tool = 'write_file', failed = false) => [
    entered,
    call(tool),
    result(tool, failed),
    say('I wrote it; have a look.'),
  ];
  /** A write that succeeded and saved nothing: the file already had that content. */
  const rewroteTheSame = [
    entered,
    call('write_file'),
    {
      ...result('write_file'),
      content: [{ type: 'text', text: '{"written":true,"changed":false}' }],
    } as Message,
    say('I wrote it; have a look.'),
  ];
  /** Call one of the role's own tools, as the agent loop does, and return what the model sees. */
  async function callTool(config: Config, name: string, params: Record<string, unknown>) {
    const outcome = await config.tools.find((tool) => tool.name === name)!.execute(name, params);
    const part = outcome.content[0]!;
    return JSON.parse(part.type === 'text' ? part.text : '') as Record<string, unknown>;
  }
  /** The role replaces a file it has read, naming the content it saw. */
  const write = async (config: Config, path: string, text: string) => {
    const { hash } =
      path === 'PLAN.md' && config.historyWindow.initialPlan
        ? { hash: digest(disk[path]!) }
        : await callTool(config, 'read_file', { path });
    return callTool(config, 'write_file', { path, text, expectedHash: hash });
  };
  /** The coder deletes, or renames, a source file it has read. */
  const remove = (config: Config, path: string) =>
    callTool(config, 'manage_file', { action: 'delete', path, expectedHash: digest(disk[path]!) });
  const rename = (config: Config, path: string, destination: string) =>
    callTool(config, 'manage_file', {
      action: 'rename',
      path,
      destination,
      expectedHash: digest(disk[path]!),
    });
  /**
   * The truth every host decision has to agree with: whether the files in the sandbox hold the
   * work of the step the learner is in, judged as the step's exit judges them.
   */
  const workOnDisk = () => {
    const { milestoneIndex, stageIndex } = row.state.position;
    const files = Object.fromEntries(
      Object.entries(disk).filter(([path]) => isProjectSource(course, path)),
    );
    return stageArtifactOnDisk(
      course,
      row.state,
      course.definition.milestones[milestoneIndex]!.stages[stageIndex] as ProduceStage,
      { files, fingerprint: filesFingerprint(files) },
    );
  };
  /** How often the host read the saved files to see whether the step's work is in them. */
  const workReads = (stageIndex: number) =>
    stageIndex === PLAN
      ? mocks.sandbox.readText.mock.calls.filter((call) => call[2] === input.signal).length
      : mocks.sandbox.readTexts.mock.calls.length;
  /** A statement that looks up recorded file edits. Recording one is not a lookup. */
  const readsEditRecord = (text: unknown, params?: unknown) =>
    !String(text).startsWith('INSERT') &&
    (String(text).includes('file-edit') || (Array.isArray(params) && params.includes('file-edit')));
  /** Every look the host took at the record of file edits. */
  const editRecordReads = () =>
    mocks.query.mock.calls.filter(([text, params]) => readsEditRecord(text, params));
  /** The edits the host recorded as learning evidence, as the paths that were saved. */
  const recordedEdits = () =>
    mocks.query.mock.calls
      .filter(([text, params]) => String(text).startsWith('INSERT') && params[3] === 'file-edit')
      .map(([, params]) => (JSON.parse(params[5]) as { path: string }).path);
  /** What the request tail tells the role about when the next-step button appears. */
  const exitFacts = async (config: Config) => {
    const exit = JSON.parse(await config.liveContext()).productContext.current.exit;
    expect(exit.label).toMatch(/^Continue to /);
    // The wording of the button is not what these tests are about.
    delete exit.label;
    return exit as Record<string, unknown>;
  };
  /** The request tail of this run's next model call, given the transcript so far. */
  async function tailOf(config: Config, messages: Message[] = [entered]) {
    const streamFn = vi.fn<StreamFn>();
    await withTeachingRequest(
      streamFn,
      config.historyWindow,
      config.liveContext,
    )(model, { systemPrompt: config.systemPrompt, messages });
    return requestStateTail(streamFn.mock.calls[0]![1]);
  }
  /** How many times that tail carries a text. */
  const carried = async (config: Config, text: string, messages?: Message[]) =>
    (await tailOf(config, messages)).split(text).length - 1;
  /** What the tail says about the button while the work is owed, and once it is saved. */
  const waiting = (step: string) =>
    `It appears once the ${step} for this step has been saved and your reply has reached the learner.`;
  const isSaved = (step: string) =>
    `The ${step} for this step is saved. It appears as soon as your reply has reached the learner.`;
  const stageOpened = (stageIndex: number, milestoneId = 'greeting') => ({
    type: 'stage.opened',
    milestoneId,
    stageIndex,
  });
  /** The events the host committed; a write also commits a change that carries none. */
  const events = () => committed.flatMap((transition) => transition.events);
  const NOT_WRITTEN = { status: 409, message: 'The step artifact has not been written.' };

  beforeEach(() => {
    vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'false');
    course = project;
    saved = {};
    absent = [];
    disk = {};
    committed = [];
    mocks.get.mockReset().mockImplementation(async () => row);
    mocks.binding.mockReset();
    mocks.lease.mockReset().mockResolvedValue(undefined);
    // Whoever asks is told a file edit is on record for the step, whatever the files hold.
    mocks.query.mockReset().mockImplementation(async (text: string, params?: unknown[]) => ({
      rows: readsEditRecord(text, params) ? [{}] : [],
    }));
    mocks.commit
      .mockReset()
      .mockImplementation(async (_db: unknown, current: Study, transition: EngineTransition) => {
        committed.push(transition);
        row = { ...current, state: transition.state, revision: current.revision + 1 };
        return row;
      });
    mocks.grant
      .mockReset()
      .mockImplementation(async () => ({ grant_id: 'grant', environment_id: ENVIRONMENT }));
    const { sandbox } = mocks;
    sandbox.get
      .mockReset()
      .mockImplementation(async (id: string) => ({ id, state: 'running', workspaceReady: true }));
    sandbox.listFiles
      .mockReset()
      .mockImplementation(async () => Object.keys(disk).map((path) => ({ path })));
    sandbox.readText.mockReset().mockImplementation(async (_id: string, path: string) => {
      if (!Object.hasOwn(disk, path))
        throw new SandboxError('SANDBOX_FILE_NOT_FOUND', 404, 'Project file not found.');
      return disk[path];
    });
    sandbox.readTexts
      .mockReset()
      .mockImplementation(async (_id: string, paths: string[]) =>
        Object.fromEntries(paths.map((path) => [path, disk[path]])),
      );
    // As the sandbox does it: refuse a stale hash, and save nothing when the text is the same.
    sandbox.compareAndWriteText
      .mockReset()
      .mockImplementation(
        async (
          _id: string,
          path: string,
          text: string,
          expectedHash: string,
          beforeWrite: () => Promise<void>,
        ) => {
          // It reads the file first, so it cannot create one.
          if (!Object.hasOwn(disk, path))
            throw new SandboxError('SANDBOX_FILE_NOT_FOUND', 404, 'Project file not found.');
          if (digest(disk[path]!) !== expectedHash) throw new Error('Hash mismatch');
          if (disk[path] === text) return false;
          await beforeWrite();
          disk[path] = text;
          return true;
        },
      );
    // As the sandbox does it: the file list and the hash the role names must still be current.
    sandbox.mutateFile.mockReset().mockImplementation(
      async (
        _id: string,
        change: {
          action: 'create' | 'delete' | 'rename';
          path: string;
          destination?: string;
          text?: string;
          expectedHash?: string;
        },
        beforeWrite: () => Promise<void>,
      ) => {
        const exists = Object.hasOwn(disk, change.path);
        if (change.action === 'create' ? exists : !exists)
          throw sandboxConflict('The file list changed. Reload the workspace.');
        if (change.destination !== undefined && Object.hasOwn(disk, change.destination))
          throw sandboxConflict('The destination already exists.');
        if (change.action !== 'create' && digest(disk[change.path]!) !== change.expectedHash)
          throw sandboxConflict('The file changed. Reload before continuing.');
        await beforeWrite();
        const text = change.action === 'create' ? (change.text ?? '') : disk[change.path]!;
        if (change.action === 'create') disk[change.path] = text;
        else delete disk[change.path];
        if (change.action === 'rename') disk[change.destination!] = text;
        return { changed: true };
      },
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  describe('local edits and whole-file replacements', () => {
    const path = 'src/greeting.py';
    const source = '# heading\n'.repeat(12) + WRITTEN_CODE;

    it('advertises the plan as the only planner file and rejects source reads before sandbox access', async () => {
      const config = await turn(PLAN, 'learner', true);
      const read = config.tools.find((tool) => tool.name === 'read_file')!;
      const request: ToolCall = {
        type: 'toolCall',
        id: 'read',
        name: read.name,
        arguments: { path },
      };
      expect(read.description).toContain('PLAN.md');
      for (const name of ['read_file', 'write_file']) {
        const tool = config.tools.find((candidate) => candidate.name === name)!;
        expect(tool.parameters).toMatchObject({ properties: { path: { const: 'PLAN.md' } } });
        expect(() => tool.prepareArguments?.(request.arguments)).toThrow(/planning.*PLAN\.md/i);
      }
      expect(() => validateToolArguments(read, request)).toThrow();
      mocks.sandbox.readText.mockClear();
      await expect(callTool(config, read.name, { path })).rejects.toThrow(/planning.*PLAN\.md/i);
      expect(mocks.sandbox.readText).not.toHaveBeenCalled();

      const plan = { path: 'PLAN.md', startLine: 1, endLine: 2 };
      expect(validateToolArguments(read, { ...request, arguments: plan })).toEqual(plan);
      expect(await callTool(config, read.name, plan)).toMatchObject({ path: plan.path });
      const coder = await turn(CODE, 'learner', true);
      const sourceRead = coder.tools.find((tool) => tool.name === read.name)!;
      expect(validateToolArguments(sourceRead, request)).toEqual({ path });
    });

    it('preserves planner argument diagnostics when there is no usable file path', async () => {
      const config = await turn(PLAN, 'learner', true);
      for (const name of ['read_file', 'write_file']) {
        const tool = config.tools.find((candidate) => candidate.name === name)!;
        const validate = (input: unknown) => {
          const args = toolCallArguments(input);
          return validateToolArguments(tool, {
            type: 'toolCall',
            id: 'invalid',
            name,
            arguments: tool.prepareArguments?.(args) ?? args,
          });
        };
        expect(() => validate('{"path":"PLAN.md","text":"Click "Start""}')).toThrow(
          /Tool arguments were not valid JSON/,
        );
        expect(() => validate({})).toThrow(/required.*path|path.*required/i);
        expect(() => validate({ path: {} })).toThrow(/must be string/);
      }
    });

    it('edits only the observed occurrence and keeps subsequent edits scoped to it', async () => {
      const header = '# heading\r\n';
      saved[path] = header.repeat(2) + WRITTEN_CODE;
      const config = await turn(CODE, 'learner', true);
      const read = (line: number) =>
        callTool(config, 'read_file', { path, startLine: line, endLine: line });
      const first = await read(1);
      const second = await read(2);
      expect(second.editHash).not.toBe(first.editHash);
      const added = '# 任务🙂 $&\r\n';
      const edit = (expectedHash: unknown, oldText: string, newText: string) =>
        callTool(config, 'write_file', { path, expectedHash, edit: { oldText, newText } });
      await expect(edit(first.editHash, header, '')).rejects.toThrow('read_file');
      await expect(edit(second.editHash, 'greet', 'lost')).rejects.toThrow('exactly once');
      const result = await edit(second.editHash, header, added + header);
      expect(result).toMatchObject({ partial: true, changed: true, editHash: expect.any(String) });
      expect(result).not.toHaveProperty('hash');
      expect(disk[path]).toBe(header + added + header + WRITTEN_CODE);
      await expect(edit(second.editHash, header, '')).rejects.toThrow('read_file');
      await expect(
        callTool(config, 'write_file', { path, expectedHash: result.editHash, text: 'truncated' }),
      ).rejects.toThrow('read_file');
      await expect(edit(result.editHash, 'def greet', '')).rejects.toThrow('exactly once');
      await edit(result.editHash, added, '');
      expect(disk[path]).toBe(saved[path]);
      expect(recordedEdits()).toEqual([path, path]);
    });

    it('refuses ambiguous, missing, mixed and oversized edits before touching the sandbox', async () => {
      saved[path] = 'aaa\n' + source;
      const config = await turn(CODE, 'learner', true);
      const { hash: expectedHash } = await callTool(config, 'read_file', { path });
      const save = (params: Record<string, unknown>) =>
        callTool(config, 'write_file', { path, expectedHash, ...params });
      for (const oldText of ['', 'aa', '# heading', 'missing'])
        await expect(save({ edit: { oldText, newText: 'x' } })).rejects.toThrow('exactly once');
      const edit = { oldText: 'aaa', newText: 'bbb' };
      await expect(save({ text: 'bbb', edit })).rejects.toThrow('either edit');
      await expect(save({})).rejects.toThrow('either edit');
      for (const invalid of ['\0', '\ud800']) {
        await expect(save({ text: invalid })).rejects.toThrow('valid text');
        await expect(save({ edit: { ...edit, newText: invalid } })).rejects.toThrow('valid text');
      }
      await expect(save({ edit: { ...edit, newText: 'x'.repeat(64000) } })).rejects.toThrow(
        '64000',
      );
      expect(mocks.sandbox.compareAndWriteText).not.toHaveBeenCalled();
      expect(recordedEdits()).toEqual([]);
      expect(await save({ edit: { ...edit, newText: 'aaa' } })).toMatchObject({ changed: false });
      expect(committed).toEqual([]);
      const result = await save({ edit });
      expect(result.hash).toBe(digest('bbb\n' + source));
      expect(recordedEdits()).toEqual([path]);
    });

    it('checks the whole file for concurrent changes outside the excerpt', async () => {
      saved[path] = source;
      const config = await turn(CODE, 'learner', true);
      const { editHash } = await callTool(config, 'read_file', { path, endLine: 1 });
      disk[path] += '# learner\n';
      await expect(
        callTool(config, 'write_file', {
          path,
          expectedHash: editHash,
          edit: { oldText: 'heading', newText: 'header' },
        }),
      ).rejects.toThrow('Hash mismatch');
      expect(disk[path]).toBe(source + '# learner\n');
      expect(committed).toEqual([]);
    });

    it('checks approved plan chapters on the assembled plan and keeps the current section editable', async () => {
      const path = 'PLAN.md';
      saved[path] = PLANS[1]!;
      const config = await turn(PLAN, 'learner', true, 1);
      const { hash: expectedHash } = await callTool(config, 'read_file', { path });
      const replace = (oldText: string, newText: string) =>
        callTool(config, 'write_file', { path, expectedHash, edit: { oldText, newText } });
      await expect(replace('## Greeting', '## Changed')).rejects.toThrow('approved earlier plan');
      expect(disk[path]).toBe(PLANS[1]);
      expect(await replace('Trim the name', 'Trim surrounding spaces')).toMatchObject({
        written: true,
        changed: true,
        sectionLinks: expect.any(Array),
      });
      expect(disk[path]).toBe(PLANS[1]!.replace('Trim the name', 'Trim surrounding spaces'));
    });

    it('rejects coerced text and unknown parameters at the model boundary', async () => {
      const config = await turn(CODE, 'learner', true);
      const toolCall: ToolCall = {
        type: 'toolCall',
        id: 'edit',
        name: 'write_file',
        arguments: {
          path,
          expectedHash: digest(source),
          edit: { oldText: 'heading', newText: null },
        },
      };
      const tool = config.tools.find((t) => t.name === 'write_file')!;
      const args = validateToolArguments(tool, toolCall);
      expect(
        await config.beforeToolCall({
          assistantMessage: assistant([toolCall], 'toolUse'),
          toolCall,
          context: { systemPrompt: '', messages: [] },
          args,
        }),
      ).toMatchObject({ block: true });
      expect(() =>
        validateToolArguments(tool, {
          ...toolCall,
          arguments: { path, expectedHash: digest(source), text: 'part', oldText: 'heading' },
        }),
      ).toThrow();
    });

    it('rejects a prefix even with the current hash, then accepts a full read and edit', async () => {
      saved[path] = source;
      const config = await turn(CODE, 'learner', true);
      const prefix = await callTool(config, 'read_file', { path, startLine: 1, endLine: 12 });
      expect(prefix.text).toBe('# heading\n'.repeat(12));
      expect(prefix).not.toHaveProperty('nextOffset');
      await expect(
        callTool(config, 'write_file', {
          path,
          text: '# edit\n' + prefix.text,
          expectedHash: digest(source),
        }),
      ).rejects.toThrow('read_file');
      expect(prefix).toMatchObject({ partial: true });
      expect(prefix).not.toHaveProperty('hash');
      expect(mocks.sandbox.compareAndWriteText).not.toHaveBeenCalled();
      expect(committed).toEqual([]);
      expect(disk[path]).toBe(source);

      const full = await callTool(config, 'read_file', { path });
      expect(full).toMatchObject({ text: source, hash: digest(source) });
      const edited = '# edit\n' + full.text;
      const receipt = await callTool(config, 'write_file', {
        path,
        text: edited,
        expectedHash: full.hash,
      });
      expect(disk[path]).toBe('# edit\n' + source);
      await callTool(config, 'write_file', {
        path,
        text: WRITTEN_CODE,
        expectedHash: receipt.hash,
      });
      expect(disk[path]).toBe(WRITTEN_CODE);
    });

    it('compares validated paths within a batch and leaves other files alone', async () => {
      const config = await turn(CODE, 'learner', true);
      const read: ToolCall = {
        type: 'toolCall',
        id: 'r',
        name: 'read_file',
        arguments: { path: 123 },
      };
      const edit = (path: string): ToolCall => ({
        type: 'toolCall',
        id: path,
        name: 'write_file',
        arguments: { path, text: '# edit', expectedHash: digest(source) },
      });
      const other = edit(path);
      const same = edit('123');
      const assistantMessage = assistant([read, other, same], 'toolUse');
      const before = (toolCall: ToolCall) =>
        config.beforeToolCall({
          assistantMessage,
          toolCall,
          context: { systemPrompt: '', messages: [] },
          args: validateToolArguments(
            config.tools.find((t) => t.name === toolCall.name)!,
            toolCall,
          ),
        });
      expect(await before(read)).toBeUndefined();
      expect(await before(other)).toBeUndefined();
      expect(await before(same)).toMatchObject({ block: true });
    });

    it('keeps the sandbox check for edits made after a complete read', async () => {
      saved[path] = source;
      const config = await turn(CODE, 'learner', true);
      const full = await callTool(config, 'read_file', { path });
      disk[path] = '# learner edit\n' + source;
      await expect(
        callTool(config, 'write_file', { path, text: WRITTEN_CODE, expectedHash: full.hash }),
      ).rejects.toThrow('Hash mismatch');
      expect(disk[path]).toBe('# learner edit\n' + source);
      expect(committed).toEqual([]);
    });

    it('does not issue a hash for a byte-limited protected file even on a path-only read', async () => {
      course = { ...course, definition: { ...course.definition, protectedPaths: [path] } };
      saved[path] = '# heading\n'.repeat(1000);
      const config = await turn(CODE, 'learner', true);
      const page = await callTool(config, 'read_file', { path });
      expect(page).toMatchObject({ partial: true, nextOffset: expect.any(Number) });
      expect(page).not.toHaveProperty('hash');
      expect(page).not.toHaveProperty('editHash');
      await expect(
        callTool(config, 'write_file', {
          path,
          expectedHash: digest(saved[path]!),
          edit: { oldText: 'heading', newText: 'a' },
        }),
      ).rejects.toThrow('read_file');
    });

    it('invalidates the previous full read on a suffix read, even on the last page', async () => {
      saved[path] = source;
      const config = await turn(CODE, 'learner', true);
      const full = await callTool(config, 'read_file', { path, startLine: 1, endLine: 99 });
      expect(full.hash).toBe(digest(source));
      const suffix = await callTool(config, 'read_file', { path, offset: source.indexOf('def') });
      expect(suffix).not.toHaveProperty('hash');
      await expect(
        callTool(config, 'write_file', { path, text: suffix.text, expectedHash: full.hash }),
      ).rejects.toThrow('read_file');
      expect(disk[path]).toBe(source);
    });
  });

  describe('reopening after the author changes a decision', () => {
    it.each([PLAN, CODE])('preserves saved work during the opening only (%i)', async (stage) => {
      const [path, text] = work(stage);
      saved[path] = text;
      const opening = await turn(stage, 'entry', false, 0, true);
      expect(opening.initialContext).toContain('Preserve learner edits');
      await expect(write(opening, path, 'overwrite')).rejects.toThrow('Preserve this saved file');
      if (stage === CODE) {
        await expect(remove(opening, path)).rejects.toThrow('Preserve this saved file');
        await expect(rename(opening, path, 'src/moved.py')).rejects.toThrow(
          'Preserve this saved file',
        );
      }
      expect(disk[path]).toBe(text);
      expect(await opening.continuation(answered)).toBeNull();
      await opening.settle(answered);
      expect(events()).toEqual([stageOpened(stage === PLAN ? 1 : 2)]);

      const reply = await turn(stage, 'learner', true, 0, true);
      await write(reply, path, 'requested change');
      expect(disk[path]).toBe('requested change');
    });

    it.each([PLAN, CODE])('still produces missing work (%i)', async (stage) => {
      const [path, text] = work(stage);
      const opening = await turn(stage, 'entry', false, 0, true);
      expect(await opening.continuation(answered)).toContain('has not been written');
      await write(opening, path, text);
      expect(await opening.continuation(answered)).toBeNull();
    });

    it('never counts a change to a protected file as learner code', async () => {
      course = { ...course, definition: { ...course.definition, protectedPaths: ['src/app.py'] } };
      saved['src/app.py'] = 'changed server';
      const opening = await turn(CODE, 'entry', false, 0, true);
      await expect(write(opening, 'src/app.py', 'overwrite')).rejects.toThrow(
        'Preserve this saved file',
      );
      expect(await opening.continuation(answered)).toContain('has not been written');
    });

    it('keeps existing work protected when an automatic turn is recovered after opening', async () => {
      saved['src/greeting.py'] = WRITTEN_CODE;
      const opening = await turn(CODE, 'entry', true, 0, true);
      await expect(write(opening, 'src/greeting.py', 'overwrite')).rejects.toThrow(
        'Preserve this saved file',
      );
    });

    it('does not start an automatic rewrite if the workspace could not be inspected', async () => {
      mocks.sandbox.readTexts.mockRejectedValueOnce(new Error('unavailable'));
      await expect(turn(CODE, 'entry', false, 0, true)).rejects.toThrow('unavailable');
    });
  });

  describe('whether the turn has a reply', () => {
    it('is settled by text the learner can read, in every step', async () => {
      for (const index of [TEACH, DECIDE, PLAN, CODE, TESTS, RECAP]) {
        const config = await turn(index);
        expect(config.replied([entered, assistant([])])).toBe(false);
        expect(config.replied([entered, call('read_file'), result('read_file')])).toBe(false);
        expect(config.replied(answered)).toBe(true);
      }
    });

    it('still has its reply after that reply left the request view for a continuation', async () => {
      const config = await turn(PLAN);
      const agent = agentWith(answered);
      expect(prepareTeachingContinuation(agent, config.historyWindow, INSTRUCTION)).toBe(true);
      // The continuation only wrote the file and said nothing more.
      const after = [
        ...(agent.state.messages as Message[]),
        call('write_file'),
        result('write_file'),
      ] as AgentMessage[];
      expect(teachingTurn(after).spoke).toBe(false);
      expect(config.replied(after)).toBe(true);
      // The reply stands, so the file is all that can still be owed, until it really is saved.
      expect(await config.continuation(after)).toContain('has not been written');
      await write(config, ...work(PLAN));
      expect(await config.continuation(after)).toBeNull();
    });

    it('does not let an empty reply stand because an empty one was continued', async () => {
      const config = await turn(TEACH);
      const agent = agentWith([entered, assistant([])]);
      expect(prepareTeachingContinuation(agent, config.historyWindow, INSTRUCTION)).toBe(true);
      expect(config.replied([...agent.state.messages, assistant([]) as AgentMessage])).toBe(false);
    });
  });

  describe('what a finished run still owes', () => {
    it('asks for a reply when none was given, in every step and kind of turn', async () => {
      for (const index of [TEACH, DECIDE, PLAN, CODE, TESTS, RECAP])
        for (const startedBy of ['entry', 'learner'] as const)
          for (const holdsWork of [false, true]) {
            saved = holdsWork ? Object.fromEntries([work(index)]) : {};
            const config = await turn(index, startedBy);
            const instruction = await config.continuation([entered, assistant([])]);
            expect(instruction).toMatch(/^Runtime continuation: /);
            expect(instruction).toContain('without any text for the learner');
            // Work done without a word is still not a reply, whether or not a file was saved.
            expect(
              await config.continuation([entered, call('write_file'), result('write_file')]),
            ).toBe(instruction);
          }
    });

    it('asks for the reply first when a step has neither a reply nor its work', async () => {
      for (const index of [PLAN, CODE]) {
        const config = await turn(index);
        expect(await config.continuation([entered, assistant([])])).toContain(
          'without any text for the learner',
        );
        // The same turn with a reply is asked for the work instead.
        expect(await config.continuation(answered)).toContain('has not been written');
      }
    });

    it('owes nothing once a talking step has its reply', async () => {
      for (const index of [TEACH, DECIDE, TESTS, RECAP])
        for (const startedBy of ['entry', 'learner'] as const)
          expect(await (await turn(index, startedBy)).continuation(answered)).toBeNull();
      // A step that produces no file never reads the files to see whether one was saved.
      expect(mocks.sandbox.listFiles).not.toHaveBeenCalled();
      expect(mocks.sandbox.readTexts).not.toHaveBeenCalled();
      expect(editRecordReads()).toEqual([]);
    });

    it.each([
      ['plan', PLAN, 'PLAN.md'],
      ['code', CODE, 'the source code'],
    ])(
      'asks the opening of the %s step for its work while the files are what the step began with',
      async (_s, index, file) => {
        const config = await turn(index);
        expect(workReads(index)).toBe(1);
        const instruction = await config.continuation(answered);
        expect(instruction).toMatch(/^Runtime continuation: /);
        expect(instruction).toContain(`${file} has not been written in this step yet`);
        // The reply stands; the instruction is to do the work, not to say it again.
        expect(instruction).toContain('already contains an explanation');
        // The files decide, not what the transcript shows.
        for (const transcript of [
          [entered, say('Let me check.'), call('read_file'), result('read_file')],
          wrote('write_file', true),
          rewroteTheSame,
          wrote(),
        ])
          expect(await config.continuation(transcript)).toBe(instruction);
        // Asking costs nothing: the files were read once, as the run was set up.
        expect(workReads(index)).toBe(1);
        // A file edit on record for this step changes none of it, and is not looked for.
        expect(editRecordReads()).toEqual([]);
      },
    );

    it.each([PLAN, CODE])(
      'owes nothing when the files of step %i already hold its work, whoever saved it',
      async (index) => {
        // Saved by the learner after an opening that wrote nothing, then retried.
        saved = Object.fromEntries([work(index)]);
        const retried = await turn(index);
        // This transcript has no write at all, or one that saved nothing.
        expect(await retried.continuation(answered)).toBeNull();
        expect(await retried.continuation(rewroteTheSame)).toBeNull();
        expect(workReads(index)).toBe(1);
      },
    );

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ])('owes nothing once the role’s own write changed the %s', async (_step, index) => {
      const config = await turn(index);
      expect(await config.continuation(answered)).toContain('has not been written');
      expect(await write(config, ...work(index))).toMatchObject({ written: true, changed: true });
      // Seen as it happened: no transcript is consulted and the files are not read again.
      expect(await config.continuation(answered)).toBeNull();
      expect(workReads(index)).toBe(1);
    });

    it('owes nothing once the coder created a source file', async () => {
      const config = await turn(CODE);
      await callTool(config, 'manage_file', {
        action: 'create',
        path: 'src/util.py',
        text: 'x = 1\n',
      });
      expect(disk['src/util.py']).toBe('x = 1\n');
      expect(await config.continuation(answered)).toBeNull();
    });

    it.each([
      ['a later plan step', PLAN, 1],
      ['the code step', CODE, 0],
    ])(
      'still asks when the role rewrote what was already there in %s',
      async (_step, index, milestoneIndex) => {
        const config = await turn(index, 'entry', false, milestoneIndex);
        const [path] = work(index);
        const before = disk[path]!;
        expect(before.trim()).not.toBe('');
        // The tool succeeds and reports that nothing changed; no edit is recorded.
        expect(await write(config, path, before)).toMatchObject({ written: true, changed: false });
        expect(recordedEdits()).toEqual([]);
        expect(await config.continuation(wrote())).toContain('has not been written');
        // Asked once more and still nothing new: the opening ends as a failure to retry.
        await expect(config.settle(wrote())).rejects.toMatchObject(NOT_WRITTEN);
        expect(events()).toEqual([]);
      },
    );

    it.each([PLAN, CODE])(
      'does not ask a reply to a learner message in step %i to write',
      async (index) => {
        // Nothing is saved, and a question may be answered before the work exists.
        const config = await turn(index, 'learner');
        expect(
          await config.continuation([user('What does step 2 mean?'), say('It means…')]),
        ).toBeNull();
      },
    );

    it.each([PLAN, CODE])('does not ask again when step %i was already open', async (index) => {
      // An entry turn can run again on a step an earlier attempt had already opened. Being
      // open settles it: the files still hold no work here, and they are not even read.
      const config = await turn(index, 'entry', true);
      expect(await config.continuation(answered)).toBeNull();
      expect(workReads(index)).toBe(0);
      expect(mocks.sandbox.listFiles).not.toHaveBeenCalled();
      // A turn with no reply at all is still owed one.
      expect(await config.continuation([entered, assistant([])])).toContain(
        'without any text for the learner',
      );
    });
  });

  describe('recording that the tutor opened the step', () => {
    it.each([
      ['teaching', TEACH],
      ['recap', RECAP],
    ])('records it for %s as soon as the reply is delivered', async (_step, index) => {
      const config = await turn(index);
      await config.settle(answered);
      expect(committed).toHaveLength(1);
      expect(committed[0]!.events).toEqual([stageOpened(index)]);
      expect(row.state.collected.greeting!.openedStages).toEqual([index]);
      // Recorded under the run's own lease, in the transaction that commits it.
      expect(mocks.lease).toHaveBeenCalledWith(
        input.sessionId,
        input.workerId,
        input.attempt,
        mocks.db,
      );
    });

    it('records it for a reply to a learner message as well as for the entry reply', async () => {
      const config = await turn(TEACH, 'learner');
      await config.settle([user('Can you help?'), say('Of course.')]);
      expect(committed.map((transition) => transition.events[0]?.type)).toEqual(['stage.opened']);
    });

    it('records nothing for a turn without a reply', async () => {
      const config = await turn(TEACH);
      const reads = mocks.get.mock.calls.length;
      await config.settle([entered, assistant([])]);
      await config.settle([entered, call('wb_open'), result('wb_open')]);
      expect(committed).toEqual([]);
      // It does not even look the study up.
      expect(mocks.get).toHaveBeenCalledTimes(reads);
    });

    it('records it once', async () => {
      const config = await turn(TEACH);
      await config.settle(answered);
      await config.settle(answered);
      expect(committed).toHaveLength(1);
    });

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ])('waits in %s until the saved files hold the work of the step', async (_step, index) => {
      const config = await turn(index);
      // The model said it wrote, and a tool said so too; the files decide. An opening that
      // saved nothing is not reported as done: the step would have no exit.
      await expect(config.settle(wrote())).rejects.toMatchObject(NOT_WRITTEN);
      expect(committed).toEqual([]);
      // It read the files once more before giving up, and no record of edits at all.
      expect(workReads(index)).toBe(2);
      expect(editRecordReads()).toEqual([]);

      // The work reaches the files without this role's tools; the next look finds it.
      disk[work(index)[0]] = work(index)[1];
      await config.settle(answered);
      expect(workReads(index)).toBe(3);
      expect(committed).toHaveLength(1);
      expect(committed[0]!.events).toEqual([stageOpened(index)]);
      expect(row.state.collected.greeting!.openedStages).toEqual([index]);
    });

    it.each([PLAN, CODE])(
      'leaves step %i unopened, without failing, when a learner message was answered first',
      async (index) => {
        const asked = await turn(index, 'learner');
        // A question may be answered before the work exists.
        await expect(asked.settle(answered)).resolves.toBeUndefined();
        expect(committed).toEqual([]);
        expect(row.state.collected.greeting!.openedStages).toBeUndefined();
        expect(workReads(index)).toBe(2);
        // Any later turn that finds the work opens the step, not only the entry turn.
        disk[work(index)[0]] = work(index)[1];
        await asked.settle(answered);
        expect(events()).toEqual([stageOpened(index)]);
      },
    );

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ])(
      'opens the %s step for files that held the work before the turn began',
      async (_s, index) => {
        saved = Object.fromEntries([work(index)]);
        const config = await turn(index);
        // The reply wrote nothing, and nothing had to be written again.
        await config.settle(answered);
        expect(committed).toHaveLength(1);
        expect(committed[0]!.events).toEqual([stageOpened(index)]);
        // Known since the run was set up: opening the step read nothing more.
        expect(workReads(index)).toBe(1);
      },
    );

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ])('opens the %s step after the role’s own write changed the file', async (_step, index) => {
      const config = await turn(index);
      await write(config, ...work(index));
      expect(recordedEdits()).toEqual([work(index)[0]]);
      await config.settle(wrote());
      expect(events()).toEqual([stageOpened(index)]);
      expect(row.state.collected.greeting!.openedStages).toEqual([index]);
      expect(workReads(index)).toBe(1);
    });

    it.each([
      ['decisions', DECIDE],
      ['tests', TESTS],
    ])(
      'records nothing in %s, which the learner leaves through its own controls',
      async (_s, index) => {
        saved = { 'src/greeting.py': WRITTEN_CODE };
        const config = await turn(index);
        await config.settle(answered);
        expect(committed).toEqual([]);
        expect(row.state.collected.greeting!.openedStages).toBeUndefined();
      },
    );

    it('records nothing when the learner has moved on, or the project has ended', async () => {
      const config = await turn(TEACH);
      row = {
        ...row,
        state: { ...row.state, position: { ...row.state.position, stageIndex: DECIDE } },
      };
      await config.settle(answered);
      expect(committed).toEqual([]);

      const recap = await turn(RECAP);
      row = { ...row, state: { ...row.state, status: 'completed' } };
      await recap.settle(answered);
      expect(committed).toEqual([]);
    });

    it('records nothing when the step is already open', async () => {
      const config = await turn(TEACH);
      // Opened meanwhile, by another attempt of the same turn.
      row.state.collected.greeting!.openedStages = [TEACH];
      await config.settle(answered);
      expect(committed).toEqual([]);
    });

    it('fails rather than record under a lease the run no longer holds', async () => {
      const config = await turn(TEACH);
      mocks.lease.mockRejectedValue(new Error('lease lost'));
      await expect(config.settle(answered)).rejects.toThrow('lease lost');
      expect(committed).toEqual([]);
    });
  });

  describe('the saved files of a plan or code step, as the host reads them', () => {
    it('reads PLAN.md for a plan step and every project file for a code step', async () => {
      await turn(PLAN);
      // The read can be cancelled with the run.
      expect(mocks.sandbox.readText.mock.calls).toEqual([[ENVIRONMENT, 'PLAN.md', input.signal]]);
      expect(mocks.sandbox.listFiles).not.toHaveBeenCalled();
      expect(mocks.sandbox.readTexts).not.toHaveBeenCalled();

      // A source file the learner added is part of the project; a stray file is not.
      saved = { 'src/util.py': 'def trim(name): ...\n', 'notes.bin': 'stray' };
      const config = await turn(CODE);
      expect(mocks.sandbox.readTexts.mock.calls).toEqual([
        [ENVIRONMENT, ['PLAN.md', 'src/greeting.py', 'src/util.py'], input.signal],
      ]);
      // The added file is the only change since the plan was accepted, and it counts.
      expect(await config.continuation(answered)).toBeNull();
    });

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ])('tells the %s role in the request tail once the work is saved', async (step, index) => {
      const config = await turn(index);
      const exit = async () => {
        const streamFn = vi.fn<StreamFn>();
        await withTeachingRequest(
          streamFn,
          config.historyWindow,
          config.liveContext,
        )(model, {
          systemPrompt: config.systemPrompt,
          messages: [entered],
        });
        const sent = streamFn.mock.calls[0]![1];
        // The fact changes within a turn, so it rides in the tail and the head stays stable.
        expect(sent.systemPrompt).toBe(config.systemPrompt);
        const tail = requestStateTail(sent);
        // The live facts are one line of JSON; quoted learner choices may follow it.
        const facts = tail.slice(tail.indexOf('{"productContext"')).split('\n')[0]!;
        return JSON.parse(facts).productContext.current.exit;
      };
      const before = await exit();
      expect(before.showing).toBe(false);
      expect(before).not.toHaveProperty('appearsWithThisReply');
      expect(before.waitingFor).toBe(waiting(step));

      // The role's own write lands between two requests of the turn.
      await write(config, ...work(index));
      const after = await exit();
      expect(after.showing).toBe(false);
      expect(after.appearsWithThisReply).toBe(true);
      expect(after.waitingFor).toBe(isSaved(step));

      // Files that held the work before the turn began are known from its first request on.
      saved = Object.fromEntries([work(index)]);
      const retried = await turn(index);
      expect(await exitFacts(retried)).toEqual({
        showing: false,
        appearsWithThisReply: true,
        waitingFor: isSaved(step),
      });
      // The system prompt does not depend on it.
      expect(retried.systemPrompt).toBe(config.systemPrompt);
    });

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ])(
      'does not promise the %s role the button for a write that saved nothing',
      async (step, index) => {
        const config = await turn(index);
        const [path] = work(index);
        await write(config, path, disk[path]!);
        expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting(step) });
      },
    );

    it.each([
      ['the plan', PLAN, 0],
      ['a later plan', PLAN, 1],
      ['the code', CODE, 0],
    ])(
      'judges a restored workspace by its files when they hold %s',
      async (_step, index, milestoneIndex) => {
        // The latest restore moved progress back to this step, so every recorded edit of it is
        // older than the restore. The checkpoint it restored already contained the work.
        mocks.get.mockImplementation(async () => ({
          ...row,
          environment_recovery: {
            requestId: 'restored',
            progressReset: true,
            progressResetAt: '2026-11-30T08:15:30.123Z',
          },
        }));
        saved = Object.fromEntries([work(index, milestoneIndex)]);
        const config = await turn(index, 'entry', false, milestoneIndex);
        const step = index === PLAN ? 'plan' : 'code';
        // Said from the first request: the tutor is not made to write it again.
        expect(await exitFacts(config)).toEqual({
          showing: false,
          appearsWithThisReply: true,
          waitingFor: isSaved(step),
        });
        expect(await config.continuation(answered)).toBeNull();
        await config.settle(answered);
        expect(events()).toEqual([
          stageOpened(index, project.definition.milestones[milestoneIndex]!.id),
        ]);
        expect(mocks.sandbox.compareAndWriteText).not.toHaveBeenCalled();
        expect(editRecordReads()).toEqual([]);
      },
    );

    it.each([
      ['the plan', PLAN, 0],
      ['a later plan', PLAN, 1],
      ['the code', CODE, 0],
    ])(
      'judges a restored workspace by its files when they do not hold %s',
      async (_step, index, milestoneIndex) => {
        // This restore kept progress, and edits of the step are still on record (see
        // beforeEach). The restored files are the ones the step began with.
        mocks.get.mockImplementation(async () => ({
          ...row,
          environment_recovery: { requestId: 'restored', progressReset: false },
        }));
        const config = await turn(index, 'entry', false, milestoneIndex);
        const step = index === PLAN ? 'plan' : 'code';
        expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting(step) });
        expect(await config.continuation(answered)).toContain('has not been written');
        await expect(config.settle(answered)).rejects.toMatchObject(NOT_WRITTEN);
        expect(events()).toEqual([]);
        expect(editRecordReads()).toEqual([]);
      },
    );

    it('stops setting the run up when it is cancelled while the files are read', async () => {
      await turn(PLAN);
      const controller = new AbortController();
      mocks.sandbox.readText.mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('read interrupted');
      });
      // A cancelled read says nothing about the files, so it is not taken as "no work".
      await expect(teachingRunnerConfig({ ...input, signal: controller.signal })).rejects.toThrow(
        'read interrupted',
      );
    });

    it.each([PLAN, CODE])(
      'owes the work of step %i, reading nothing, when the study has no environment',
      async (index) => {
        mocks.get.mockImplementation(async () => ({ ...row, environment_id: null }));
        const config = await turn(index);
        expect(await config.continuation(answered)).toContain('has not been written');
        await expect(config.settle(answered)).rejects.toMatchObject(NOT_WRITTEN);
        expect(mocks.grant).not.toHaveBeenCalled();
        expect(workReads(index)).toBe(0);
      },
    );

    it('does not look at the files once the step is open', async () => {
      for (const index of [PLAN, CODE]) {
        saved = Object.fromEntries([work(index)]);
        const config = await turn(index, 'learner', true);
        // The button is already there; nothing about this reply makes it appear.
        const exit = await exitFacts(config);
        expect(exit.showing).toBe(true);
        expect(exit).not.toHaveProperty('appearsWithThisReply');
        expect(exit).not.toHaveProperty('waitingFor');
        await config.settle(answered);
        expect(workReads(index)).toBe(0);
      }
      expect(mocks.sandbox.listFiles).not.toHaveBeenCalled();
      expect(committed).toEqual([]);
      expect(editRecordReads()).toEqual([]);
    });
  });

  describe('the work of a plan or code step, followed through the role’s own writes', () => {
    /** Every host decision says the work is owed, and the files agree. Nothing is recorded. */
    async function expectOwed(config: Config, step: 'plan' | 'code', milestoneId = 'greeting') {
      expect(workOnDisk()).toBe(false);
      expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting(step) });
      expect(await config.continuation(answered)).toContain(
        'has not been written in this step yet',
      );
      await expect(config.settle(answered)).rejects.toMatchObject(NOT_WRITTEN);
      expect(events()).toEqual([]);
      expect(row.state.collected[milestoneId]!.openedStages).toBeUndefined();
    }
    /** The work is in the files and the host says so, before anything is recorded. */
    async function expectSaved(config: Config, step: 'plan' | 'code') {
      expect(workOnDisk()).toBe(true);
      expect(await exitFacts(config)).toEqual({
        showing: false,
        appearsWithThisReply: true,
        waitingFor: isSaved(step),
      });
      expect(await config.continuation(answered)).toBeNull();
    }

    it.each([
      ['spaces and newlines', ' \n\t\n'],
      ['a single newline', '\n'],
    ])('still owes the plan when the planner saved only %s', async (_case, text) => {
      const config = await turn(PLAN);
      expect(disk['PLAN.md']).toBe('');
      // The write does change the file and is recorded as an edit. It is still no plan.
      expect(await write(config, 'PLAN.md', text)).toMatchObject({ written: true, changed: true });
      expect(recordedEdits()).toEqual(['PLAN.md']);
      expect(disk['PLAN.md']).toBe(text);
      await expectOwed(config, 'plan');
    });

    it.each([
      ['emptied', ''],
      ['blanked', ' \n'],
    ])('owes the plan again once the planner %s what it wrote', async (_case, text) => {
      const config = await turn(PLAN);
      await write(config, ...work(PLAN));
      await expectSaved(config, 'plan');
      expect(await write(config, 'PLAN.md', text)).toMatchObject({ changed: true });
      await expectOwed(config, 'plan');
      // Following the writes read nothing; the second read is the one before giving up.
      expect(workReads(PLAN)).toBe(2);
    });

    it('owes a later plan again once the planner put the accepted plan back', async () => {
      const config = await turn(PLAN, 'entry', false, 1);
      expect(disk['PLAN.md']).toBe(PLANS[0]);
      await write(config, 'PLAN.md', PLANS[1]!);
      await expectSaved(config, 'plan');
      // Back to exactly what the previous milestone was accepted with.
      expect(await write(config, 'PLAN.md', PLANS[0]!)).toMatchObject({ changed: true });
      expect(digest(disk['PLAN.md']!)).toBe(row.state.collected.greeting!.plan!.contentHash);
      await expectOwed(config, 'plan', 'normalize');
    });

    it.each<[string, (config: Config) => Promise<unknown>]>([
      ['emptied', (config) => write(config, 'src/greeting.py', '')],
      ['blanked', (config) => write(config, 'src/greeting.py', '\n  \n')],
      ['deleted', (config) => remove(config, 'src/greeting.py')],
    ])('owes the code again once the coder %s the only source file', async (_case, undo) => {
      const config = await turn(CODE);
      await write(config, ...work(CODE));
      await expectSaved(config, 'code');
      await undo(config);
      // The files are not the ones the plan was accepted with; there is just no code in them.
      expect(filesFingerprint(disk)).not.toBe(
        row.state.collected.greeting!.plan!.workspaceRevisionId,
      );
      await expectOwed(config, 'code');
      expect(workReads(CODE)).toBe(2);
    });

    it('owes the code once the coder put the files back as the plan was accepted with', async () => {
      // Edited before the turn began: the run starts with the work in the files.
      saved = { 'src/greeting.py': WRITTEN_CODE };
      const config = await turn(CODE);
      await expectSaved(config, 'code');
      expect(await write(config, 'src/greeting.py', STARTER_CODE)).toMatchObject({ changed: true });
      // There is code in the files, and it is the code the step began with.
      expect(filesFingerprint(disk)).toBe(row.state.collected.greeting!.plan!.workspaceRevisionId);
      await expectOwed(config, 'code');
    });

    it('owes the code once the coder deleted the one file added since the plan was accepted', async () => {
      saved = { 'src/util.py': 'def trim(name): ...\n' };
      const config = await turn(CODE);
      await expectSaved(config, 'code');
      await remove(config, 'src/util.py');
      expect(Object.keys(disk).sort()).toEqual(['PLAN.md', 'src/greeting.py']);
      await expectOwed(config, 'code');
    });

    it('follows a source file that is renamed, and renamed back', async () => {
      const config = await turn(CODE);
      await rename(config, 'src/greeting.py', 'src/hello.py');
      expect(Object.keys(disk).sort()).toEqual(['PLAN.md', 'src/hello.py']);
      // The same code under another name is a change since the plan was accepted.
      await expectSaved(config, 'code');
      expect(workReads(CODE)).toBe(1);
      await rename(config, 'src/hello.py', 'src/greeting.py');
      await expectOwed(config, 'code');
    });

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ] as const)(
      'opens the %s step when the work is saved again after it was taken away',
      async (step, index) => {
        const config = await turn(index);
        const [path, text] = work(index);
        await write(config, path, text);
        await write(config, path, '');
        expect(await config.continuation(answered)).toContain('has not been written');
        await write(config, path, text);
        await expectSaved(config, step);
        await config.settle(wrote());
        expect(events()).toEqual([stageOpened(index)]);
        // Known from the writes as they happened: the files were read once, at the start.
        expect(workReads(index)).toBe(1);
      },
    );

    it.each([PLAN, CODE])(
      'leaves step %i unopened, without failing, when a reply to the learner took the work away',
      async (index) => {
        const config = await turn(index, 'learner');
        const [path, text] = work(index);
        await write(config, path, text);
        await write(config, path, '');
        expect(workOnDisk()).toBe(false);
        expect(await exitFacts(config)).not.toHaveProperty('appearsWithThisReply');
        // Only the opening of a step is asked for its work.
        expect(await config.continuation(answered)).toBeNull();
        await expect(config.settle(answered)).resolves.toBeUndefined();
        expect(events()).toEqual([]);
        expect(row.state.collected.greeting!.openedStages).toBeUndefined();
      },
    );
  });

  describe('the instruction of a continuation, from one request of its pass to the next', () => {
    /** The result of a write that saved something, as the transcript keeps it. */
    const changedWrite = (id: string): Message => ({
      ...result('write_file', false, id),
      content: [{ type: 'text', text: '{"written":true,"changed":true}' }],
    });
    /** The run ended with a reply and is given one more pass with what `continuation` asks. */
    async function continued(config: Config, ended: Message[] = answered) {
      const instruction = await config.continuation(ended);
      if (!instruction) throw new Error('nothing is owed');
      const agent = agentWith(ended);
      expect(prepareTeachingContinuation(agent, config.historyWindow, instruction)).toBe(true);
      return { instruction, messages: agent.state.messages as Message[] };
    }

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ])('keeps asking for the %s whatever the transcript says was written', async (_step, index) => {
      const config = await turn(index);
      const { instruction, messages } = await continued(config);
      expect(instruction).toContain('has not been written in this step yet');
      // The pass spoke, and the transcript holds a write that succeeded and changed a file.
      const transcript = [
        ...messages,
        call('write_file', 'w', 'Writing it now.'),
        changedWrite('w'),
      ];
      expect(teachingTurn(transcript).spoke).toBe(true);
      expect(await carried(config, instruction, transcript)).toBe(1);
      expect(config.historyWindow.continuationInstruction).toBe(instruction);
      // The files hold no work, whatever the transcript shows; the tail agrees with them.
      expect(workOnDisk()).toBe(false);
      expect(await tailOf(config, transcript)).not.toContain('appearsWithThisReply');
    });

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ])('stops asking for the %s at the moment a write makes it exist', async (_step, index) => {
      const config = await turn(index);
      const { instruction, messages } = await continued(config);
      expect(await carried(config, instruction, messages)).toBe(1);
      await write(config, ...work(index));
      expect(workOnDisk()).toBe(true);
      expect(config.historyWindow.continuationInstruction).toBeUndefined();
      const tail = await tailOf(config, messages);
      expect(tail).not.toContain(instruction);
      expect(tail).toContain('"appearsWithThisReply":true');
      // What the learner already saw is still quoted, so it is not said twice.
      expect(tail).toContain(JSON.stringify('Here is what this step is about.'));
    });

    it('stops asking for the code when the coder creates a source file', async () => {
      const config = await turn(CODE);
      const { instruction, messages } = await continued(config);
      await callTool(config, 'manage_file', {
        action: 'create',
        path: 'src/util.py',
        text: 'def trim(name):\n    return name.strip()\n',
      });
      expect(workOnDisk()).toBe(true);
      expect(await carried(config, instruction, messages)).toBe(0);
    });

    it.each<[string, string, (config: Config) => Promise<Record<string, unknown>>, boolean]>([
      ['plan', 'saved only whitespace', (config) => write(config, 'PLAN.md', ' \n'), true],
      ['plan', 'saved what was already there', (config) => write(config, 'PLAN.md', ''), false],
      ['code', 'blanked the source file', (config) => write(config, 'src/greeting.py', ''), true],
      [
        'code',
        'saved the source file as it was',
        (config) => write(config, 'src/greeting.py', STARTER_CODE),
        false,
      ],
    ])('keeps asking for the %s after a write that %s', async (step, _case, change, changed) => {
      const index = step === 'plan' ? PLAN : CODE;
      const config = await turn(index);
      const { instruction, messages } = await continued(config);
      expect(await change(config)).toMatchObject({ written: true, changed });
      expect(workOnDisk()).toBe(false);
      expect(config.historyWindow.continuationInstruction).toBe(instruction);
      expect(await carried(config, instruction, messages)).toBe(1);
      // The write that does bring the work withdraws it.
      await write(config, ...work(index));
      expect(await carried(config, instruction, messages)).toBe(0);
    });

    it('stops asking for a reply once the turn has one', async () => {
      const config = await turn(TEACH);
      const silent = [entered, assistant([])];
      const { instruction, messages } = await continued(config, silent);
      expect(instruction).toContain('without any text for the learner');
      expect(await carried(config, instruction, messages)).toBe(1);
      // Thinking, tool calls and what tools return are not the reply it asks for.
      const working = [
        ...messages,
        assistant(
          [
            { type: 'thinking', thinking: 'Consider.' },
            { type: 'toolCall', id: 'open', name: 'wb_open', arguments: {} },
          ],
          'toolUse',
        ),
        result('wb_open', false, 'open'),
      ];
      expect(await carried(config, instruction, working)).toBe(1);
      expect(config.historyWindow.continuationInstruction).toBe(instruction);
      // Words were said beside a tool call: the next request of the pass no longer asks.
      const spoken = [
        ...messages,
        call('wb_open', 'open', 'Look at the board.'),
        result('wb_open', false, 'open'),
      ];
      expect(await carried(config, instruction, spoken)).toBe(0);
      expect(config.historyWindow.continuationInstruction).toBeUndefined();
    });

    it.each([
      ['plan', PLAN],
      ['code', CODE],
    ])('keeps asking for a reply after the %s was saved without a word', async (_step, index) => {
      const config = await turn(index);
      const { instruction, messages } = await continued(config, [entered, assistant([])]);
      expect(instruction).toContain('without any text for the learner');
      await write(config, ...work(index));
      expect(workOnDisk()).toBe(true);
      // Saved work withdraws the instruction that asks for work, not the one that asks for words.
      const transcript = [...messages, call('write_file', 'w'), changedWrite('w')];
      expect(config.historyWindow.continuationInstruction).toBe(instruction);
      expect(await carried(config, instruction, transcript)).toBe(1);
      expect(await config.continuation(transcript)).toBe(instruction);
    });
  });

  describe('a plan or code step whose files could not be read', () => {
    describe.each<[step: 'plan' | 'code', problem: string, failOnce: () => void]>([
      [
        'plan',
        'the read fails',
        () => mocks.sandbox.readText.mockRejectedValueOnce(new Error('unreachable')),
      ],
      ['plan', 'project access is being renewed', () => mocks.grant.mockResolvedValueOnce(null)],
      [
        'code',
        'the files cannot be listed',
        () => mocks.sandbox.listFiles.mockRejectedValueOnce(new Error('unreachable')),
      ],
      [
        'code',
        'the read fails',
        () => mocks.sandbox.readTexts.mockRejectedValueOnce(new Error('unreachable')),
      ],
      [
        'code',
        'a listed file is gone when read',
        () => mocks.sandbox.readTexts.mockResolvedValueOnce({ 'PLAN.md': PLANS[0] }),
      ],
      [
        'code',
        'the sandbox refuses the request for another reason than a snapshot limit',
        () =>
          mocks.sandbox.readTexts.mockRejectedValueOnce(
            sandboxInvalid('This path is outside the project source files.', 'PBL_SOURCE_PATH'),
          ),
      ],
    ])('the %s, when %s while the run is set up', (step, _problem, failOnce) => {
      const index = step === 'plan' ? PLAN : CODE;
      /** The run is set up although its one look at the files failed. */
      async function unread(holdsWork: boolean) {
        saved = holdsWork ? Object.fromEntries([work(index)]) : {};
        failOnce();
        const config = await turn(index);
        expect(workOnDisk()).toBe(holdsWork);
        return config;
      }

      it.each([true, false])(
        'is not promised, and is read again before deciding what the opening owes (work in the files: %s)',
        async (holdsWork) => {
          const config = await unread(holdsWork);
          const looked = workReads(index);
          // Not known to be saved, so the button is not promised.
          expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting(step) });
          // A turn without a reply is owed one first; that needs no look at the files.
          expect(await config.continuation([entered, assistant([])])).toContain(
            'without any text for the learner',
          );
          expect(workReads(index)).toBe(looked);
          // Nothing is asked for on a guess: the files are read again, and they decide.
          const owed = await config.continuation(answered);
          expect(workReads(index)).toBe(looked + 1);
          if (holdsWork) {
            expect(owed).toBeNull();
            expect(await exitFacts(config)).toEqual({
              showing: false,
              appearsWithThisReply: true,
              waitingFor: isSaved(step),
            });
          } else {
            expect(owed).toContain('has not been written in this step yet');
            expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting(step) });
          }
          // Known now, so the question is not put to the sandbox a second time.
          await config.continuation(answered);
          expect(workReads(index)).toBe(looked + 1);
        },
      );

      it('opens the step when the read before recording finds the work', async () => {
        const config = await unread(true);
        await config.settle(answered);
        expect(events()).toEqual([stageOpened(index)]);
      });

      it('fails the opening as not written when that read finds no work', async () => {
        const config = await unread(false);
        await expect(config.settle(answered)).rejects.toMatchObject(NOT_WRITTEN);
        expect(events()).toEqual([]);
      });
    });

    describe.each<[step: 'plan' | 'code', problem: string, read: () => typeof mocks.query]>([
      ['plan', 'PLAN.md cannot be read', () => mocks.sandbox.readText],
      ['code', 'the files cannot be listed', () => mocks.sandbox.listFiles],
      ['code', 'the files cannot be read', () => mocks.sandbox.readTexts],
    ])('the %s, while %s at all', (step, _problem, read) => {
      const index = step === 'plan' ? PLAN : CODE;

      it('fails the opening with the read error itself', async () => {
        const cause = new Error('sandbox unreachable');
        // The work is there, and stays unread.
        saved = Object.fromEntries([work(index)]);
        read().mockRejectedValue(cause);
        const config = await turn(index);
        expect(workOnDisk()).toBe(true);
        expect(read()).toHaveBeenCalledTimes(1);
        // Read again, still unreadable: the tutor is not told to write what may well be there.
        expect(await config.continuation(answered)).toBeNull();
        expect(read()).toHaveBeenCalledTimes(2);
        // The run fails for the reason the files could not be read, not as "not written".
        await expect(config.settle(answered)).rejects.toBe(cause);
        // It did try once more before giving up.
        expect(read()).toHaveBeenCalledTimes(3);
        expect(events()).toEqual([]);
        expect(row.state.collected.greeting!.openedStages).toBeUndefined();
      });

      it('leaves the step unopened, without failing, after a reply to a learner message', async () => {
        saved = Object.fromEntries([work(index)]);
        read().mockRejectedValue(new Error('sandbox unreachable'));
        const config = await turn(index, 'learner');
        await expect(config.settle(answered)).resolves.toBeUndefined();
        expect(read()).toHaveBeenCalledTimes(2);
        expect(events()).toEqual([]);
        expect(row.state.collected.greeting!.openedStages).toBeUndefined();
      });
    });

    it.each([PLAN, CODE])(
      'reports a failed last read of step %i as itself, though an earlier read found no work',
      async (index) => {
        const config = await turn(index);
        expect(await config.continuation(answered)).toContain('has not been written');
        // Access to the project lapsed before the reply was recorded.
        mocks.grant.mockResolvedValue(null);
        const failure = await config.settle(answered).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(SandboxError);
        expect(failure).toMatchObject({
          status: 409,
          message: 'Project access expired. Send a new teaching message to renew access.',
        });
        expect(events()).toEqual([]);
      },
    );

    it('takes a PLAN.md that does not exist as a plan not written, not as a failed read', async () => {
      absent = ['PLAN.md'];
      const config = await turn(PLAN);
      expect(disk).not.toHaveProperty('PLAN.md');
      expect(mocks.sandbox.readText.mock.calls).toEqual([[ENVIRONMENT, 'PLAN.md', input.signal]]);
      await expect(mocks.sandbox.readText.mock.results[0]!.value).rejects.toMatchObject({
        code: 'SANDBOX_FILE_NOT_FOUND',
      });
      expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting('plan') });
      expect(await config.continuation(answered)).toContain(
        'PLAN.md has not been written in this step yet',
      );
      await expect(config.settle(answered)).rejects.toMatchObject(NOT_WRITTEN);
      expect(events()).toEqual([]);
      // Once the file exists and holds a plan, the same run opens the step.
      disk['PLAN.md'] = PLANS[0]!;
      await config.settle(answered);
      expect(events()).toEqual([stageOpened(PLAN)]);
    });

    it.each<[string, () => void]>([
      [
        'a file is too large to read',
        () =>
          mocks.sandbox.readTexts.mockRejectedValue(
            new SandboxError('SANDBOX_FILE_TOO_LARGE', 413, 'Text files are limited to 1 MiB.'),
          ),
      ],
      [
        'a file is not text',
        () =>
          mocks.sandbox.readTexts.mockRejectedValue(
            new SandboxError('SANDBOX_FILE_ENCODING', 422, 'The file is not UTF-8 text.'),
          ),
      ],
      [
        'the sandbox reports more source files than a project may have',
        () =>
          mocks.sandbox.readTexts.mockRejectedValue(
            sandboxInvalid(
              'Learning projects support at most 256 source files.',
              'PBL_SOURCE_COUNT',
            ),
          ),
      ],
      [
        // Counted by the host itself as it lists them.
        'there are more source files than a project may have',
        () =>
          mocks.sandbox.listFiles.mockImplementation(async () =>
            Array.from({ length: 257 }, (_, index) => ({ path: `src/file${index}.py` })),
          ),
      ],
    ])('takes the code as saved when %s', async (_case, limit) => {
      limit();
      const config = await turn(CODE);
      // The files exist; no snapshot can take them, and the exit names the limit they break.
      expect(await exitFacts(config)).toEqual({
        showing: false,
        appearsWithThisReply: true,
        waitingFor: isSaved('code'),
      });
      // Told to write, the tutor would write them again.
      expect(await config.continuation(answered)).toBeNull();
      const looks = () => [
        mocks.sandbox.listFiles.mock.calls.length,
        mocks.sandbox.readTexts.mock.calls.length,
      ];
      const before = looks();
      await config.settle(answered);
      expect(events()).toEqual([stageOpened(CODE)]);
      // Settled as it stood: the files were not read a second time.
      expect(looks()).toEqual(before);
    });

    it.each<[string, () => SandboxError]>([
      [
        // The sandbox answers this way for a file it cannot reach, and when it is itself in
        // trouble (a full disk, a failed transfer).
        'the sandbox refuses to read a file',
        () => new SandboxError('SANDBOX_FILE_REFUSED', 422, 'The file cannot be read.'),
      ],
      [
        'the read is refused for a size the host did not measure itself',
        () => sandboxInvalid('Learning project sources are too large.', 'PBL_SOURCE_SIZE'),
      ],
    ])('does not take the code as saved when %s', async (_case, refusal) => {
      const cause = refusal();
      saved = Object.fromEntries([work(CODE)]);
      mocks.sandbox.readTexts.mockRejectedValue(cause);
      const config = await turn(CODE);
      expect(workOnDisk()).toBe(true);
      // It proves no file: nothing is promised, nothing is asked for, and no step opens on it.
      expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting('code') });
      expect(await config.continuation(answered)).toBeNull();
      await expect(config.settle(answered)).rejects.toBe(cause);
      expect(events()).toEqual([]);
      // Readable again, the same run finds the work and opens the step.
      mocks.sandbox.readTexts.mockImplementation(async (_environment: string, paths: string[]) =>
        Object.fromEntries(paths.map((path) => [path, disk[path]!])),
      );
      await config.settle(answered);
      expect(events()).toEqual([stageOpened(CODE)]);
    });

    it('takes a PLAN.md too large to read as saved', async () => {
      mocks.sandbox.readText.mockRejectedValue(
        new SandboxError('SANDBOX_FILE_TOO_LARGE', 413, 'Text files are limited to 1 MiB.'),
      );
      const config = await turn(PLAN);
      expect(await exitFacts(config)).toMatchObject({ appearsWithThisReply: true });
      expect(await config.continuation(answered)).toBeNull();
      await config.settle(answered);
      expect(events()).toEqual([stageOpened(PLAN)]);
      expect(workReads(PLAN)).toBe(1);
    });

    it('leaves a cancel during the read at the end of the run to be reported when the run is settled', async () => {
      await turn(CODE);
      const controller = new AbortController();
      // The first look fails, so the end of the run reads the files again.
      mocks.sandbox.readTexts.mockRejectedValueOnce(new Error('unreachable'));
      const config = await teachingRunnerConfig({ ...input, signal: controller.signal });
      mocks.sandbox.readTexts.mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('read interrupted');
      });
      // Asking what the turn still owes never fails the run by itself.
      await expect(config.continuation(answered)).resolves.toBeNull();
      // Settling is where the cancelled run is reported, and nothing is recorded.
      const failure = await config.settle(answered).catch((error: unknown) => error);
      expect(failure).toBeTruthy();
      expect(failure).not.toMatchObject(NOT_WRITTEN);
      expect(events()).toEqual([]);
    });

    it('stops recording when the run is cancelled while the files are read again', async () => {
      await turn(CODE);
      const controller = new AbortController();
      const config = await teachingRunnerConfig({ ...input, signal: controller.signal });
      mocks.sandbox.readTexts.mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('read interrupted');
      });
      // A cancelled read says nothing about the files: neither "not written" nor a step opened.
      const failure = await config.settle(answered).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toMatchObject(NOT_WRITTEN);
      expect(events()).toEqual([]);
    });
  });

  describe('a plan step whose prompt is given PLAN.md', () => {
    /** Every read of PLAN.md so far. Only the host's own look at the work passes the signal. */
    const planReads = () => mocks.sandbox.readText.mock.calls;
    const PROMPT_READ = [ENVIRONMENT, 'PLAN.md'];
    const WORK_READ = [ENVIRONMENT, 'PLAN.md', input.signal];
    beforeEach(() => {
      course = planInPrompt;
    });

    it('judges the text the prompt read, without reading the file a second time', async () => {
      const config = await turn(PLAN);
      expect(planReads()).toEqual([PROMPT_READ]);
      expect(config.historyWindow.initialPlan?.text).toBe('');
      expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting('plan') });
      expect(await config.continuation(answered)).toContain(
        'PLAN.md has not been written in this step yet',
      );
      expect(planReads()).toEqual([PROMPT_READ]);
    });

    it('reads the file once in a course whose plan step is not given it', async () => {
      course = project;
      await turn(PLAN);
      expect(planReads()).toEqual([WORK_READ]);
    });

    it('finds the plan in that text when it is already there', async () => {
      saved = { 'PLAN.md': PLANS[0]! };
      const config = await turn(PLAN);
      expect(await exitFacts(config)).toEqual({
        showing: false,
        appearsWithThisReply: true,
        waitingFor: isSaved('plan'),
      });
      expect(await config.continuation(answered)).toBeNull();
      await config.settle(answered);
      expect(events()).toEqual([stageOpened(PLAN)]);
      expect(planReads()).toEqual([PROMPT_READ]);
    });

    it('finds no plan in a later milestone while that text is the plan accepted before it', async () => {
      const config = await turn(PLAN, 'entry', false, 1);
      expect(config.historyWindow.initialPlan?.text).toBe(PLANS[0]);
      expect(await config.continuation(answered)).toContain('has not been written');
      expect(planReads()).toEqual([PROMPT_READ]);
    });

    it('follows the planner’s writes from that text', async () => {
      const config = await turn(PLAN);
      await write(config, ...work(PLAN));
      expect(await config.continuation(answered)).toBeNull();
      await write(config, 'PLAN.md', '');
      expect(await config.continuation(answered)).toContain('has not been written');
      await write(config, ...work(PLAN));
      await config.settle(wrote());
      expect(events()).toEqual([stageOpened(PLAN)]);
      // The prompt's read is the only one there ever was.
      expect(planReads()).toEqual([PROMPT_READ]);
    });

    it('reads the file itself before deciding that nothing was written', async () => {
      const config = await turn(PLAN);
      await expect(config.settle(answered)).rejects.toMatchObject(NOT_WRITTEN);
      expect(planReads()).toEqual([PROMPT_READ, WORK_READ]);
      expect(events()).toEqual([]);
      // That read is of the file as it is now, not of the text the prompt was given.
      disk['PLAN.md'] = PLANS[0]!;
      await config.settle(answered);
      expect(planReads()).toEqual([PROMPT_READ, WORK_READ, WORK_READ]);
      expect(events()).toEqual([stageOpened(PLAN)]);
    });
  });

  describe('a write to a file the run has not read', () => {
    it('is not followed when the look at the files failed as the run was set up', async () => {
      mocks.sandbox.readTexts.mockRejectedValueOnce(new Error('unreachable'));
      const config = await turn(CODE);
      // Real code is written and the file renamed; with no copy to apply them to, the host
      // still does not know, and promises nothing.
      await write(config, ...work(CODE));
      await rename(config, 'src/greeting.py', 'src/hello.py');
      expect(workOnDisk()).toBe(true);
      expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting('code') });
      expect(workReads(CODE)).toBe(1);
      // The read at the end of the run is what finds the work.
      expect(await config.continuation(answered)).toBeNull();
      expect(workReads(CODE)).toBe(2);
      expect(mocks.sandbox.readTexts.mock.calls[1]).toEqual([
        ENVIRONMENT,
        ['PLAN.md', 'src/hello.py'],
        input.signal,
      ]);
      expect(await exitFacts(config)).toMatchObject({ appearsWithThisReply: true });
      // Found, so recording does not read a third time.
      await config.settle(answered);
      expect(workReads(CODE)).toBe(2);
      expect(events()).toEqual([stageOpened(CODE)]);
    });

    it('stops trusting the copy when a file outside it is renamed, and reads before recording', async () => {
      // The run starts with the work in the files.
      saved = { 'src/greeting.py': WRITTEN_CODE };
      const config = await turn(CODE);
      expect(await exitFacts(config)).toMatchObject({ appearsWithThisReply: true });
      // The workspace then changes without this run seeing it: the copy still holds the work.
      delete disk['src/greeting.py'];
      disk['src/draft.py'] = STARTER_CODE;
      await rename(config, 'src/draft.py', 'src/greeting.py');
      // The files are now exactly the ones the plan was accepted with.
      expect(filesFingerprint(disk)).toBe(row.state.collected.greeting!.plan!.workspaceRevisionId);
      expect(workOnDisk()).toBe(false);
      // Unknown: the button is no longer promised.
      expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting('code') });
      expect(workReads(CODE)).toBe(1);
      // Nothing is asked for on a guess either: the files are read, and they hold no work.
      expect(await config.continuation(answered)).toContain('has not been written');
      expect(workReads(CODE)).toBe(2);
      // Recording reads once more, since the work is still owed, and fails the opening.
      await expect(config.settle(answered)).rejects.toMatchObject(NOT_WRITTEN);
      expect(workReads(CODE)).toBe(3);
      expect(events()).toEqual([]);
    });

    it('finds work the copy never held once a file outside it is renamed', async () => {
      const config = await turn(CODE);
      expect(await config.continuation(answered)).toContain('has not been written');
      // A source file appears without this run seeing it, and the coder renames it.
      disk['src/draft.py'] = WRITTEN_CODE;
      await rename(config, 'src/draft.py', 'src/util.py');
      expect(workOnDisk()).toBe(true);
      // The copy alone would still say "not written"; dropped, it says nothing.
      expect(await exitFacts(config)).not.toHaveProperty('appearsWithThisReply');
      expect(workReads(CODE)).toBe(1);
      // The read at the end of the run finds the work, and the tutor is not asked for it.
      expect(await config.continuation(answered)).toBeNull();
      expect(workReads(CODE)).toBe(2);
      expect(await exitFacts(config)).toMatchObject({ appearsWithThisReply: true });
      await config.settle(answered);
      expect(workReads(CODE)).toBe(2);
      expect(events()).toEqual([stageOpened(CODE)]);
    });

    it('does not follow later writes once the copy is dropped', async () => {
      const config = await turn(CODE);
      disk['src/draft.py'] = '';
      await rename(config, 'src/draft.py', 'src/empty.py');
      // Real code written afterwards is not applied to anything, so nothing is promised yet.
      await write(config, ...work(CODE));
      expect(workOnDisk()).toBe(true);
      expect(await exitFacts(config)).toEqual({ showing: false, waitingFor: waiting('code') });
      await config.settle(answered);
      expect(events()).toEqual([stageOpened(CODE)]);
      expect(workReads(CODE)).toBe(2);
    });
  });

  it('starts a talking step at once and lets a producing step think', async () => {
    expect((await turn(TEACH)).thinkingConfig()).toEqual({ mode: 'disabled' });
    expect((await turn(RECAP)).thinkingConfig()).toEqual({ mode: 'disabled' });
    expect((await turn(PLAN)).thinkingConfig()).toMatchObject({ mode: 'enabled' });
    expect((await turn(CODE)).thinkingConfig()).toMatchObject({ mode: 'enabled' });
    expect((await turn(TEACH, 'learner')).thinkingConfig()).toMatchObject({ mode: 'enabled' });
  });

  it('offers no tool that reports progress or ends the step', async () => {
    for (const index of [TEACH, DECIDE, PLAN, CODE, TESTS, RECAP]) {
      const config = await turn(index);
      expect([...config.allowedToolNames]).toEqual(config.tools.map((tool) => tool.name));
      for (const removed of [
        'read_next_skill',
        'request_skill_review',
        'complete_stage',
        'request_learner_help',
        'respond_to_learner',
      ])
        expect(config.allowedToolNames.has(removed)).toBe(false);
    }
  });
});
