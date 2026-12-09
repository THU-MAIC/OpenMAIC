import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserRuntimeStore } from '@openmaic/storage';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { APP_RUNTIME_PAYLOAD_VALIDATORS } from '@/lib/runtime/payload-validators';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { startOrchestration } from '@/lib/pbl/v3/domain/orchestration/transition';
import { learningView, stageKey } from '@/lib/server/pbl-v3/runtime';
import { teachingRunnerConfig, withTeachingRequest } from '@/lib/server/pbl-v3/runner-tools';
import { baseSkill } from '@/lib/server/pbl-v3/base-skills';
import { pblWhiteboardLayout } from '@/lib/server/pbl-v3/whiteboard-config';
import { requestStateTail } from '@/lib/agent/runtime/request-state-tail';
import { SandboxStore } from '@/lib/server/sandbox/store';
import type { Study, RoleBinding } from '@/lib/server/pbl-v3/store';
import { fourStageProject } from '@/lib/pbl/v3/domain/project/project-schema';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Message,
  type UserMessage,
} from '@earendil-works/pi-ai';
import { buildAgent } from '@/lib/agent/runtime/build-agent';
import type { StreamFn } from '@earendil-works/pi-agent-core';

vi.mock('server-only', () => ({}));
const mocks = vi.hoisted(() => ({
  provider: vi.fn(),
  query: vi.fn(async (sql: string) => ({
    rows: sql.includes(' AS start') ? [{ input: null, start: null }] : [],
  })),
  get: vi.fn(),
  roles: vi.fn(),
  binding: vi.fn(),
  lease: vi.fn(),
  notify: vi.fn(),
  getSession: vi.fn(),
  exclusive: vi.fn(async (_id, work) => work()),
}));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: mocks.provider,
}));
vi.mock('@/lib/server/agent-runtime/event-notify-bus', () => ({
  notifyDurableAgentEvent: mocks.notify,
}));
vi.mock('@/lib/server/agent-runtime/store', () => ({
  getAgentSessionStore: async () => ({
    listUserMessages: async () => [],
    assertActiveLease: mocks.lease,
    getSession: mocks.getSession,
  }),
}));
vi.mock('@/lib/server/pbl-v3/store', () => ({
  LearningStore: {
    open: async () => ({
      pool: { query: mocks.query },
      get: mocks.get,
      roles: mocks.roles,
      binding: mocks.binding,
      hasSeenOnboarding: async () => true,
      waitForExclusive: mocks.exclusive,
    }),
  },
}));

let row: Study, binding: RoleBinding;
const principal = { ownerId: 'owner' } as OwnerPrincipal;
const request = {
  sessionId: 'role-session',
  ownerId: 'owner',
  workerId: 'worker',
  attempt: 1,
  signal: new AbortController().signal,
};
beforeEach(() => {
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', undefined);
  Object.assign(globalThis, { IDBKeyRange });
  const project = installedProject({ id: 'greeting-python', version: '1.0.0' });
  row = {
    id: 'study',
    owner_id: 'owner',
    stage_id: 'real-classroom-stage',
    project_id: project.ref.id,
    project_version: project.ref.version,
    project,
    revision: 0,
    state: startOrchestration(project.definition).state,
    environment_id: null,
    evaluation: null,
  } as Study;
  binding = {
    session_id: 'role-session',
    study_id: row.id,
    role: 'discussion',
    stage_key: stageKey(row),
    feedback_seq: 0,
  } as RoleBinding;
  mocks.get.mockReset().mockImplementation(async (_id, ownerId) => {
    if (ownerId !== row.owner_id) throw new Error('wrong owner');
    return row;
  });
  mocks.roles.mockReset().mockResolvedValue([]);
  mocks.binding.mockReset().mockResolvedValue(binding);
  mocks.query.mockClear();
  mocks.provider.mockReset().mockResolvedValue({
    pool: { query: vi.fn().mockResolvedValue({ rows: [] }) },
    runtimeStore: new BrowserRuntimeStore({
      indexedDB: new IDBFactory(),
      payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
    }),
  });
  mocks.lease.mockReset().mockResolvedValue(undefined);
  mocks.notify.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

// Tools a role has only while it teaches at the whiteboard.
const boardTool = (name: string) => /^(wb_|point_at_)|^cue_user$/.test(name);
function assistant(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'test',
    model: 'test',
    stopReason: content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop',
    timestamp: 2,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

it('disabled registration, prompt and LearningView are byte-identical to the unset flag and never open RuntimeStore', async () => {
  const baseline = await teachingRunnerConfig(request);
  const view = await learningView(principal, row.id);
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'false');
  const disabled = await teachingRunnerConfig(request);
  expect(
    disabled.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
  ).toEqual(
    baseline.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
  );
  expect(disabled.systemPrompt).toBe(baseline.systemPrompt);
  expect(disabled.initialContext).toBe(baseline.initialContext);
  expect(JSON.stringify(await learningView(principal, row.id))).toBe(JSON.stringify(view));
  expect(view).not.toHaveProperty('explainBoard');
  // Disabled, nothing the model is sent mentions the board: tools, prompt, run context or tail.
  expect(baseline.tools.filter((t) => boardTool(t.name))).toEqual([]);
  expect(baseline.systemPrompt).not.toContain(baseSkill('pbl-explanation'));
  expect(baseline.systemPrompt).not.toContain(pblWhiteboardLayout);
  expect(baseline.initialContext).not.toMatch(/whiteboard|wb_/i);
  const live = await disabled.liveContext();
  expect(JSON.parse(live)).not.toHaveProperty('pblWhiteboardTail');
  expect(live).not.toMatch(/whiteboard|wb_/i);
  expect(mocks.provider).not.toHaveBeenCalled();
});

it('enabling adds the board guidance, the board tools and the board tail, and changes nothing else', async () => {
  const disabled = await teachingRunnerConfig(request);
  const off = JSON.parse(await disabled.liveContext());
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'true');
  const enabled = await teachingRunnerConfig(request);
  const board = `\n\n${pblWhiteboardLayout}`;
  expect(enabled.systemPrompt.split(board)).toHaveLength(2);
  expect(enabled.systemPrompt.replace(board, () => '')).toBe(disabled.systemPrompt);
  expect(enabled.initialContext).toBe(disabled.initialContext);
  // Every tool the role had stays as it was; the additions are the board's own.
  const shape = (t: (typeof enabled.tools)[number]) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  });
  expect(enabled.tools.filter((t) => !boardTool(t.name)).map(shape)).toEqual(
    disabled.tools.map(shape),
  );
  expect(enabled.tools.filter((t) => boardTool(t.name)).length).toBeGreaterThan(0);
  // The same holds for the request tail: the board is the one addition, and the role is
  // told about the tools it now has.
  const { pblWhiteboardTail, ...on } = JSON.parse(await enabled.liveContext());
  expect(pblWhiteboardTail).toContain('"lastSeq":null');
  expect(on.productContext.current.tools.filter((name: string) => !boardTool(name))).toEqual(
    off.productContext.current.tools,
  );
  on.productContext.current.tools = off.productContext.current.tools;
  expect(on).toEqual(off);
});

it.each(['mentor', 'discussion', 'planner', 'coder'] as const)(
  'registers the board tools, with open and close, for %s',
  async (role) => {
    binding.role = role;
    vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', '1');
    const config = await teachingRunnerConfig(request);
    const tools = config.tools.filter((t) => t.name.startsWith('wb_'));
    expect(tools).toHaveLength(13);
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['wb_open', 'wb_close']));
    expect(JSON.stringify(tools.map((t) => t.parameters))).not.toContain('expectedLastSeq');
    expect(config.systemPrompt).toContain('wb_read({includeGuide: true})');
    expect(config.systemPrompt).not.toContain(baseSkill('pbl-explanation'));
  },
);

it('LearningView reads the current stage on every snapshot; running tools wake it before the turn has a reply', async () => {
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'true');
  const config = await teachingRunnerConfig(request);
  expect((await learningView(principal, row.id)).explainBoard).toEqual({
    whiteboard: null,
    lastSeq: null,
    pages: [],
    delivery: { sessionId: expect.any(String), writes: [] },
  });
  const draw = config.tools.find((t) => t.name === 'wb_draw_text')!;
  const results = await Promise.all([
    draw.execute('one', { x: 32, y: 32, content: 'Welcome' }),
    draw.execute('two', { x: 32, y: 120, content: 'Next block' }),
  ]);
  expect(results.map((r) => r.details)).toEqual(
    [0, 1].map((lastSeq) => expect.objectContaining({ ok: true, lastSeq })),
  );
  expect(mocks.lease).toHaveBeenCalledTimes(2);
  expect(mocks.notify).toHaveBeenCalledTimes(2);
  // Drawing is work for the learner, not a reply: the turn still owes its input some text.
  const drawn: Message[] = [
    { role: 'user', content: 'Please explain.', timestamp: 1 },
    assistant([
      { type: 'toolCall', id: 'one', name: 'wb_draw_text', arguments: {} },
      { type: 'toolCall', id: 'two', name: 'wb_draw_text', arguments: {} },
    ]),
    ...['one', 'two'].map(
      (toolCallId): Message => ({
        role: 'toolResult',
        toolCallId,
        toolName: 'wb_draw_text',
        content: [{ type: 'text', text: '{"ok":true}' }],
        isError: false,
        timestamp: 3,
      }),
    ),
  ];
  expect(config.replied(drawn)).toBe(false);
  expect(await config.continuation(drawn)).toEqual(expect.any(String));
  const spoken = [...drawn, assistant([{ type: 'text', text: 'See the whiteboard.' }])];
  expect(config.replied(spoken)).toBe(true);
  expect(await config.continuation(spoken)).toBeNull();
  const view = await learningView(principal, row.id);
  expect(view.explainBoard?.lastSeq).toBe(1);
  expect(view.explainBoard?.whiteboard?.elements).toHaveLength(2);
  row.state.position.stageIndex = 1;
  expect((await learningView(principal, row.id)).explainBoard).toEqual({
    whiteboard: null,
    lastSeq: null,
    delivery: { sessionId: expect.any(String), writes: [] },
    pages: [
      {
        id: `${row.project!.definition.milestones[0].id}:0:final`,
        milestoneIndex: 0,
        stageIndex: 0,
        step: 'teaching',
        whiteboard: view.explainBoard!.whiteboard,
      },
    ],
  });
  await expect(draw.execute('stale', { x: 0, y: 0, content: 'Old note' })).rejects.toThrow(
    'stage changed',
  );
  expect(mocks.notify).toHaveBeenCalledTimes(2);
});

it('draws on the combined opening and carries the board into planning without recording a decision', async () => {
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'true');
  row.state = startOrchestration(fourStageProject(row.project!.definition)).state;
  mocks.roles.mockResolvedValue([binding]);
  mocks.getSession.mockResolvedValue({ status: 'running' });
  const config = await teachingRunnerConfig(request);
  const draw = config.tools.find((t) => t.name === 'wb_draw_text')!;
  await draw.execute('greeting-board', { x: 32, y: 32, content: 'name → Hello, name!' });
  const opening = await learningView(principal, row.id);
  expect(opening.explainBoard?.whiteboard?.elements).toHaveLength(1);
  expect(opening.decisions.map((decision) => decision.id)).toContain('format');
  expect(opening.actions).toContain('decide');
  expect(opening.state.collected.greeting!.decisions).toEqual([]);
  expect(opening.actions).not.toContain('next');
  row.state.position.stageIndex = 1;
  const plan = await learningView(principal, row.id);
  expect(plan.explainBoard?.whiteboard).toBeNull();
  expect(plan.explainBoard?.pages).toMatchObject([
    { stageIndex: 0, step: 'learnAndDecide', whiteboard: opening.explainBoard!.whiteboard },
  ]);
  await expect(draw.execute('wrong-stage', { x: 0, y: 0, content: 'Expired' })).rejects.toThrow(
    'stage changed',
  );
});

async function runDrawingScript(
  config: Awaited<ReturnType<typeof teachingRunnerConfig>>,
  script: AssistantMessage['content'][],
) {
  const agent = buildAgent({
    systemPrompt: config.systemPrompt,
    tools: config.tools,
    allowedToolNames: new Set(config.tools.map((tool) => tool.name)),
    beforeToolCall: config.drawingReceipts!.beforeToolCall,
    afterToolCall: (ctx) => {
      config.drawingReceipts!.afterToolCall(ctx);
      return undefined;
    },
    streamFn: () => {
      const frame = script.shift()!;
      const toolUse = frame.some((part) => part.type === 'toolCall');
      const events = createAssistantMessageEventStream();
      queueMicrotask(() =>
        events.push({
          type: 'done',
          reason: toolUse ? 'toolUse' : 'stop',
          message: assistant(frame),
        }),
      );
      return events;
    },
  });
  const receipts: unknown[] = [];
  agent.subscribe((event) => {
    if (event.type === 'tool_execution_end')
      receipts.push([event.toolCallId, event.isError, event.result.details?.committedSeq]);
  });
  await agent.prompt('Illustrate the comparison.');
  return receipts;
}

it('accepts related strokes and silent corrections without quoting prose; failed IDs keep their original receipt', async () => {
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'true');
  row.state = startOrchestration(fourStageProject(row.project!.definition)).state;
  const config = await teachingRunnerConfig(request);
  const draw = (id: string, content: string, y = 32) => ({
    type: 'toolCall' as const,
    id,
    name: 'wb_draw_text',
    arguments: { x: 32, y, content },
  });
  const first = draw('label', 'Input');
  const script: AssistantMessage['content'][] = [
    [{ type: 'text', text: 'Read the input.' }, first, draw('unit', 'cm', 100)],
    [draw('bad', 'Bad', 160), draw('bad', 'Corrected', 165), draw('fixed', 'Corrected', 165)],
    [
      { type: 'text', text: 'Now compare the output.' },
      draw('bad', 'Again'),
      draw('output', 'Output', 240),
      first,
    ],
    [{ type: 'text', text: 'Compare the two values.' }],
  ];
  // The SDK rejects malformed arguments before execution.
  const invalid = script[1]![0]!;
  if (invalid.type === 'toolCall') invalid.arguments.content = { invalid: true };
  const receipts = await runDrawingScript(config, script);
  expect(receipts).toEqual([
    ['label', false, 0],
    ['unit', false, 1],
    ['bad', true, undefined],
    ['bad', true, undefined],
    ['fixed', false, 2],
    ['bad', true, undefined],
    ['output', false, 3],
    ['label', false, 0],
  ]);
});

it('keeps dependent strokes off the old page when a batch cannot start its replacement', async () => {
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'true');
  row.state = startOrchestration(fourStageProject(row.project!.definition)).state;
  const config = await teachingRunnerConfig(request);
  const label = (id: string, y = 32, newPage = false) => ({
    type: 'toolCall' as const,
    name: 'wb_draw_text',
    id,
    arguments: { x: 32, y, content: id, newPage },
  });
  const invalidShape = {
    type: 'toolCall' as const,
    name: 'wb_draw_shape',
    id: 'invalid-shape',
    arguments: {
      x: 20,
      y: 20,
      width: 4,
      height: 100,
      viewBox: [4, 4],
      path: 'M0 X',
      fillColor: 'transparent',
      stroke: { width: 1, color: '#fff' },
      newPage: true,
    },
  };
  const receipts = await runDrawingScript(config, [
    [label('Original')],
    [
      invalidShape,
      label('Dependent'),
      { type: 'toolCall', name: 'wb_clear', id: 'dependent-erase', arguments: {} },
    ],
    [label('Same-page note', 140)],
    [label('New heading', 32, true), label('New body', 120)],
    [{ type: 'text', text: 'Compare the two pages.' }],
  ]);
  expect(receipts).toEqual([
    ['Original', false, 0],
    ['invalid-shape', true, undefined],
    ['Dependent', true, undefined],
    ['dependent-erase', true, undefined],
    ['Same-page note', false, 1],
    ['New heading', false, 2],
    ['New body', false, 3],
  ]);
  const board = (await learningView(principal, row.id)).explainBoard!;
  expect(board.pages?.[0]?.whiteboard.elements).toHaveLength(2);
  expect(board.whiteboard?.elements).toHaveLength(2);
});

describe('pointing at the application in a four-stage discussion', () => {
  beforeEach(() => {
    vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'true');
    row.environment_id = 'preview-environment';
    row.project = {
      ...row.project!,
      application: {
        title: 'Greeting',
        description: 'Enter a name and get a greeting.',
        argv: ['python3', 'greeting.py'],
        port: 8080,
        healthPath: '/',
      },
    };
    row.state = startOrchestration(fourStageProject(row.project.definition)).state;
    vi.spyOn(SandboxStore, 'open').mockResolvedValue({
      get: async () => ({ id: row.environment_id, state: 'running', workspace_ready: true }),
    } as unknown as SandboxStore);
  });
  afterEach(() => vi.restoreAllMocks());

  it('requests one visible label without source access or a claim to have seen the page', async () => {
    const config = await teachingRunnerConfig(request);
    const names = config.tools.map(({ name }) => name);
    expect(names).not.toContain('read_file');
    expect(names).not.toContain('point_at_code');
    const points = config.tools.filter(({ name }) => name === 'point_at_preview');
    expect(points).toHaveLength(1);
    const point = points[0]!;
    expect(point.parameters).toMatchObject({
      properties: { label: { type: 'string' }, pointer: expect.any(Object) },
      required: expect.arrayContaining(['label', 'pointer']),
    });
    expect(point.parameters).not.toHaveProperty('properties.selector');
    const args = { label: 'Greeting preview', pointer: 'spotlight' };
    expect((await point.execute('first', args)).content).toEqual([
      { type: 'text', text: JSON.stringify({ requested: true }) },
    ]);
    expect(mocks.lease).toHaveBeenCalledTimes(1);
    row.state.position.stageIndex = 1;
    await expect(point.execute('late', args)).rejects.toThrow('stage changed');
    expect(mocks.lease).toHaveBeenCalledTimes(1);
  });

  it.each(['board disabled', 'no environment', 'no app', 'legacy discussion', 'planner'])(
    'omits label-based pointing for %s',
    async (scenario) => {
      if (scenario === 'board disabled') vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'false');
      if (scenario === 'no environment') row.environment_id = null;
      if (scenario === 'no app') delete row.project!.application;
      if (scenario === 'legacy discussion') {
        row.state = startOrchestration(row.project!.definition).state;
        row.state.position.stageIndex = 1;
      }
      if (scenario === 'planner') {
        row.state.position.stageIndex = 1;
        row.state.collected.greeting!.openedStages = [0, 1];
        binding.role = 'planner';
      }
      binding.stage_key = stageKey(row);
      const { tools } = await teachingRunnerConfig(request);
      expect(tools.map(({ name }) => name)).not.toContain('point_at_preview');
    },
  );

  it('keeps the original selector contract when the course already grants source access', async () => {
    const definition = fourStageProject(row.project!.definition);
    const discussion = definition.milestones[0]!.stages[0]!;
    if (discussion.kind !== 'dialogue') throw new Error('Expected a discussion opening');
    discussion.reads.push('code');
    row.project!.definition = definition;
    const { tools } = await teachingRunnerConfig(request);
    expect(tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['read_file', 'point_at_code']),
    );
    const pointers = tools.filter(({ name }) => name === 'point_at_preview');
    expect(pointers).toHaveLength(1);
    expect(pointers[0]!.parameters).toHaveProperty('properties.selector.type', 'string');
    expect(pointers[0]!.parameters).not.toHaveProperty('properties.label');
    await expect(
      pointers[0]!.execute('unread', { selector: '#unread', pointer: 'laser' }),
    ).rejects.toThrow('not in any file read');
  });
});

it('refreshes board state at every model request tail while preserving system prefix and durable messages', async () => {
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'true');
  binding.feedback_seq = 1;
  const config = await teachingRunnerConfig(request);
  const streamFn = vi.fn<StreamFn>();
  const boundary = withTeachingRequest(streamFn, config.historyWindow, config.liveContext);
  const model = {
    id: 'test',
    api: 'openai-completions',
    contextWindow: 128000,
  } as Parameters<StreamFn>[0];
  const messages: UserMessage[] = [{ role: 'user', content: 'Please explain.', timestamp: 1 }];
  const context = { systemPrompt: config.systemPrompt, messages, tools: config.tools };
  await boundary(model, context);
  const first = streamFn.mock.calls[0][1];
  expect(requestStateTail(first)).toContain('"lastSeq":null');
  const guide = baseSkill('pbl-explanation');
  expect(first.systemPrompt).not.toContain(guide);
  expect(first.systemPrompt).toContain('wb_read({includeGuide: true})');
  const read = config.tools.find((tool) => tool.name === 'wb_read')!;
  const ordinary = await read.execute('read', {});
  const guided = await read.execute('guide', { includeGuide: true });
  expect(guided.details).toEqual(ordinary.details);
  expect(guided.content).toEqual([...ordinary.content, { type: 'text', text: guide }]);
  expect(JSON.stringify(ordinary)).not.toContain(guide);
  const draw = config.tools.find((t) => t.name === 'wb_draw_text')!;
  expect(draw.description).toContain('one teaching block');
  const args = { x: 32, y: 32, content: 'CURRENT_BOARD_SENTINEL' };
  const result = await draw.execute('write', args);
  const afterTool: Message[] = [
    ...messages,
    assistant([
      { type: 'text', text: 'Look at the first group.' },
      { type: 'toolCall', id: 'write', name: draw.name, arguments: args },
    ]),
    {
      role: 'toolResult',
      toolName: draw.name,
      toolCallId: 'write',
      content: result.content,
      isError: false,
      timestamp: 3,
    },
  ];
  await boundary(model, { ...context, messages: afterTool });
  const sent = streamFn.mock.calls[1][1];
  expect(sent.systemPrompt).toBe(first.systemPrompt);
  expect(sent.messages).toEqual(afterTool);
  expect(sent.systemPrompt).not.toContain('CURRENT_BOARD_SENTINEL');
  expect(requestStateTail(sent)).toContain('CURRENT_BOARD_SENTINEL');
  expect(requestStateTail(sent)).toContain('"lastSeq":0');
  expect(context.messages).toEqual(messages);
  expect(messages).toHaveLength(1);
});

it('rejects writes after lease loss without changing the board', async () => {
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'true');
  const config = await teachingRunnerConfig(request);
  mocks.lease.mockRejectedValue(new Error('lease lost'));
  await expect(config.tools.find((t) => t.name === 'wb_clear')!.execute('a', {})).rejects.toThrow(
    'lease lost',
  );
  expect(mocks.notify).not.toHaveBeenCalled();
});
