/**
 * Runner-level pins for the global tool-call execution bound and prompt
 * cancellation of a hung tool.
 *
 * These tests drive the REAL `runSession` loop with the REAL `buildAgent` and
 * the REAL pi agent loop (only the LLM transport, the session store, and the
 * tool assembly seam are mocked). They pin the two incident behaviors:
 *
 * - a tool call that never settles ends with a structured timeout error result
 *   in the transcript at the configured bound, and the session keeps running
 *   and settles normally (the session does NOT die);
 * - a cancel request that lands while a tool is hung settles the session as
 *   `cancelled` promptly — without waiting for the tool to finish — and the
 *   abort signal is delivered to the tool's in-flight work;
 * - V3 teaching turns have no total duration, output or tool-count cap, while
 *   cancellation, shutdown, and lease-loss retain their meaning.
 */
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import { InMemorySessionRepo, Session } from '@earendil-works/pi-agent-core';
import type { ClaimedAgentSession } from '@openmaic/storage';
import { Type } from 'typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const mocks = vi.hoisted(() => ({
  randomUUID: vi.fn(() => 'runner-test-uuid'),
  getAgentSessionStore: vi.fn(),
  getServerPersistenceProvider: vi.fn(),
  openEntryStorage: vi.fn(),
  resolveAgentDriverModel: vi.fn(),
  streamLLM: vi.fn(),
  assembleRunnerTools: vi.fn(),
  teachingRunnerConfig: vi.fn(),
  buildRunnerCoursePrompt: vi.fn(() => 'system prompt'),
  getOwnerScopedDocumentStore: vi.fn(async () => ({})),
}));

vi.mock('node:crypto', async (importActual) => {
  const actual = await importActual<typeof import('node:crypto')>();
  return { ...actual, randomUUID: mocks.randomUUID };
});

vi.mock('@/lib/server/agent-runtime/store', () => ({
  getAgentSessionStore: mocks.getAgentSessionStore,
}));

vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: mocks.getServerPersistenceProvider,
}));

vi.mock('@/lib/server/agent-runtime/session-materials', async (importActual) => {
  const actual =
    await importActual<typeof import('@/lib/server/agent-runtime/session-materials')>();
  return { ...actual, listSessionMaterials: vi.fn(async () => []) };
});
// The runner lists what the session reaches through the shared resolver;
// links need a database these tests do not have.
vi.mock('@/lib/server/agent-runtime/material-resolver', async (importActual) => {
  const actual =
    await importActual<typeof import('@/lib/server/agent-runtime/material-resolver')>();
  return {
    ...actual,
    listSessionScopeMaterials: vi.fn(async () => []),
  };
});

vi.mock('@/lib/server/agent-runtime/entry-tree-storage', async (importActual) => {
  const actual =
    await importActual<typeof import('@/lib/server/agent-runtime/entry-tree-storage')>();
  return {
    ...actual,
    AgentSessionEntryStorage: {
      open: mocks.openEntryStorage,
    },
  };
});

vi.mock('@/lib/server/agent-runtime/agent-driver-model', () => ({
  resolveAgentDriverModel: mocks.resolveAgentDriverModel,
}));

vi.mock('@/lib/ai/llm', () => ({
  streamLLM: mocks.streamLLM,
  callLLM: vi.fn(),
}));

// The tool assembly seam is mocked so the runner's agent executes exactly one
// instrumented hung tool instead of the full production toolset.
vi.mock('@/lib/server/agent-runtime/runner-contract', () => ({
  assembleRunnerTools: mocks.assembleRunnerTools,
  buildRunnerCoursePrompt: mocks.buildRunnerCoursePrompt,
}));

vi.mock('@/lib/server/pbl-v3/runner-tools', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/server/pbl-v3/runner-tools')>();
  return { ...actual, teachingRunnerConfig: mocks.teachingRunnerConfig };
});

vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', () => ({
  getBackgroundDocumentStore: mocks.getOwnerScopedDocumentStore,
}));

// Skills are orthogonal to the behaviour under test; pin the runner to a
// deployment with NO installed skills so no user-skill store is touched.
vi.mock('@/lib/server/agent-runtime/skills', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/server/agent-runtime/skills')>();
  return {
    ...actual,
    listSkills: vi.fn(async () => []),
    findSkill: vi.fn(async () => null),
  };
});
vi.mock('@/lib/server/agent-runtime/user-skills', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/server/agent-runtime/user-skills')>();
  return { ...actual, listUserSkills: vi.fn(async () => []) };
});

import { handOffRunningSessions, runSession } from '@/lib/server/agent-runtime/runner';
import type { Message } from '@earendil-works/pi-ai';
import { preloadInitialPlan } from '@/lib/server/pbl-v3/plan-tool-context';
import { listSkills } from '@/lib/server/agent-runtime/skills';
import { PROJECT_TOOL_NAMES } from '@/lib/server/agent-runtime/project-tools';
import { AGENT_TOOL_TIMEOUT_ENV } from '@/lib/agent/runtime/tool-timeout';

const SESSION_ID = 'session-1';
const TOOL_NAME = 'read_stage';
/** Mirrors the runner's `WORKER_ID` derivation with the fixed mock uuid. */
const WORKER_ID = `runner-t:${process.pid}`;

const ZERO_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
};

const finish = (finishReason: string) => ({
  type: 'finish',
  finishReason,
  totalUsage: ZERO_USAGE,
});

const toolCallPart = (args: unknown = {}) => ({
  type: 'tool-call',
  toolCallId: 'call-1',
  toolName: TOOL_NAME,
  input: args,
});

const resultFrom = (parts: Array<Record<string, unknown>>) => ({
  fullStream: (async function* () {
    for (const part of parts) yield part;
  })(),
  usage: new Promise(() => {}),
});

function useResponses(responses: Array<Array<Record<string, unknown>>>) {
  mocks.streamLLM.mockImplementation(() => {
    const parts = responses.shift();
    return resultFrom(
      parts ?? [{ type: 'text-delta', text: 'unexpected transport' }, finish('stop')],
    );
  });
}

function makeMeta(overrides: Partial<ClaimedAgentSession> = {}): ClaimedAgentSession {
  return {
    id: SESSION_ID,
    ownerId: 'owner-1',
    prompt: 'Build a lesson',
    stageId: 'stage-1',
    existingCourse: false,
    status: 'running',
    attempt: 1,
    createdAt: 1,
    updatedAt: 1,
    claimReason: 'queued',
    claimSeq: 0,
    deliveredUserMessageSeq: 0,
    ...overrides,
  };
}

function makeStore(meta: ClaimedAgentSession, options: { cancelRequested?: () => boolean } = {}) {
  let seq = 0;
  return {
    appendRunEvent: vi.fn(
      async (
        _id: string,
        _workerId: string,
        _event: { type: string; data?: Record<string, unknown> },
      ) => {
        seq += 1;
        return seq;
      },
    ),
    clearCancel: vi.fn(async () => undefined),
    pruneMessageUpdates: vi.fn(async () => 0),
    finishSession: vi.fn(
      async (_id: string, _workerId: string, _patch: { status: string }) => true,
    ),
    getSession: vi.fn(async () => ({ ...meta, lease: { workerId: WORKER_ID } })),
    readEventsAfter: vi.fn(async () => []),
    heartbeat: vi.fn(async () => true),
    getCancelRequestedAt: vi.fn(async () => (options.cancelRequested?.() ? 123 : null)),
    isCancelRequested: vi.fn(async () => options.cancelRequested?.() ?? false),
    listUserMessages: vi.fn(async () => []),
    releaseLease: vi.fn(async () => undefined),
    requeueForRetry: vi.fn(async () => false),
    requeueSession: vi.fn(async () => false),
  };
}

async function makeEntryTree(): Promise<Session> {
  const repo = new InMemorySessionRepo();
  return repo.create({ id: SESSION_ID });
}

const HungToolParams = Type.Object({});

/** A tool whose execution never settles on its own, recording the signal. */
function makeHungTool(
  captured: AbortSignal[],
  started?: () => void,
): AgentTool<typeof HungToolParams> {
  return {
    name: TOOL_NAME,
    label: 'Read stage',
    description: 'Test tool',
    parameters: HungToolParams,
    async execute(_callId, _params, signal) {
      if (signal) captured.push(signal);
      started?.();
      return new Promise(() => {});
    },
  };
}

const setToolTimeout = (value: string | undefined): void => {
  if (value === undefined) delete process.env[AGENT_TOOL_TIMEOUT_ENV];
  else process.env[AGENT_TOOL_TIMEOUT_ENV] = value;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveAgentDriverModel.mockResolvedValue({
    // A truthy model stub: the real stream-fn adapter reads `.provider` off
    // the language model while mapping the first turn.
    connection: {
      model: {} as never,
      thinkingConfig: undefined,
      resolution: { registryId: 'openai' },
    },
    piModel: { api: 'openai-completions', provider: 'openai', id: 'driver-model' },
    wireMaxOutputTokens: undefined,
    reservedOutputTokens: 8192,
  });
  mocks.getServerPersistenceProvider.mockResolvedValue({
    documentStore: { forOwner: () => ({}) },
  });
});

afterEach(() => {
  setToolTimeout(undefined);
  vi.useRealTimers();
});

describe('runner: model-facing project tools', () => {
  it('enables project tools only after the agent reads the coding project reference', async () => {
    const meta = makeMeta();
    const session = await makeEntryTree();
    mocks.openEntryStorage.mockResolvedValue(session.getStorage());
    mocks.getAgentSessionStore.mockResolvedValue(makeStore(meta));
    const builtin = await vi.importActual<typeof import('@/lib/server/agent-runtime/skills')>(
      '@/lib/server/agent-runtime/skills',
    );
    const run = async (claim: ClaimedAgentSession) => {
      vi.mocked(listSkills).mockResolvedValueOnce(await builtin.listSkills());
      mocks.assembleRunnerTools.mockImplementationOnce((...groups: AgentTool[][]) => groups.flat());
      await runSession({ running: new Map(), shuttingDown: false }, claim);
    };

    // Exercise the real skill reader, agent loop and owner check with an empty owned page.
    mocks.getServerPersistenceProvider.mockResolvedValue({
      pool: { query: async () => ({ rows: [{ owner_id: meta.ownerId, deleted_at: null }] }) },
    });
    mocks.getOwnerScopedDocumentStore.mockResolvedValueOnce({
      loadDocument: async () => ({ scenes: [] }),
    });
    const draftStore = await import('@/lib/server/pbl-v3/generation/draft-store');
    const readDraft = vi.spyOn(draftStore, 'readDraft').mockResolvedValueOnce({
      revision: 0,
      verified: false,
      source: {},
    });
    const guide = 'stage-dsl/references/coding-project.md';
    const call = (toolCallId: string, toolName: string, input: unknown) => [
      { ...toolCallPart(input), toolCallId, toolName },
      finish('tool-calls'),
    ];
    useResponses([
      call('unrelated', 'read', { path: 'stage-dsl/references/pbl.md' }),
      call('failed', 'read', { path: 'missing/' + guide }),
      call('empty', 'read', { path: guide, offset: 99999 }),
      call('guide', 'read', { path: guide }),
      call('draft', 'read_project', { stageId: meta.stageId, order: 1 }),
      [{ type: 'text-delta', text: 'done' }, finish('stop')],
    ]);
    try {
      await run(meta);
    } finally {
      readDraft.mockRestore();
    }
    // A replacement worker must recover the toolset from the saved skill receipt.
    await session.appendMessage({
      role: 'user',
      content: 'Change the button color.',
      timestamp: Date.now(),
    });
    useResponses([[{ type: 'text-delta', text: 'resumed' }, finish('stop')]]);
    await run({ ...meta, claimReason: 'orphaned' });

    const requests = mocks.streamLLM.mock.calls.map(([request]) => request.tools);
    expect(requests).toHaveLength(7);
    expect(requests[0].edit_deck).toBeDefined();
    expect(requests[0].generate_scene).toBeUndefined();
    expect(JSON.stringify(requests[0].edit_deck.inputSchema.jsonSchema)).not.toContain(
      'projectKey',
    );
    for (const tools of requests.slice(0, 4)) {
      for (const name of PROJECT_TOOL_NAMES) expect(tools[name]).toBeUndefined();
    }
    for (const tools of requests.slice(4)) {
      for (const name of PROJECT_TOOL_NAMES) expect(tools[name]).toBeDefined();
    }
    const results = (await session.buildContext()).messages.filter((m) => m.role === 'toolResult');
    expect(results).toMatchObject([
      { toolCallId: 'unrelated', isError: false },
      { toolCallId: 'failed', isError: true },
      { toolCallId: 'empty', isError: false, details: { lines: 0 } },
      { toolCallId: 'guide', isError: false },
      {
        toolCallId: 'draft',
        isError: false,
        details: { revision: 0, projectKey: expect.any(String) },
      },
    ]);
  });
});

describe('runner: global tool-call execution bound', () => {
  it('ends a never-settling tool call with a timeout error result and keeps the session alive', async () => {
    vi.useFakeTimers();
    setToolTimeout('5000');
    const meta = makeMeta();
    const session = await makeEntryTree();
    const store = makeStore(meta);
    const captured: AbortSignal[] = [];
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      started = resolve;
    });
    mocks.openEntryStorage.mockResolvedValue(session.getStorage());
    mocks.getAgentSessionStore.mockResolvedValue(store);
    mocks.assembleRunnerTools.mockReturnValue([makeHungTool(captured, started)]);
    useResponses([
      [toolCallPart(), finish('tool-calls')],
      [{ type: 'text-delta', text: 'complete' }, finish('stop')],
    ]);

    const run = runSession({ running: new Map(), shuttingDown: false }, meta);
    await gate;
    await vi.advanceTimersByTimeAsync(5_000);
    await run;

    // The tool call settled as a structured error tool-result in the
    // transcript at the configured bound...
    const messages = (await session.buildContext()).messages;
    const toolResult = messages.find((message) => message.role === 'toolResult');
    expect(toolResult).toMatchObject({
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: TOOL_NAME,
      isError: true,
    });
    expect(JSON.stringify(toolResult)).toContain('execution budget');
    expect(JSON.stringify(toolResult)).toContain('5000ms');
    // ...the session did NOT die: it settled normally as succeeded...
    expect(store.finishSession).toHaveBeenCalledWith(
      SESSION_ID,
      WORKER_ID,
      expect.objectContaining({ status: 'succeeded' }),
    );
    expect(store.clearCancel).not.toHaveBeenCalled();
    // ...the agent made its next model turn after the timeout error...
    expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
    // ...and the abort signal reached the tool's in-flight work.
    expect(captured).toHaveLength(1);
    expect(captured[0]?.aborted).toBe(true);
    expect(captured[0]?.reason).toMatchObject({ name: 'AgentToolTimeoutError' });
  });
});

describe('runner: cancel of a hung tool', () => {
  it('settles the session as cancelled promptly without waiting for the tool', async () => {
    vi.useFakeTimers();
    // The tool budget is far beyond the test window: only the cancel can end
    // the call within it.
    setToolTimeout('60000');
    const meta = makeMeta();
    const session = await makeEntryTree();
    let cancelRequested = false;
    const store = makeStore(meta, { cancelRequested: () => cancelRequested });
    const captured: AbortSignal[] = [];
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      started = resolve;
    });
    mocks.openEntryStorage.mockResolvedValue(session.getStorage());
    mocks.getAgentSessionStore.mockResolvedValue(store);
    mocks.assembleRunnerTools.mockReturnValue([makeHungTool(captured, started)]);
    useResponses([[toolCallPart(), finish('tool-calls')]]);

    const run = runSession({ running: new Map(), shuttingDown: false }, meta);
    await gate;
    expect(captured[0]?.aborted).toBe(false);

    // The user cancels while the tool is still hung. The runner observes the
    // cancel at its next checkpoint and the tool-call race settles on the
    // abort signal — the session must reach `cancelled` within one poll
    // interval, nowhere near the 60s tool budget.
    cancelRequested = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await run;

    expect(store.finishSession).toHaveBeenCalledWith(
      SESSION_ID,
      WORKER_ID,
      expect.objectContaining({
        status: 'cancelled',
        resetAttempt: true,
        expectedAttempt: 1,
        consumeCancelRequestedAt: 123,
      }),
    );
    expect(store.clearCancel).not.toHaveBeenCalled();
    // The abort was delivered to the tool's in-flight work.
    expect(captured).toHaveLength(1);
    expect(captured[0]?.aborted).toBe(true);
    // The hung tool's own promise never settled: the run ended on the cancel,
    // not on the tool.
    expect(store.finishSession.mock.calls[0]?.[2]).toMatchObject({ status: 'cancelled' });
  });
});

describe('runner: unbounded V3 teaching turns', () => {
  it.each([false, true])(
    'retains the initial plan without adding a learner turn (resume: %s)',
    async (resume) => {
      const meta = makeMeta({ id: 'pbl-role-plan-preload' });
      const session = await makeEntryTree(),
        store = makeStore(meta);
      if (resume) await session.appendMessage({ role: 'user', content: meta.prompt, timestamp: 1 });
      mocks.openEntryStorage.mockResolvedValue(session.getStorage());
      mocks.getAgentSessionStore.mockResolvedValue(store);
      const text = 'Exact saved plan for this learner version.';
      const initialPlan = {
        text,
        literalPrompt: 'Teaching rules\nInitial file: ' + text,
        referencePrompt:
          'Teaching rules\nInitial file: retained source identified by initialPlanSource',
      };
      const preloadMessages = vi.fn(
        (messages: AgentMessage[], model: Parameters<typeof preloadInitialPlan>[2]) =>
          preloadInitialPlan(
            {
              systemPrompt: initialPlan.literalPrompt,
              messages: messages.filter((m): m is Message =>
                ['user', 'assistant', 'toolResult'].includes(m.role),
              ),
            },
            initialPlan,
            model,
          ),
      );
      mocks.teachingRunnerConfig.mockResolvedValue({
        tools: [],
        systemPrompt: initialPlan.literalPrompt,
        preloadMessages,
        historyWindow: { stageKey: 'm:2', studentTurns: 1, initialPlan },
        liveContext: async () =>
          JSON.stringify({ marker: 'EPHEMERAL_LIVE_STATE', revision: 7, approved: false }),
        thinkingConfig: () => ({ mode: 'disabled' }),
        allowedToolNames: new Set(),
        replied: () => true,
        continuation: () => null,
        settle: async () => {},
      });
      useResponses([[{ type: 'text-delta', text: 'Ready for review.' }, finish('stop')]]);
      await runSession({ running: new Map(), shuttingDown: false }, meta);
      const history = (await session.buildContext()).messages;
      expect(history.slice(0, 3).map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult']);
      expect(history.filter((m) => m.role === 'user')).toHaveLength(1);
      const receipt = history[2];
      if (receipt?.role !== 'toolResult' || receipt.content[0]?.type !== 'text')
        throw new Error('Missing preload receipt');
      expect(JSON.parse(receipt.content[0].text).text).toBe(text);
      expect(preloadMessages).toHaveBeenCalledOnce();
      expect(mocks.streamLLM).toHaveBeenCalledOnce();
      const request = mocks.streamLLM.mock.calls[0]![0];
      expect(JSON.stringify(request.messages)).toContain(text);
      expect(request.system).not.toContain(text);
      expect(request.messages.at(-1)).toMatchObject({ role: 'user' });
      expect(JSON.stringify(request.messages.at(-1))).toContain('EPHEMERAL_LIVE_STATE');
      expect(JSON.stringify(history)).not.toContain('EPHEMERAL_LIVE_STATE');
      expect(store.finishSession).toHaveBeenCalledWith(
        meta.id,
        WORKER_ID,
        expect.objectContaining({ status: 'succeeded' }),
      );
    },
  );

  it.each(['cancel', 'shutdown', 'lease-loss'] as const)(
    'keeps a tool alive beyond all former deadlines, then honors %s',
    async (outcome) => {
      vi.useFakeTimers();
      setToolTimeout('10');
      const meta = makeMeta({ id: 'pbl-role-long' });
      const session = await makeEntryTree();
      let cancelRequested = false;
      const store = makeStore(meta, { cancelRequested: () => cancelRequested });
      const captured: AbortSignal[] = [];
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        started = resolve;
      });
      mocks.openEntryStorage.mockResolvedValue(session.getStorage());
      mocks.getAgentSessionStore.mockResolvedValue(store);
      mocks.teachingRunnerConfig.mockResolvedValue({
        preloadMessages: () => [],
        tools: [makeHungTool(captured, started)],
        systemPrompt: 'Teaching test',
        thinkingConfig: () => ({ mode: 'enabled', effort: 'low', level: 'low' }),
        allowedToolNames: new Set([TOOL_NAME]),
        replied: () => true,
        continuation: () => null,
        settle: async () => {},
        historyWindow: { stageKey: 'm:0', studentTurns: 1 },
        liveContext: async () => '',
      });
      useResponses([[toolCallPart(), finish('tool-calls')]]);
      const ctx = { running: new Map(), shuttingDown: false };
      const run = runSession(ctx, meta);
      await gate;
      await vi.advanceTimersByTimeAsync(1_200_000);
      expect(captured[0]?.aborted).toBe(false);
      expect(store.finishSession).not.toHaveBeenCalled();
      expect(ctx.running.size).toBe(1);
      if (outcome === 'cancel') cancelRequested = true;
      if (outcome === 'shutdown') handOffRunningSessions(ctx);
      if (outcome === 'lease-loss') store.heartbeat.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(5_000);
      await run;
      expect(captured[0]?.aborted).toBe(true);
      if (outcome === 'cancel')
        expect(store.finishSession).toHaveBeenCalledWith(
          meta.id,
          WORKER_ID,
          expect.objectContaining({ status: 'cancelled' }),
        );
      else expect(store.finishSession).not.toHaveBeenCalled();
      expect(ctx.running.size).toBe(0);
    },
  );
  it.each([undefined, 0, Number.NaN, 16_384])(
    'uses only a confirmed provider output window (%s) for teaching transport',
    async (wireMaxOutputTokens) => {
      const meta = makeMeta({ id: 'pbl-role-output-window' });
      const session = await makeEntryTree(),
        store = makeStore(meta);
      mocks.resolveAgentDriverModel.mockResolvedValue({
        connection: { model: {} as never, resolution: { registryId: 'openai' } },
        piModel: {
          api: 'openai-completions',
          provider: 'openai',
          id: 'driver-model',
          contextWindow: 200_000,
          maxTokens: wireMaxOutputTokens ?? 8192,
        },
        wireMaxOutputTokens,
      });
      mocks.openEntryStorage.mockResolvedValue(session.getStorage());
      mocks.getAgentSessionStore.mockResolvedValue(store);
      mocks.teachingRunnerConfig.mockResolvedValue({
        preloadMessages: () => [],
        tools: [],
        systemPrompt: 'Teaching test',
        allowedToolNames: new Set(),
        replied: () => true,
        continuation: () => null,
        settle: async () => {},
        historyWindow: { stageKey: 'm:0', studentTurns: 1 },
        liveContext: async () => '',
        thinkingConfig: () => ({ mode: 'enabled', effort: 'low', level: 'low' }),
      });
      mocks.streamLLM.mockImplementation(() => ({
        fullStream: (async function* () {
          yield { type: 'text-delta', text: 'Ready for review.' };
          yield finish('stop');
        })(),
      }));
      await runSession({ running: new Map(), shuttingDown: false }, meta);
      expect(mocks.streamLLM.mock.calls[0]![0].maxOutputTokens).toBe(
        wireMaxOutputTokens === 16_384 ? 16_384 : undefined,
      );
      expect(store.finishSession).toHaveBeenCalledWith(
        meta.id,
        WORKER_ID,
        expect.objectContaining({ status: 'succeeded' }),
      );
    },
  );
  it.each([8192, undefined])('uses the shared teaching fallback allowance (%s)', async (output) => {
    const meta = makeMeta({ id: 'pbl-role-shared-fallback-window' });
    const session = await makeEntryTree(),
      store = makeStore(meta);
    mocks.resolveAgentDriverModel.mockResolvedValue({
      connection: { model: {} as never, resolution: { registryId: 'openai' } },
      piModel: {
        api: 'openai-completions',
        provider: 'openai',
        id: 'primary',
        contextWindow: 200_000,
        maxTokens: 32_768,
      },
      wireMaxOutputTokens: 32_768,
      teaching: {
        piModel: {
          api: 'openai-completions',
          provider: 'openai',
          id: 'primary',
          contextWindow: 64_000,
          maxTokens: 8192,
        },
        wireMaxOutputTokens: output,
      },
    });
    mocks.openEntryStorage.mockResolvedValue(session.getStorage());
    mocks.getAgentSessionStore.mockResolvedValue(store);
    mocks.teachingRunnerConfig.mockResolvedValue({
      preloadMessages: () => [],
      tools: [],
      systemPrompt: 'Teaching test',
      allowedToolNames: new Set(),
      replied: () => true,
      continuation: () => null,
      settle: async () => {},
      historyWindow: { stageKey: 'm:0', studentTurns: 1 },
      liveContext: async () => '',
      thinkingConfig: () => ({ mode: 'enabled', effort: 'low', level: 'low' }),
    });
    useResponses([[{ type: 'text-delta', text: 'Ready.' }, finish('stop')]]);
    await runSession({ running: new Map(), shuttingDown: false }, meta);
    expect(mocks.streamLLM.mock.calls[0]![0].maxOutputTokens).toBe(output);
    expect(store.finishSession).toHaveBeenCalledWith(
      meta.id,
      WORKER_ID,
      expect.objectContaining({ status: 'succeeded' }),
    );
  });
  it.each([
    ['unknown-primary', undefined, undefined],
    ['unknown-backup', 16_384, undefined],
    ['confirmed-backup', 16_384, 512],
  ] as const)(
    'compacts and continues with %s output capacity',
    async (_name, primaryOutput, sharedOutput) => {
      const meta = makeMeta({ id: 'pbl-role-long-summary-output' });
      const session = await makeEntryTree(),
        store = makeStore(meta);
      const original = [
        {
          role: 'user' as const,
          content: 'Historical learner reasoning. '.repeat(5000),
          timestamp: 0,
        },
        { role: 'user' as const, content: 'Continue from my latest choice.', timestamp: 1 },
      ];
      for (const message of original) await session.appendMessage(message);
      mocks.resolveAgentDriverModel.mockResolvedValue({
        connection: { model: {} as never, resolution: { registryId: 'openai' } },
        piModel: {
          api: 'openai-completions',
          provider: 'openai',
          id: 'primary',
          contextWindow: 200_000,
          maxTokens: primaryOutput ?? 8192,
        },
        wireMaxOutputTokens: primaryOutput,
        teaching: {
          piModel: {
            api: 'openai-completions',
            provider: 'openai',
            id: 'primary',
            contextWindow: 32_000,
            maxTokens: sharedOutput ?? 8192,
          },
          wireMaxOutputTokens: sharedOutput,
        },
      });
      mocks.openEntryStorage.mockResolvedValue(session.getStorage());
      mocks.getAgentSessionStore.mockResolvedValue(store);
      mocks.teachingRunnerConfig.mockResolvedValue({
        preloadMessages: () => [],
        tools: [],
        systemPrompt: 'Teaching test',
        allowedToolNames: new Set(),
        historyWindow: { stageKey: 'm:0', studentTurns: 1 },
        liveContext: async () => JSON.stringify({ currentVersion: 1, approved: false }),
        replied: () => true,
        continuation: () => null,
        settle: async () => {},
        thinkingConfig: () => ({ mode: 'enabled', effort: 'low', level: 'low' }),
      });
      mocks.streamLLM.mockImplementation((params, source) => {
        if (source === 'pbl-context-compaction') {
          // This uncatalogued provider really accepts only 128 output tokens.
          // Sending the internal summary reservation reproduces its API rejection.
          if (
            params.maxOutputTokens !== undefined &&
            params.maxOutputTokens > (sharedOutput ?? 128)
          )
            return resultFrom([
              { type: 'error', error: new Error('Provider output limit exceeded') },
            ]);
          return resultFrom([
            {
              type: 'text-delta',
              text: 'Earlier learner preferred append; no approval is established.',
            },
            finish('stop'),
          ]);
        }
        return resultFrom([
          { type: 'text-delta', text: 'Continue from the current choice.' },
          finish('stop'),
        ]);
      });
      await runSession({ running: new Map(), shuttingDown: false }, meta);
      const summaries = mocks.streamLLM.mock.calls.filter(
        (call) => call[1] === 'pbl-context-compaction',
      );
      expect(store.finishSession).toHaveBeenCalledWith(
        meta.id,
        WORKER_ID,
        expect.objectContaining({ status: 'succeeded' }),
      );
      expect(summaries.length).toBeGreaterThan(1);
      for (const [params, , thinking] of summaries) {
        if (sharedOutput === undefined) expect(params.maxOutputTokens).toBeUndefined();
        else expect(params.maxOutputTokens).toBeLessThanOrEqual(sharedOutput);
        expect(thinking).toEqual({ mode: 'disabled' });
      }
      expect(mocks.streamLLM.mock.calls.some((call) => call[1] === 'agent-runtime')).toBe(true);
      expect((await session.buildContext()).messages.slice(0, original.length)).toEqual(original);
      expect(
        (await session.getBranch()).some(
          (entry) => entry.type === 'custom' && entry.customType === 'pbl.teaching-context.v1',
        ),
      ).toBe(true);
    },
  );
  it('keeps progressing long replies uncapped when output capacity is unknown and uses low effort', async () => {
    vi.useFakeTimers();
    const meta = makeMeta({ id: 'pbl-role-thinking' }),
      session = await makeEntryTree(),
      store = makeStore(meta);
    mocks.resolveAgentDriverModel.mockResolvedValue({
      connection: { model: {} as never, resolution: { registryId: 'openai' } },
      piModel: { api: 'openai-completions', provider: 'openai', id: 'driver-model' },
      wireMaxOutputTokens: undefined,
    });
    mocks.openEntryStorage.mockResolvedValue(session.getStorage());
    mocks.getAgentSessionStore.mockResolvedValue(store);
    mocks.teachingRunnerConfig.mockResolvedValue({
      preloadMessages: () => [],
      tools: [],
      systemPrompt: 'Teaching test',
      thinkingConfig: () => ({ mode: 'enabled', effort: 'low', level: 'low' }),
      allowedToolNames: new Set(),
      replied: () => true,
      continuation: () => null,
      settle: async () => {},
      historyWindow: { stageKey: 'm:0', studentTurns: 1 },
      liveContext: async () => '',
    });
    let started!: () => void;
    const gate = new Promise<void>((r) => {
      started = r;
    });
    const text = 'Detailed explanation. '.repeat(40_000);
    mocks.streamLLM.mockImplementation((params) => ({
      fullStream: (async function* () {
        started();
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 300_000));
          yield { type: 'reasoning-delta', text: 'Still reasoning.' };
        }
        yield { type: 'text-delta', text };
        yield finish(params.maxOutputTokens ? 'length' : 'stop');
      })(),
      usage: new Promise(() => {}),
    }));
    const run = runSession({ running: new Map(), shuttingDown: false }, meta);
    await gate;
    await vi.advanceTimersByTimeAsync(1_200_000);
    await run;
    expect(store.finishSession).toHaveBeenCalledWith(
      meta.id,
      WORKER_ID,
      expect.objectContaining({ status: 'succeeded' }),
    );
    // An internal fallback reservation is not a confirmed provider output limit.
    expect(mocks.streamLLM.mock.calls[0]![0].maxOutputTokens).toBeUndefined();
    expect(mocks.streamLLM.mock.calls[0]![2]).toMatchObject({ effort: 'low' });
    expect(JSON.stringify((await session.buildContext()).messages)).toContain(text);
    const snapshots = store.appendRunEvent.mock.calls
      .map(
        (call) =>
          call[2] as {
            type: string;
            ts: number;
            data: { pblThinkingTimings?: Record<string, { startedAt: number; endedAt?: number }> };
          },
      )
      .filter((event) => event.type === 'message_update' || event.type === 'message_end');
    const firstThinking = snapshots.find((event) => event.data.pblThinkingTimings?.[0]);
    const finalThinking = snapshots.findLast((event) => event.type === 'message_end')!;
    expect(firstThinking?.data.pblThinkingTimings?.[0]?.startedAt).toBe(firstThinking?.ts);
    expect(finalThinking.data.pblThinkingTimings?.[0]).toEqual({
      startedAt: firstThinking!.ts,
      endedAt: finalThinking.ts,
    });
  });
  it('reads the thinking setting again for each request and retains it across tools', async () => {
    const meta = makeMeta({ id: 'pbl-role-thinking-per-request' }),
      session = await makeEntryTree(),
      store = makeStore(meta);
    mocks.openEntryStorage.mockResolvedValue(session.getStorage());
    mocks.getAgentSessionStore.mockResolvedValue(store);
    let ready = false;
    const tool = {
      ...makeHungTool([]),
      execute: vi.fn(async () => {
        ready = true;
        return { content: [{ type: 'text' as const, text: 'Teaching is open.' }], details: {} };
      }),
    };
    mocks.teachingRunnerConfig.mockResolvedValue({
      preloadMessages: () => [],
      tools: [tool],
      systemPrompt: 'Teaching test',
      thinkingConfig: () =>
        ready ? { mode: 'enabled', effort: 'low', level: 'low' } : { mode: 'disabled' },
      allowedToolNames: new Set([TOOL_NAME]),
      replied: () => true,
      continuation: () => null,
      settle: async () => {},
      historyWindow: { stageKey: 'm:0', studentTurns: 1 },
      liveContext: async () => '',
    });
    useResponses([
      [toolCallPart(), finish('tool-calls')],
      [{ ...toolCallPart(), toolCallId: 'call-2' }, finish('tool-calls')],
      [{ type: 'text-delta', text: 'The lesson.' }, finish('stop')],
    ]);
    await runSession({ running: new Map(), shuttingDown: false }, meta);
    expect(mocks.streamLLM.mock.calls.map((call) => call[2])).toEqual([
      { mode: 'disabled' },
      { mode: 'enabled', effort: 'low', level: 'low' },
      { mode: 'enabled', effort: 'low', level: 'low' },
    ]);
    expect(tool.execute).toHaveBeenCalledTimes(2);
    expect(store.finishSession).toHaveBeenCalledWith(
      meta.id,
      WORKER_ID,
      expect.objectContaining({ status: 'succeeded' }),
    );
  });
  it('runs more than one hundred tool calls without a conversation quota', async () => {
    const meta = makeMeta({ id: 'pbl-role-many-tools' }),
      session = await makeEntryTree(),
      store = makeStore(meta);
    mocks.openEntryStorage.mockResolvedValue(session.getStorage());
    mocks.getAgentSessionStore.mockResolvedValue(store);
    const tool = {
      ...makeHungTool([]),
      execute: vi.fn(async () => ({
        content: [{ type: 'text' as const, text: 'done' }],
        details: {},
      })),
    };
    mocks.teachingRunnerConfig.mockResolvedValue({
      preloadMessages: () => [],
      tools: [tool],
      systemPrompt: 'Teaching test',
      thinkingConfig: () => ({ mode: 'enabled', effort: 'low', level: 'low' }),
      allowedToolNames: new Set([TOOL_NAME]),
      replied: () => true,
      continuation: () => null,
      settle: async () => {},
      historyWindow: { stageKey: 'm:0', studentTurns: 1 },
      liveContext: async () => '',
    });
    useResponses([
      ...Array.from({ length: 125 }, (_, i) => [
        { ...toolCallPart(), toolCallId: `call-${i}` },
        finish('tool-calls'),
      ]),
      [{ type: 'text-delta', text: 'Finished all tools.' }, finish('stop')],
    ]);
    await runSession({ running: new Map(), shuttingDown: false }, meta);
    expect(tool.execute).toHaveBeenCalledTimes(125);
    expect(store.finishSession).toHaveBeenCalledWith(
      meta.id,
      WORKER_ID,
      expect.objectContaining({ status: 'succeeded' }),
    );
  });
});

it('fails an ended teaching turn after one continuation rather than continuing indefinitely', async () => {
  const meta = makeMeta({ id: 'pbl-role-no-reply' });
  const session = await makeEntryTree();
  const store = makeStore(meta);
  mocks.openEntryStorage.mockResolvedValue(session.getStorage());
  mocks.getAgentSessionStore.mockResolvedValue(store);
  mocks.teachingRunnerConfig.mockResolvedValue({
    preloadMessages: () => [],
    tools: [],
    systemPrompt: 'Teaching test',
    thinkingConfig: () => ({ mode: 'enabled', effort: 'low', level: 'low' }),
    allowedToolNames: new Set(),
    // The host never finds a reply it can accept, whatever the model returns.
    replied: () => false,
    continuation: () => 'Runtime continuation: reply now.',
    settle: async () => {},
    liveContext: async () => '',
    historyWindow: { stageKey: 'm:0', studentTurns: 1 },
  });
  useResponses([
    [{ type: 'text-delta', text: 'Build blocked, please help.' }, finish('stop')],
    [{ type: 'text-delta', text: 'Still blocked.' }, finish('stop')],
  ]);
  await runSession({ running: new Map(), shuttingDown: false }, meta);
  expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
  expect(store.finishSession).toHaveBeenCalledWith(
    meta.id,
    WORKER_ID,
    expect.objectContaining({
      status: 'failed',
      error: expect.stringContaining('Teaching turn ended without a reply'),
    }),
  );
});

it('persists a request timeout as failed and releases the worker without cancelling learning', async () => {
  vi.useFakeTimers();
  const meta = makeMeta({ id: 'pbl-role-silent-request' });
  const session = await makeEntryTree(),
    store = makeStore(meta);
  mocks.openEntryStorage.mockResolvedValue(session.getStorage());
  mocks.getAgentSessionStore.mockResolvedValue(store);
  mocks.teachingRunnerConfig.mockResolvedValue({
    preloadMessages: () => [],
    tools: [],
    systemPrompt: 'Teaching test',
    thinkingConfig: () => ({ mode: 'disabled' }),
    allowedToolNames: new Set(),
    replied: () => true,
    continuation: () => null,
    settle: async () => {},
    historyWindow: { stageKey: 'm:0', studentTurns: 1 },
    liveContext: async () => '',
  });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  mocks.streamLLM.mockImplementation(() => {
    started();
    return new Promise(() => {});
  });
  const ctx = { running: new Map(), shuttingDown: false };
  const run = runSession(ctx, meta);
  await ready;
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  await run;
  expect(store.finishSession).toHaveBeenCalledWith(
    meta.id,
    WORKER_ID,
    expect.objectContaining({
      status: 'failed',
      error: expect.stringContaining('[MODEL_REQUEST_IDLE_TIMEOUT]'),
    }),
  );
  expect(ctx.running.size).toBe(0);
  expect(
    store.appendRunEvent.mock.calls.some(
      (call) =>
        call[2].type === 'session_end' && call[2].data?.errorCode === 'MODEL_REQUEST_IDLE_TIMEOUT',
    ),
  ).toBe(true);
});

describe('runner: one teaching continuation per run', () => {
  const INSTRUCTION = 'Runtime continuation: PLAN.md has not been written yet. Write it now.';
  const EARLIER_REPLY = 'I will draft the plan with you.';
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  /** A turn whose reply was saved before its worker stopped: the next claim finds it complete. */
  const repliedTurn: AgentMessage[] = [
    { role: 'user', content: 'Write the plan', timestamp: 1 },
    {
      role: 'assistant',
      content: [{ type: 'text', text: EARLIER_REPLY }],
      api: 'openai-completions',
      provider: 'openai',
      model: 'driver-model',
      usage,
      stopReason: 'stop',
      timestamp: 2,
    },
  ];
  type Ctx = Parameters<typeof runSession>[0];

  /** A teaching run whose continuation rule is the one under test. */
  async function teachingRun(
    id: string,
    continuation: (messages: AgentMessage[]) => Promise<string | null>,
    options: { takeover?: boolean; cancelRequested?: () => boolean } = {},
  ) {
    const meta = makeMeta({ id, claimReason: options.takeover ? 'orphaned' : 'queued' });
    const session = await makeEntryTree();
    const store = makeStore(meta, { cancelRequested: options.cancelRequested });
    if (options.takeover) for (const message of repliedTurn) await session.appendMessage(message);
    mocks.openEntryStorage.mockResolvedValue(session.getStorage());
    mocks.getAgentSessionStore.mockResolvedValue(store);
    const settle = vi.fn(async (_messages: AgentMessage[]) => {});
    const historyWindow: Record<string, unknown> = { stageKey: 'm:0', studentTurns: 1 };
    mocks.teachingRunnerConfig.mockResolvedValue({
      preloadMessages: () => [],
      tools: [],
      systemPrompt: 'Teaching test',
      thinkingConfig: () => ({ mode: 'disabled' }),
      allowedToolNames: new Set(),
      replied: () => true,
      continuation,
      settle,
      historyWindow,
      liveContext: async () => '',
    });
    const ctx: Ctx = { running: new Map(), shuttingDown: false };
    return { meta, session, store, settle, historyWindow, ctx };
  }
  /** Data of the events of one type the run appended to the session log, in order. */
  const logged = (store: ReturnType<typeof makeStore>, type: string) =>
    store.appendRunEvent.mock.calls
      .filter((call) => call[2].type === type)
      .map((call) => call[2].data);
  /** Every way the run reported an end to the session store. */
  const settlements = (store: ReturnType<typeof makeStore>) =>
    store.finishSession.mock.calls.map((call) => call[2] as Record<string, unknown>);
  const modelPasses = () =>
    mocks.streamLLM.mock.calls.filter((call) => call[1] !== 'pbl-context-compaction');

  it.each([
    ['an instruction', INSTRUCTION, 2],
    ['nothing', null, 1],
  ] as const)(
    'honours a continuation that resolves later to %s',
    async (_label, answer, passes) => {
      // The real rule reads the study before it answers, so its answer arrives later.
      const continuation = vi.fn(async (_messages: AgentMessage[]) => {
        await new Promise((resolve) => setImmediate(resolve));
        return answer;
      });
      const { meta, store, settle, historyWindow, ctx } = await teachingRun(
        'pbl-role-async-continuation',
        continuation,
      );
      useResponses([
        [{ type: 'text-delta', text: EARLIER_REPLY }, finish('stop')],
        [{ type: 'text-delta', text: 'PLAN.md is written.' }, finish('stop')],
      ]);
      await runSession(ctx, meta);
      expect(modelPasses()).toHaveLength(passes);
      if (answer) {
        // The extra pass carries the instruction and the reply already on screen in its tail.
        expect(historyWindow).toMatchObject({
          continuationInstruction: INSTRUCTION,
          deliveredReply: EARLIER_REPLY,
        });
        const request = JSON.stringify(modelPasses()[1]![0].messages);
        expect(request).toContain(INSTRUCTION);
        expect(JSON.stringify(modelPasses()[0]![0].messages)).not.toContain(INSTRUCTION);
        // Asked once: the same answer after the extra pass starts no third one.
        expect(continuation).toHaveBeenCalledOnce();
      } else {
        expect(historyWindow.continuationInstruction).toBeUndefined();
      }
      expect(settle).toHaveBeenCalledOnce();
      expect(settlements(store)).toEqual([expect.objectContaining({ status: 'succeeded' })]);
      expect(settlements(store)[0]).not.toHaveProperty('error');
    },
  );

  it('gives a takeover of an already-replied turn that still owes its file exactly one more pass', async () => {
    // The file never gets written, so the rule would ask again every time it is consulted.
    const continuation = vi.fn(async (_messages: AgentMessage[]) => INSTRUCTION);
    const { meta, session, store, settle, ctx } = await teachingRun(
      'pbl-role-takeover-owed',
      continuation,
      { takeover: true },
    );
    useResponses([[{ type: 'text-delta', text: 'PLAN.md is written.' }, finish('stop')]]);
    await runSession(ctx, meta);
    expect(modelPasses()).toHaveLength(1);
    // The run did not end on the saved reply: it was asked for the missing work first.
    expect(continuation.mock.calls[0]![0].map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ]);
    const request = JSON.stringify(modelPasses()[0]![0].messages);
    expect(request).toContain(INSTRUCTION);
    expect(request).toContain(EARLIER_REPLY);
    expect(logged(store, 'session_resumed')).toHaveLength(1);
    expect(settle).toHaveBeenCalledOnce();
    expect(settlements(store)).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(settlements(store)[0]).not.toHaveProperty('error');
    // Both replies stay in the learner's history; no learner turn was added.
    const history = (await session.buildContext()).messages;
    expect(history.map((message) => message.role)).toEqual(['user', 'assistant', 'assistant']);
  });

  it('settles a takeover without a model pass when nothing is owed by the time it would continue', async () => {
    // Owed when the takeover looked first; the learner saved the file before the pass began.
    const continuation = vi
      .fn(async (_messages: AgentMessage[]): Promise<string | null> => null)
      .mockResolvedValueOnce(INSTRUCTION);
    const { meta, store, settle, ctx } = await teachingRun(
      'pbl-role-takeover-resolved',
      continuation,
      { takeover: true },
    );
    await runSession(ctx, meta);
    expect(continuation.mock.calls.length).toBeGreaterThan(1);
    expect(modelPasses()).toHaveLength(0);
    // The history ends in the saved reply, which is recorded as it stands.
    expect(settle).toHaveBeenCalledOnce();
    expect(settle.mock.calls[0]![0].at(-1)).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: EARLIER_REPLY }],
    });
    expect(settlements(store)).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(JSON.stringify([settlements(store), logged(store, 'session_end')])).not.toContain(
      'Cannot continue',
    );
    expect(logged(store, 'session_end')).toMatchObject([{ status: 'succeeded' }]);
  });

  it.each(['cancel', 'shutdown'] as const)(
    'ends a takeover without an error when %s arrives while its continuation is being decided',
    async (outcome) => {
      vi.useFakeTimers();
      let cancelRequested = false;
      let deciding!: () => void;
      const reached = new Promise<void>((resolve) => {
        deciding = resolve;
      });
      let decide!: () => void;
      const decided = new Promise<void>((resolve) => {
        decide = resolve;
      });
      const continuation = vi
        .fn(async (_messages: AgentMessage[]): Promise<string | null> => {
          deciding();
          await decided;
          return INSTRUCTION;
        })
        // The first look, before the run starts, finds the file still owed.
        .mockResolvedValueOnce(INSTRUCTION);
      const { meta, store, settle, ctx } = await teachingRun(
        'pbl-role-takeover-stopped',
        continuation,
        { takeover: true, cancelRequested: () => cancelRequested },
      );
      const run = runSession(ctx, meta);
      await reached;
      if (outcome === 'cancel') cancelRequested = true;
      else {
        ctx.shuttingDown = true;
        ctx.running.get(meta.id)!.abort.abort();
      }
      // The cancel is picked up by the runner's own check.
      await vi.advanceTimersByTimeAsync(5_000);
      decide();
      await run;
      expect(continuation).toHaveBeenCalledTimes(2);
      expect(modelPasses()).toHaveLength(0);
      expect(settle).not.toHaveBeenCalled();
      expect(
        JSON.stringify([
          settlements(store),
          logged(store, 'session_end'),
          logged(store, 'session_interrupted'),
        ]),
      ).not.toContain('Cannot continue');
      if (outcome === 'cancel') {
        expect(settlements(store)).toEqual([
          expect.objectContaining({ status: 'cancelled', consumeCancelRequestedAt: 123 }),
        ]);
        expect(settlements(store)[0]).not.toHaveProperty('error');
        expect(logged(store, 'session_end')).toMatchObject([{ status: 'cancelled' }]);
      } else {
        // A stopping worker parks the run for the next one.
        expect(store.finishSession).not.toHaveBeenCalled();
        expect(logged(store, 'session_end')).toEqual([]);
        expect(logged(store, 'session_interrupted')).toMatchObject([{ reason: 'runner shutdown' }]);
        expect(store.releaseLease).toHaveBeenCalledWith(meta.id, WORKER_ID);
      }
      expect(ctx.running.size).toBe(0);
    },
  );
});
