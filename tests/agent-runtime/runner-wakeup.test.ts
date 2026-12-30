/**
 * Runner per-session NOTIFY wakeup wiring (hermetic unit port of the
 * reference's runner-notify PG contract).
 *
 * What is pinned here, with a REAL `runSession` loop and a fake Agent:
 *
 *  1. the runner registers exactly ONE `{kind:'session'}` wakeup subscription
 *     per run and removes it when the run ends (no leaked subscription);
 *  2. a session-route wake runs BOTH cheap point reads — `isCancelRequested`
 *     (the cancel check) and the drain (`listUserMessages`) — so a user
 *     message written by the control plane is steered into the live agent in
 *     the hundreds-of-ms range instead of on the 5s fallback poll;
 *  3. the 5s message/cancel polls stay as the lossy-NOTIFY backstop;
 *  4. a teaching run (`pbl-role-*`) answers the one input it started from: it
 *     settles on a reply the learner can read, gets one extra pass for an empty
 *     reply, records what the reply established before reporting success, and
 *     leaves a message that arrives meanwhile for the next claim;
 *  5. a reply whose record could not be made ends cancelled when the learner
 *     cancelled, is parked for the next worker when this one is stopping, lost
 *     its lease or runs an incompatible release, and otherwise fails as
 *     retryable -- on the run's own path and when a takeover finds the reply
 *     already saved.
 */
import { AgentSessionLeaseLostError, type PersistedAgentSessionEvent } from '@openmaic/storage';
import type { AgentOptions } from '@earendil-works/pi-agent-core';
import enUS from '@/lib/i18n/locales/en-US.json';
import jaJP from '@/lib/i18n/locales/ja-JP.json';
import zhCN from '@/lib/i18n/locales/zh-CN.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const mocks = vi.hoisted(() => {
  // The drain refuses to steer without a matching lease, and WORKER_ID is a
  // random-per-process value. Capture it from the first appendRunEvent call
  // (the runner passes WORKER_ID as its second argument) and hand it back
  // through getSession so `leaseMatches` sees a live, owned session.
  const history = { started: false };
  let workerId: string | undefined;
  let sessionId = 'session-wake';
  let deliveredUserMessageSeq = 0;
  const recordWorker = async (_id: string, worker: string, _event?: { type?: string }) => {
    workerId = worker;
    sessionId = _id;
    return 1;
  };
  const store = {
    appendRunEvent: vi.fn(recordWorker),
    pruneMessageUpdates: vi.fn(async () => 0),
    clearCancel: vi.fn(async () => undefined),
    finishSession: vi.fn(async () => true),
    getSession: vi.fn(async () =>
      workerId
        ? {
            id: sessionId,
            ownerId: 'owner-1',
            status: 'running',
            attempt: 1,
            deliveredUserMessageSeq,
            lease: { workerId, workerPid: process.pid, heartbeatAt: Date.now() },
          }
        : null,
    ),
    // The event log as the runner reads it: the user messages listUserMessages
    // models, as `user_message` events, and -- once started -- an earlier run.
    // Like the store, a read answers only with events after the seq it names.
    readEventsAfter: vi.fn(
      async (
        sessionId: string,
        afterSeq: number,
        _limit?: number,
      ): Promise<PersistedAgentSessionEvent[]> => [
        ...(history.started && afterSeq < 1
          ? [{ id: 1, ts: 1, attempt: 1, type: 'run_started', data: {} }]
          : []),
        ...(await store.listUserMessages(sessionId))
          .filter((message) => message.seq > afterSeq)
          .map((message) => ({
            id: message.seq,
            ts: message.ts,
            attempt: 1,
            type: 'user_message',
            data: {
              text: message.text,
              delivery: message.delivery,
              materials: message.materials,
              locale: message.locale,
            },
          })),
      ],
    ),
    heartbeat: vi.fn(async () => true),
    markUserMessageDelivered: vi.fn(async (_id, _worker, _attempt, messageSeq: number) => {
      deliveredUserMessageSeq = Math.max(deliveredUserMessageSeq, messageSeq);
      return true;
    }),
    getCancelRequestedAt: vi.fn(async (): Promise<number | null> => null),
    isCancelRequested: vi.fn(async () => false),
    listUserMessages: vi.fn(
      async (
        _sessionId?: string,
      ): Promise<
        Array<{
          seq: number;
          ts: number;
          text: string;
          delivery: string;
          materials: unknown[];
          locale?: string;
        }>
      > => [],
    ),
    releaseLease: vi.fn(async () => undefined),
    requeueForRetry: vi.fn(async () => false),
    requeueSession: vi.fn(async () => false),
  };
  const bus = {
    route: undefined as undefined | { kind: string; sessionId: string },
    wake: undefined as undefined | (() => void),
    unsubscribeWakeup: vi.fn(),
  };
  return {
    store,
    bus,
    teaching: {
      /** The history window the runner hands to a continuation; fresh for every test. */
      historyWindow: { stageKey: 'intro:0', studentTurns: 1 } as Record<string, unknown>,
      /** The host's record of what a delivered reply established. */
      settle: vi.fn(async (_messages: unknown[]) => undefined),
    },
    /** Transcript the next run finds in its entry tree (a run cut off mid-turn). */
    entrySeed: [] as unknown[],
    history,
    /** The default event append; a test that replaces it leaves it replaced. */
    recordWorker,
    resetWorker: () => {
      workerId = undefined;
      deliveredUserMessageSeq = 0;
      store.appendRunEvent.mockImplementation(async (id, worker) => {
        workerId = worker;
        sessionId = id;
        return 1;
      });
    },
  };
});

vi.mock('@/lib/server/agent-runtime/store', () => ({
  getAgentSessionStore: vi.fn(async () => mocks.store),
}));

// A teaching run with the real turn rules and no project behind it: a turn is its
// reply, an empty reply is owed one more pass, and the host records what a reply
// established. Only the study, its tools and its prompt are left out.
vi.mock('@/lib/server/pbl-v3/runner-tools', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/server/pbl-v3/runner-tools')>();
  type Messages = Parameters<typeof actual.teachingTurn>[0];
  return {
    ...actual,
    teachingRunnerConfig: vi.fn(async () => ({
      systemPrompt: 'Teaching test',
      preloadMessages: () => [],
      tools: [],
      allowedToolNames: new Set(),
      thinkingConfig: () => ({ mode: 'disabled' }),
      historyWindow: mocks.teaching.historyWindow,
      liveContext: () => '',
      replied: (messages: Messages) => actual.teachingTurn(messages).spoke,
      // Asynchronous like the real one, which reads the study before it answers.
      continuation: async (messages: Messages) =>
        actual.teachingTurn(messages).spoke ? null : 'Runtime continuation: reply now.',
      settle: mocks.teaching.settle,
    })),
  };
});

vi.mock('@/lib/server/agent-runtime/event-notify-bus', () => ({
  subscribeAgentEventWakeup: vi.fn(
    (route: { kind: string; sessionId: string }, wake: () => void) => {
      mocks.bus.route = route;
      mocks.bus.wake = wake;
      return mocks.bus.unsubscribeWakeup;
    },
  ),
}));

// The runner lists the session's materials to build the materials prompt
// block. No material store exists in this harness; an empty list keeps the
// prompt free of the block while the real tool builders stay loaded.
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
  const { InMemorySessionRepo, Session } = await import('@earendil-works/pi-agent-core');
  return {
    ...actual,
    AgentSessionEntryStorage: {
      open: async ({ sessionId }: { sessionId: string }) => {
        const storage = (await new InMemorySessionRepo().create({ id: sessionId })).getStorage();
        if (mocks.entrySeed.length) {
          const seeded = new Session(storage);
          for (const message of mocks.entrySeed.splice(0)) {
            await seeded.appendMessage(message as never);
          }
        }
        return storage;
      },
    },
  };
});

// No installed skills and no user-skill store: the skill surface is
// orthogonal to the wakeup under test.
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

// The owner-bound document store is setup-only in this harness; the tools
// built around it are never invoked.
vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', () => ({
  getBackgroundDocumentStore: vi.fn(async () => ({})),
}));

// Capability resolution stays hermetic: no web search and no voice
// registration backend in this harness.
vi.mock('@/lib/server/agent-runtime/web-search', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/server/agent-runtime/web-search')>();
  return { ...actual, resolveWebSearchCapability: () => null };
});
vi.mock('@/lib/server/agent-runtime/voice-clone-tools', async (importActual) => {
  const actual =
    await importActual<typeof import('@/lib/server/agent-runtime/voice-clone-tools')>();
  return { ...actual, hasConfiguredVoiceRegistrationCapability: () => false };
});

// A resolvable driver model with a no-op streamFn: the fake Agent below never
// reads the stream, so nothing touches a real model gateway.
vi.mock('@/lib/server/agent-runtime/agent-driver-model', () => ({
  resolveAgentDriverModel: vi.fn(async () => ({
    connection: {
      model: { id: 'wakeup-test' },
      modelId: 'wakeup-test',
      providerId: 'test',
      resolution: { registryId: 'openai' },
    },
    piModel: {
      id: 'wakeup-test',
      name: 'wakeup-test',
      api: 'openai-completions',
      provider: 'test',
      baseUrl: '',
      reasoning: true,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8_192,
    },
    wireMaxOutputTokens: undefined,
    reservedOutputTokens: 8_192,
  })),
}));
vi.mock('@/lib/agent/runtime/stream-fn', () => ({
  createCallLlmStreamFn: vi.fn(() => async () => undefined),
}));

/**
 * The fake Agent the runner constructs. `prompt` stays pending until the test
 * releases it (or an abort fires), keeping the session "running" while
 * messages/cancels are injected through the wakeup. A steered message is
 * folded into the entry tree via message_end so the runner's post-settle
 * undelivered-message check counts it as delivered.
 */
const fake = vi.hoisted(() => {
  class FakeAgent {
    state: { messages: unknown[]; errorMessage?: string } = { messages: [] };
    steerCalls: Array<{ role: string; content: unknown }> = [];
    afterToolCall?: AgentOptions['afterToolCall'];
    /** What the runner built the agent with: its tools, among them the material tools. */
    options: { initialState?: { tools?: unknown[] } } = {};
    /** Hold a steered message's message_end until `consumeSteered` (pi consumes later). */
    deferSteerEnd = false;
    private heldSteers: Array<{ role: string; content: unknown }> = [];
    promptCalls = 0;
    abortCalls = 0;
    private subscribers = new Set<(event: unknown) => void>();
    private release: (() => void) | null = null;

    reset(): void {
      this.state = { messages: [] };
      this.steerCalls = [];
      this.heldSteers = [];
      this.deferSteerEnd = false;
      this.promptCalls = 0;
      this.abortCalls = 0;
      this.subscribers = new Set();
      this.release = null;
    }

    subscribe(cb: (event: unknown) => void): () => void {
      this.subscribers.add(cb);
      return () => this.subscribers.delete(cb);
    }

    abort(): void {
      this.abortCalls += 1;
      this.release?.();
    }

    /** Test hook: let the pending prompt resolve so the run can settle. */
    releasePrompt(): void {
      this.release?.();
      this.release = null;
    }

    clearAllQueues(): void {
      // buildAgent's terminal-barrier hook only calls this on a length stop,
      // which this harness never produces.
    }

    async prompt(input: unknown): Promise<void> {
      this.promptCalls += 1;
      // The prompt becomes the first user message of the conversation (real pi
      // behaviour) — folded into the entry tree via message_end so the
      // runner's post-settle undelivered-message check counts it as delivered.
      const message = Array.isArray(input)
        ? input[0]
        : input && typeof input === 'object'
          ? input
          : { role: 'user', content: input };
      this.state.messages.push(message);
      this.emitMessageEnd(message as { role: string; content: unknown });
      await new Promise<void>((resolve) => {
        this.release = resolve;
      });
    }

    async continue(): Promise<void> {
      await this.prompt('');
    }

    async followUp(message: { role: string; content: unknown }): Promise<void> {
      await this.prompt(String((message as { content?: unknown })?.content ?? ''));
    }

    async waitForIdle(): Promise<void> {
      // Idle immediately after prompt resolves; the drain loop then drains and
      // settles. A blocked prompt never reaches here.
    }

    steer(message: { role: string; content: unknown }): void {
      this.steerCalls.push(message);
      if (this.deferSteerEnd) {
        this.heldSteers.push(message);
        return;
      }
      this.state.messages.push(message);
      this.emitMessageEnd(message);
    }

    /** Test hook: pi takes the held steered messages into the conversation. */
    consumeSteered(): void {
      for (const message of this.heldSteers.splice(0)) {
        this.state.messages.push(message);
        this.emitMessageEnd(message);
      }
    }

    private emitMessageEnd(message: { role: string; content: unknown }): void {
      const event = { type: 'message_end', message };
      for (const cb of [...this.subscribers]) cb(event);
    }
  }

  const current: { instance?: FakeAgent } = {};
  return { FakeAgent, current };
});

vi.mock('@earendil-works/pi-agent-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-agent-core')>();
  class MockAgent extends fake.FakeAgent {
    constructor(
      options: {
        initialState?: { tools?: unknown[] };
        afterToolCall?: AgentOptions['afterToolCall'];
      } = {},
    ) {
      super();
      this.options = options;
      this.afterToolCall = options.afterToolCall;
      // The runner constructs exactly one Agent per run; expose it so tests can
      // wait for the run to reach the prompt and observe its steer/abort.
      fake.current.instance = this;
    }
  }
  return { ...actual, Agent: MockAgent };
});

import { handOffRunningSessions, runSession } from '@/lib/server/agent-runtime/runner';
import { learningRunFailure } from '@/lib/server/pbl-v3/conversation';

const SESSION = {
  id: 'session-wake',
  ownerId: 'owner-1',
  prompt: 'Build a lesson',
  stageId: 'stage-1',
  existingCourse: false,
  status: 'running' as const,
  attempt: 1,
  createdAt: 1,
  updatedAt: 1,
  claimReason: 'queued' as const,
  claimSeq: 1,
  deliveredUserMessageSeq: 0,
};

async function waitForReady(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    // The run must be parked on the pending prompt AND its lease captured
    // (the worker id is learned from the first appendRunEvent call, which the
    // runner queues on its write chain before reaching the prompt). Without
    // the lease the drain would refuse to steer.
    if (
      fake.current.instance &&
      fake.current.instance.promptCalls > 0 &&
      mocks.store.appendRunEvent.mock.calls.length > 0
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run never reached a ready state');
}

describe('runSession NOTIFY wakeup wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fake.current.instance?.reset();
    fake.current.instance = undefined;
    mocks.resetWorker();
    mocks.teaching.historyWindow = { stageKey: 'intro:0', studentTurns: 1 };
    mocks.teaching.settle.mockReset().mockResolvedValue(undefined);
    mocks.entrySeed.length = 0;
    mocks.store.getCancelRequestedAt.mockResolvedValue(null);
    mocks.bus.route = undefined;
    mocks.bus.wake = undefined;
    mocks.store.listUserMessages.mockResolvedValue([]);
  });

  it('uses the lease identity captured for this claim rather than the process identity', async () => {
    const workerId = 'unique-claim-worker';
    const run = runSession(
      { running: new Map(), shuttingDown: false },
      { ...SESSION, lease: { workerId, workerPid: process.pid, heartbeatAt: Date.now() } },
    );
    try {
      await waitForReady();
      expect(mocks.store.appendRunEvent.mock.calls[0]?.[1]).toBe(workerId);
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(mocks.store.finishSession).toHaveBeenCalledWith(
      'session-wake',
      workerId,
      expect.anything(),
    );
  });

  it('subscribes to the session route, wakes the cancel check and drain, and unsubscribes on settle', async () => {
    const run = runSession({ running: new Map(), shuttingDown: false }, SESSION);
    await waitForReady();

    expect(mocks.bus.route).toEqual({ kind: 'session', sessionId: 'session-wake' });
    expect(mocks.bus.wake).toBeTypeOf('function');

    // A user message lands on the control plane; the SAME wake that fired for
    // it must drain it into the live agent immediately — no 5s fallback poll.
    mocks.store.listUserMessages.mockResolvedValueOnce([
      { seq: 2, ts: 1, text: 'follow-up from the control plane', delivery: 'steer', materials: [] },
    ]);
    mocks.bus.wake?.();
    await vi.waitFor(() => {
      expect(fake.current.instance?.steerCalls).toEqual([
        expect.objectContaining({ role: 'user', content: 'follow-up from the control plane' }),
      ]);
    });
    // The wake runs BOTH cheap point reads: the drain above and the cancel
    // check — one shared subscription, two checks (reference semantics).
    expect(mocks.store.listUserMessages).toHaveBeenCalledWith('session-wake');
    expect(mocks.store.getCancelRequestedAt).toHaveBeenCalled();

    // Release the pending prompt and let the run settle; the subscription must
    // go away with it.
    fake.current.instance?.releasePrompt();
    await run;
    expect(mocks.store.markUserMessageDelivered).toHaveBeenCalledWith(
      'session-wake',
      expect.any(String),
      1,
      2,
    );
    expect(mocks.store.requeueSession).not.toHaveBeenCalled();
    expect(mocks.bus.unsubscribeWakeup).toHaveBeenCalledOnce();
  });

  it('delivers the durable opening message once and does not requeue after settlement', async () => {
    mocks.store.listUserMessages.mockResolvedValue([
      { seq: 1, ts: 1, text: 'Build a lesson', delivery: 'queued', materials: [] },
    ]);

    const run = runSession({ running: new Map(), shuttingDown: false }, SESSION);
    await waitForReady();
    fake.current.instance?.releasePrompt();
    await run;

    expect(mocks.store.markUserMessageDelivered).toHaveBeenCalledWith(
      'session-wake',
      expect.any(String),
      1,
      1,
    );
    expect(fake.current.instance?.promptCalls).toBe(1);
    expect(mocks.store.requeueSession).not.toHaveBeenCalled();
    expect(mocks.store.requeueForRetry).not.toHaveBeenCalled();
  });

  it('rescues exactly once when a message lands after the final drain', async () => {
    const opening = { seq: 1, ts: 1, text: 'Build a lesson', delivery: 'queued', materials: [] };
    const late = { seq: 2, ts: 2, text: 'One more change', delivery: 'steer', materials: [] };
    mocks.store.listUserMessages.mockResolvedValue([opening]);
    mocks.store.requeueSession.mockResolvedValueOnce(true).mockResolvedValue(false);

    const run = runSession({ running: new Map(), shuttingDown: false }, SESSION);
    await waitForReady();
    mocks.store.appendRunEvent.mockImplementation(async (_id, _worker, event) => {
      if (event?.type === 'session_end') {
        mocks.store.listUserMessages.mockResolvedValue([opening, late]);
      }
      return 10;
    });
    fake.current.instance?.releasePrompt();
    await run;

    expect(mocks.store.markUserMessageDelivered).toHaveBeenCalledWith(
      'session-wake',
      expect.any(String),
      1,
      1,
    );
    expect(mocks.store.requeueSession).toHaveBeenCalledOnce();
    expect(mocks.store.requeueForRetry).not.toHaveBeenCalled();
  });

  const opening = { seq: 1, ts: 1, text: 'Build a lesson', delivery: 'queued', materials: [] };
  const late = { seq: 2, ts: 2, text: 'My reply', delivery: 'steer', materials: [] };
  const teachingSession = { ...SESSION, id: 'pbl-role-wake' };
  const NO_REPLY = 'Teaching turn ended without a reply for the learner. Retry to continue.';
  const UNSETTLED = 'Teaching turn ended without recording its progress. Retry to continue.';
  function finishTool(name: string, isError = false) {
    const toolCall = { type: 'toolCall' as const, id: 'content-tool', name, arguments: {} };
    return fake.current.instance!.afterToolCall!({
      assistantMessage: {
        role: 'assistant',
        content: [toolCall],
        api: 'openai-completions',
        provider: 'test',
        model: 'wakeup-test',
        timestamp: 1,
        stopReason: 'toolUse',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      toolCall,
      args: {},
      isError,
      result: { content: [], details: {} },
      context: { systemPrompt: 'Teaching test', messages: [], tools: [] },
    });
  }
  /** The model's reply, as it stands in the transcript when the loop goes idle. */
  function reply(text: string) {
    fake.current.instance!.state.messages.push({
      role: 'assistant',
      content: text ? [{ type: 'text', text }] : [],
      stopReason: 'stop',
    });
  }
  async function waitForPrompt(count: number) {
    await vi.waitFor(() => expect(fake.current.instance?.promptCalls).toBe(count));
  }
  /** How the run reported its end to the session store. */
  const settlement = () =>
    (mocks.store.finishSession.mock.calls.at(-1) as unknown[] | undefined)?.[2] as
      | { status: string; error?: string }
      | undefined;

  it('ends a teaching turn on offered replies, and on no other content tool', async () => {
    mocks.store.listUserMessages.mockResolvedValue([opening]);
    const run = runSession({ running: new Map(), shuttingDown: false }, teachingSession);
    try {
      await waitForReady();
      expect(await finishTool('cue_user')).toMatchObject({ terminate: true });
      // A rejected offer is a tool error the tutor recovers from in the same turn.
      expect(await finishTool('cue_user', true)).toMatchObject({ terminate: false });
      for (const name of ['read_file', 'write_file', 'run_build', 'wb_draw_text', 'point_at_code'])
        expect(await finishTool(name)).toBeUndefined();
      // Tools of the earlier teaching protocol, as old transcripts name them, end nothing.
      for (const name of ['request_skill_review', 'request_learner_help', 'complete_stage'])
        expect(await finishTool(name)).toBeUndefined();
      reply('Which of these would you try first?');
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(settlement()).toMatchObject({ status: 'succeeded' });
  });

  it('does not end an ordinary session on a tool named like a teaching one', async () => {
    const run = runSession({ running: new Map(), shuttingDown: false }, SESSION);
    try {
      await waitForReady();
      expect(await finishTool('cue_user')).toBeUndefined();
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
  });

  it('settles a teaching turn on its reply and records what the reply established', async () => {
    mocks.store.listUserMessages.mockResolvedValue([opening]);
    const run = runSession({ running: new Map(), shuttingDown: false }, teachingSession);
    try {
      await waitForReady();
      reply('A parameter names an input.');
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    // One pass: a turn with a reply is owed nothing more.
    expect(fake.current.instance?.promptCalls).toBe(1);
    expect(mocks.teaching.settle).toHaveBeenCalledOnce();
    expect(mocks.teaching.settle.mock.calls[0]![0].at(-1)).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'A parameter names an input.' }],
    });
    expect(settlement()).toMatchObject({ status: 'succeeded' });
    expect(settlement()?.error).toBeUndefined();
    // The host's record is made before the run reports success.
    expect(mocks.teaching.settle.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.store.finishSession.mock.invocationCallOrder.at(-1)!,
    );
  });

  it('gives an empty reply one more pass and settles on the reply that follows', async () => {
    mocks.store.listUserMessages.mockResolvedValue([opening]);
    const run = runSession({ running: new Map(), shuttingDown: false }, teachingSession);
    try {
      await waitForReady();
      reply('');
      fake.current.instance?.releasePrompt();
      await waitForPrompt(2);
      // The instruction for the extra pass is request-only: it rides in the history window.
      expect(mocks.teaching.historyWindow.continuationInstruction).toBe(
        'Runtime continuation: reply now.',
      );
      expect(mocks.teaching.settle).not.toHaveBeenCalled();
      reply('A parameter names an input.');
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(fake.current.instance?.promptCalls).toBe(2);
    expect(mocks.teaching.settle).toHaveBeenCalledOnce();
    expect(settlement()).toMatchObject({ status: 'succeeded' });
  });

  it('fails a teaching turn that still has no reply after its one extra pass', async () => {
    mocks.store.listUserMessages.mockResolvedValue([opening]);
    const run = runSession({ running: new Map(), shuttingDown: false }, teachingSession);
    try {
      await waitForReady();
      reply('');
      fake.current.instance?.releasePrompt();
      await waitForPrompt(2);
      reply('');
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    // Exactly one extra pass, never a loop.
    expect(fake.current.instance?.promptCalls).toBe(2);
    expect(settlement()).toMatchObject({ status: 'failed', error: NO_REPLY });
    // Nothing was delivered, so there is nothing for the host to record.
    expect(mocks.teaching.settle).not.toHaveBeenCalled();
    // The learner sees a turn they can retry, not a provider failure.
    expect(learningRunFailure(settlement()?.error)).toBe('incomplete');
  });

  it('fails a replied turn as retryable when its progress could not be recorded', async () => {
    mocks.store.listUserMessages.mockResolvedValue([opening]);
    mocks.teaching.settle.mockRejectedValue(new Error('database unavailable'));
    const run = runSession({ running: new Map(), shuttingDown: false }, teachingSession);
    try {
      await waitForReady();
      reply('A parameter names an input.');
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(settlement()).toMatchObject({ status: 'failed', error: UNSETTLED });
    // A reply is on screen, so the learner is not told that none was generated.
    expect(learningRunFailure(settlement()?.error)).toBe('unavailable');
    expect(settlement()?.error).not.toContain('database');
  });

  it('records nothing for a teaching turn the learner cancelled', async () => {
    mocks.store.listUserMessages.mockResolvedValue([opening]);
    const run = runSession({ running: new Map(), shuttingDown: false }, teachingSession);
    try {
      await waitForReady();
      reply('A parameter names an input.');
      mocks.store.getCancelRequestedAt.mockResolvedValue(123 as never);
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(settlement()).toMatchObject({ status: 'cancelled' });
    expect(mocks.teaching.settle).not.toHaveBeenCalled();
  });

  type Ctx = Parameters<typeof runSession>[0];
  /** Why the record of a reply could not be made, apart from an ordinary failure. */
  const PARKED = ['shutdown', 'lease-lost', 'schema-refusal'] as const;
  /** `settle` fails the way a stopping worker, a lost lease or a newer schema makes it fail. */
  function failSettle(ctx: Ctx, reason: (typeof PARKED)[number] | 'error', meanwhile?: () => void) {
    mocks.teaching.settle.mockImplementation(async () => {
      meanwhile?.();
      if (reason === 'shutdown') ctx.shuttingDown = true;
      if (reason === 'lease-lost')
        throw new AgentSessionLeaseLostError('pbl-role-wake', 'another-worker', 1);
      if (reason === 'schema-refusal')
        throw Object.assign(new Error('database is ahead of this release'), {
          name: 'SchemaVersionAheadError',
        });
      throw new Error('database unavailable');
    });
  }
  /** Data of the events of one type the run appended to the session log, in order. */
  const logged = (type: string) =>
    mocks.store.appendRunEvent.mock.calls
      .map((call) => (call as unknown[])[2] as { type: string; data: Record<string, unknown> })
      .filter((event) => event.type === type)
      .map((event) => event.data);
  /** Every way the run reported an end to the session store. */
  const settlements = () =>
    mocks.store.finishSession.mock.calls.map(
      (call) => (call as unknown[])[2] as { status: string; error?: string },
    );
  /** A lost lease retires the claim before its last writes unwind; let them finish. */
  const unwound = () => new Promise((resolve) => setTimeout(resolve, 30));
  /** What parking a run looks like, by the reason it could not record its reply. */
  function expectParked(ctx: Ctx, reason: (typeof PARKED)[number]) {
    expect(mocks.teaching.settle).toHaveBeenCalledOnce();
    // Not the learner's failed turn: nothing is reported to the store as an end.
    expect(mocks.store.finishSession).not.toHaveBeenCalled();
    expect(logged('session_end')).toEqual([]);
    expect(mocks.store.requeueSession).not.toHaveBeenCalled();
    expect(mocks.store.requeueForRetry).not.toHaveBeenCalled();
    if (reason === 'lease-lost') {
      // The lease is another worker's now: nothing of it is left to release or to log under.
      expect(mocks.store.releaseLease).not.toHaveBeenCalled();
      expect(logged('session_interrupted')).toEqual([]);
    } else {
      expect(mocks.store.releaseLease).toHaveBeenCalledOnce();
      expect(mocks.store.releaseLease).toHaveBeenCalledWith('pbl-role-wake', expect.any(String));
    }
    if (reason === 'schema-refusal') {
      // An incompatible release also takes the whole worker out of service.
      expect(ctx.shuttingDown).toBe(true);
      expect(ctx.onSchemaRefusal).toHaveBeenCalledOnce();
      expect(logged('session_interrupted')).toMatchObject([
        { reason: 'schema compatibility changed', attempt: 1 },
      ]);
    }
  }

  it.each(PARKED)(
    'parks a replied turn whose progress could not be recorded because of %s',
    async (reason) => {
      mocks.store.listUserMessages.mockResolvedValue([opening]);
      const ctx = {
        running: new Map(),
        shuttingDown: false,
        onSchemaRefusal: vi.fn(async () => {}),
      };
      failSettle(ctx, reason);
      const run = runSession(ctx, teachingSession);
      try {
        await waitForReady();
        reply('A parameter names an input.');
      } finally {
        fake.current.instance?.releasePrompt();
        await run;
      }
      await unwound();
      expectParked(ctx, reason);
      if (reason === 'shutdown')
        expect(logged('session_interrupted')).toMatchObject([
          { reason: 'runner shutdown', attempt: 1 },
        ]);
      expect(ctx.running.size).toBe(0);
    },
  );

  it('ends a replied turn as cancelled when the cancel lands while its progress is recorded', async () => {
    mocks.store.listUserMessages.mockResolvedValue([opening]);
    const ctx = { running: new Map(), shuttingDown: false };
    // A cancel fences the write, which then reports a lost lease.
    failSettle(ctx, 'lease-lost', () =>
      mocks.store.getCancelRequestedAt.mockResolvedValue(123 as never),
    );
    const run = runSession(ctx, teachingSession);
    try {
      await waitForReady();
      reply('A parameter names an input.');
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    await unwound();
    expect(mocks.teaching.settle).toHaveBeenCalledOnce();
    expect(settlements()).toEqual([
      {
        status: 'cancelled',
        resetAttempt: true,
        expectedAttempt: 1,
        consumeCancelRequestedAt: 123,
      },
    ]);
    expect(logged('session_end')).toMatchObject([{ status: 'cancelled' }]);
    expect(logged('session_end')[0]).not.toHaveProperty('error');
    expect(mocks.store.releaseLease).not.toHaveBeenCalled();
  });

  /** A turn whose reply was saved before its worker stopped: the next claim finds it complete. */
  function seedRepliedTurn() {
    mocks.entrySeed.push(
      { role: 'user', content: 'Build a lesson', timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'A parameter names an input.' }],
        stopReason: 'stop',
        timestamp: 2,
      },
    );
  }
  const takeover = { ...teachingSession, claimReason: 'orphaned' as const };
  /** The run's own abort signal, as it was handed to the teaching configuration. */
  async function claimSignal(): Promise<AbortSignal> {
    const { teachingRunnerConfig } = await import('@/lib/server/pbl-v3/runner-tools');
    return vi.mocked(teachingRunnerConfig).mock.calls.at(-1)![0].signal;
  }

  it('records an already-saved reply on takeover without another model pass', async () => {
    seedRepliedTurn();
    await runSession({ running: new Map(), shuttingDown: false }, takeover);
    // The run ends before an agent is built: the reply is not generated again.
    expect(fake.current.instance).toBeUndefined();
    expect(mocks.teaching.settle).toHaveBeenCalledOnce();
    expect(
      mocks.teaching.settle.mock.calls[0]![0].map((m) => (m as { role: string }).role),
    ).toEqual(['user', 'assistant']);
    expect(settlements()).toEqual([
      { status: 'succeeded', resetAttempt: true, expectedAttempt: 1 },
    ]);
    expect(logged('session_end')).toMatchObject([{ status: 'succeeded' }]);
    expect(mocks.teaching.settle.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.store.finishSession.mock.invocationCallOrder[0]!,
    );
    // The claim was this run's to the end.
    expect((await claimSignal()).aborted).toBe(false);
  });

  it('fails a takeover as retryable when the already-saved reply could not be recorded', async () => {
    seedRepliedTurn();
    const ctx = { running: new Map(), shuttingDown: false };
    // A message that arrives meanwhile is picked up by the next claim.
    failSettle(ctx, 'error', () => mocks.store.listUserMessages.mockResolvedValue([late]));
    mocks.store.requeueSession.mockResolvedValueOnce(true);
    await runSession(ctx, takeover);
    expect(fake.current.instance).toBeUndefined();
    expect(mocks.teaching.settle).toHaveBeenCalledOnce();
    // A failed attempt keeps its count: only the status, the reason and the fence are sent.
    expect(settlements()).toEqual([{ status: 'failed', error: UNSETTLED, expectedAttempt: 1 }]);
    expect(logged('session_end')).toMatchObject([{ status: 'failed', error: UNSETTLED }]);
    expect(learningRunFailure(settlement()?.error)).toBe('unavailable');
    expect(JSON.stringify(logged('session_end'))).not.toContain('database');
    expect(mocks.store.releaseLease).not.toHaveBeenCalled();
    expect(mocks.store.requeueSession).toHaveBeenCalledOnce();
  });

  it.each(['error', 'lease-lost', 'shutdown'] as const)(
    'ends a takeover as cancelled, never failed or parked, when a cancel exists and settle fails with %s',
    async (reason) => {
      seedRepliedTurn();
      const ctx = { running: new Map(), shuttingDown: false };
      failSettle(ctx, reason, () => {
        mocks.store.getCancelRequestedAt.mockResolvedValue(123 as never);
        mocks.store.listUserMessages.mockResolvedValue([late]);
      });
      await runSession(ctx, takeover);
      await unwound();
      expect(mocks.teaching.settle).toHaveBeenCalledOnce();
      expect(settlements()).toEqual([
        {
          status: 'cancelled',
          resetAttempt: true,
          expectedAttempt: 1,
          consumeCancelRequestedAt: 123,
        },
      ]);
      expect(logged('session_end')).toMatchObject([{ status: 'cancelled' }]);
      expect(logged('session_end')[0]).not.toHaveProperty('error');
      expect(logged('session_interrupted')).toEqual([]);
      expect(mocks.store.releaseLease).not.toHaveBeenCalled();
      // A cancelled turn is not requeued for the message that arrived meanwhile.
      expect(mocks.store.requeueSession).not.toHaveBeenCalled();
      expect(mocks.store.requeueForRetry).not.toHaveBeenCalled();
      expect(fake.current.instance).toBeUndefined();
    },
  );

  it.each(PARKED)(
    'parks a takeover whose already-saved reply could not be recorded because of %s',
    async (reason) => {
      seedRepliedTurn();
      const ctx = {
        running: new Map(),
        shuttingDown: false,
        onSchemaRefusal: vi.fn(async () => {}),
      };
      failSettle(ctx, reason, () => mocks.store.listUserMessages.mockResolvedValue([late]));
      await runSession(ctx, takeover);
      await unwound();
      expectParked(ctx, reason);
      // The run had not announced itself yet, so a stopping worker leaves no frame behind.
      if (reason === 'shutdown') expect(logged('session_interrupted')).toEqual([]);
      expect(fake.current.instance).toBeUndefined();
      expect(ctx.running.size).toBe(0);
    },
  );

  it('treats a takeover settle the store refuses as a lost claim', async () => {
    seedRepliedTurn();
    mocks.teaching.settle.mockImplementation(async () => {
      mocks.store.listUserMessages.mockResolvedValue([late]);
      return undefined;
    });
    // Another worker took the claim between the record and the report.
    mocks.store.finishSession.mockResolvedValueOnce(false);
    await runSession({ running: new Map(), shuttingDown: false }, takeover);
    await unwound();
    expect(settlements()).toEqual([
      { status: 'succeeded', resetAttempt: true, expectedAttempt: 1 },
    ]);
    expect((await claimSignal()).aborted).toBe(true);
    // The new owner decides what the late message needs.
    expect(mocks.store.requeueSession).not.toHaveBeenCalled();
    expect(mocks.store.requeueForRetry).not.toHaveBeenCalled();
  });

  it('leaves a learner message that arrives during a teaching turn for the next claim', async () => {
    mocks.store.listUserMessages.mockResolvedValue([opening]);
    const run = runSession({ running: new Map(), shuttingDown: false }, teachingSession);
    try {
      await waitForReady();
      mocks.store.listUserMessages.mockResolvedValue([opening, late]);
      mocks.bus.wake?.();
      // A teaching turn answers the input it started from; the wake still checks for a cancel.
      await vi.waitFor(() => expect(mocks.store.getCancelRequestedAt).toHaveBeenCalled());
      reply('A parameter names an input.');
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(fake.current.instance?.steerCalls).toHaveLength(0);
    expect(mocks.store.markUserMessageDelivered.mock.calls.some((call) => call[3] === 2)).toBe(
      false,
    );
    expect(settlement()).toMatchObject({ status: 'succeeded' });
    expect(mocks.store.requeueSession).toHaveBeenCalledOnce();
  });

  it.each(['session-wake', 'pbl-role-wake'])(
    'preserves V3 frozen history while retaining ordinary snapshot pruning for %s',
    async (id) => {
      const run = runSession({ running: new Map(), shuttingDown: false }, { ...SESSION, id });
      try {
        await waitForReady();
        // A teaching turn settles on its reply; without one the run would ask for another pass.
        if (id.startsWith('pbl-role-')) reply('A parameter names an input.');
      } finally {
        fake.current.instance?.releasePrompt();
        await run;
      }
      if (id.startsWith('pbl-role-'))
        expect(mocks.store.pruneMessageUpdates).not.toHaveBeenCalled();
      else expect(mocks.store.pruneMessageUpdates).toHaveBeenCalled();
    },
  );

  it('releases a revoked teaching claim and its timers even when Agent abort never settles its prompt', async () => {
    const ctx = { running: new Map(), shuttingDown: false };
    const run = runSession(ctx, { ...SESSION, id: 'pbl-role-uncooperative' });
    await waitForReady();
    const agent = fake.current.instance!;
    const abort = vi.spyOn(agent, 'abort').mockImplementation(() => {});
    mocks.store.heartbeat.mockResolvedValueOnce(false);
    try {
      await vi.waitFor(() => expect(ctx.running.size).toBe(0), { timeout: 4000 });
      await run;
      expect(abort).toHaveBeenCalled();
      expect(mocks.bus.unsubscribeWakeup).toHaveBeenCalledOnce();
      const replacement = { abort: new AbortController() };
      ctx.running.set('pbl-role-uncooperative', replacement);
      agent.releasePrompt();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(ctx.running.get('pbl-role-uncooperative')).toBe(replacement);
      expect(mocks.store.finishSession).not.toHaveBeenCalled();
    } finally {
      agent.releasePrompt();
      abort.mockRestore();
      await run;
    }
  });

  it('still unsubscribes when setup fails before the agent is built', async () => {
    // A driver-model failure kills the run during setup — the wakeup
    // subscription created before the try must still be cleaned up.
    const { resolveAgentDriverModel } =
      await import('@/lib/server/agent-runtime/agent-driver-model');
    vi.mocked(resolveAgentDriverModel).mockRejectedValueOnce(new Error('driver unavailable'));

    await runSession({ running: new Map(), shuttingDown: false }, SESSION);

    expect(mocks.bus.route).toEqual({ kind: 'session', sessionId: 'session-wake' });
    expect(mocks.bus.unsubscribeWakeup).toHaveBeenCalledOnce();
  });

  // While the runner drains for shutdown (ctx.shuttingDown, nothing aborted),
  // the running turn finishes as it is; nothing new is steered into it.
  const posted = {
    seq: 2,
    ts: 2,
    text: 'Posted during the drain',
    delivery: 'steer',
    materials: [],
  };
  const settleTick = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('does not steer a message that arrives while the runner drains; the settle requeues it', async () => {
    const ctx = { running: new Map(), shuttingDown: false };
    const run = runSession(ctx, SESSION);
    try {
      await waitForReady();
      ctx.shuttingDown = true;
      mocks.store.listUserMessages.mockResolvedValue([posted]);
      mocks.bus.wake?.();
      await vi.waitFor(() => expect(mocks.store.getCancelRequestedAt).toHaveBeenCalled());
      await settleTick();
      expect(fake.current.instance?.steerCalls).toHaveLength(0);
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(mocks.store.finishSession).toHaveBeenCalledWith(
      'session-wake',
      expect.any(String),
      expect.objectContaining({ status: 'succeeded' }),
    );
    expect(mocks.store.markUserMessageDelivered.mock.calls.some((call) => call[3] === 2)).toBe(
      false,
    );
    expect(mocks.store.requeueSession).toHaveBeenCalledOnce();
  });

  it('does not steer from a drain that was already reading when the runner started draining', async () => {
    const ctx = { running: new Map(), shuttingDown: false };
    const run = runSession(ctx, SESSION);
    let finishRead: ((messages: (typeof posted)[]) => void) | undefined;
    try {
      await waitForReady();
      mocks.store.listUserMessages.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      );
      mocks.bus.wake?.();
      await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
      ctx.shuttingDown = true;
      mocks.store.listUserMessages.mockResolvedValue([posted]);
      finishRead!([posted]);
      await settleTick();
      expect(fake.current.instance?.steerCalls).toHaveLength(0);
    } finally {
      finishRead?.([posted]);
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(mocks.store.requeueSession).toHaveBeenCalledOnce();
  });

  it('keeps settling a cancel the run sees during the drain as cancelled', async () => {
    const ctx = { running: new Map(), shuttingDown: false };
    const run = runSession(ctx, SESSION);
    try {
      await waitForReady();
      ctx.shuttingDown = true;
      mocks.store.getCancelRequestedAt.mockResolvedValue(42);
      // The cancel check aborts the run; the fake agent's abort ends its prompt.
      mocks.bus.wake?.();
      await run;
    } finally {
      mocks.store.getCancelRequestedAt.mockResolvedValue(null);
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(mocks.store.finishSession).toHaveBeenCalledWith(
      'session-wake',
      expect.any(String),
      expect.objectContaining({ status: 'cancelled', consumeCancelRequestedAt: 42 }),
    );
    expect(mocks.store.releaseLease).not.toHaveBeenCalled();
    expect(mocks.store.appendRunEvent.mock.calls.map((call) => call[2]?.type)).not.toContain(
      'session_interrupted',
    );
  });

  it('settles a cancel recorded but not yet seen as cancelled when the shutdown hands the run off', async () => {
    const ctx = { running: new Map(), shuttingDown: false };
    const run = runSession(ctx, SESSION);
    try {
      await waitForReady();
      // Committed by the cancel route, but no wake or poll has delivered it.
      mocks.store.getCancelRequestedAt.mockResolvedValue(42);
      expect(handOffRunningSessions(ctx)).toBe(1);
      await run;
    } finally {
      mocks.store.getCancelRequestedAt.mockResolvedValue(null);
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(mocks.store.finishSession).toHaveBeenCalledWith(
      'session-wake',
      expect.any(String),
      expect.objectContaining({ status: 'cancelled', consumeCancelRequestedAt: 42 }),
    );
    expect(mocks.store.releaseLease).not.toHaveBeenCalled();
    expect(mocks.store.appendRunEvent.mock.calls.map((call) => call[2]?.type)).not.toContain(
      'session_interrupted',
    );
  });

  it('still completes an empty teaching reply while the runner drains', async () => {
    const ctx = { running: new Map(), shuttingDown: false };
    const run = runSession(ctx, teachingSession);
    try {
      await waitForReady();
      ctx.shuttingDown = true;
      fake.current.instance?.releasePrompt();
      // The repair continues the turn once; settling it unrepaired would fail it.
      await vi.waitFor(() => expect(fake.current.instance?.promptCalls).toBe(2));
      fake.current.instance!.state.messages.push({
        role: 'assistant',
        content: [{ type: 'text', text: 'Ready to review.' }],
      });
    } finally {
      fake.current.instance?.releasePrompt();
      await run;
    }
    expect(mocks.store.finishSession).toHaveBeenCalledWith(
      'pbl-role-wake',
      expect.any(String),
      expect.objectContaining({ status: 'succeeded' }),
    );
  });
});

/**
 * #1880: the material tools speak the language of the user message the run is
 * answering. These runs go through the REAL `runSession` and call the
 * `list_materials` the runner registered, on a conversation source whose
 * parse failed because no parser is configured; its `reason` shows which
 * language is in effect.
 */
describe('runSession material wording follows the consumed message', () => {
  const REASON = {
    'zh-CN': zhCN.workspace.knowledgeBase.failure.service_unavailable.label,
    'en-US': enUS.workspace.knowledgeBase.failure.service_unavailable.label,
    'ja-JP': jaJP.workspace.knowledgeBase.failure.service_unavailable.label,
  } as const;
  const message = (seq: number, locale?: string) => ({
    seq,
    ts: seq,
    text: `message ${seq}`,
    delivery: 'queued',
    materials: [],
    ...(locale ? { locale } : {}),
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    fake.current.instance?.reset();
    fake.current.instance = undefined;
    mocks.resetWorker();
    // An earlier test replaces the append; the drain needs the lease it records.
    mocks.store.appendRunEvent.mockImplementation(mocks.recordWorker);
    mocks.store.listUserMessages.mockResolvedValue([]);
    const { listSessionScopeMaterials } =
      await import('@/lib/server/agent-runtime/material-resolver');
    vi.mocked(listSessionScopeMaterials).mockResolvedValue([
      {
        origin: 'session',
        record: {
          id: 'mat_failed',
          sessionId: 'session-wake',
          kind: 'source',
          title: 'deck.pptx',
          ownerMaterialId: null,
          sourceUrl: null,
          textAssetId: null,
          rawAssetId: 'raw',
          textChars: 0,
          derivedFrom: null,
          extraction: {
            status: 'failed',
            attempts: 1,
            error: 'no parser: set PARSER_BASE_URL and PARSER_API_KEY',
            reasonCode: 'service_unavailable',
          },
          createdAt: new Date(0).toISOString(),
        },
      },
    ] as never);
  });

  /** What the registered list_materials says about the failed source right now. */
  async function listedReason(): Promise<string> {
    const tools = (fake.current.instance?.options.initialState?.tools ?? []) as Array<{
      name: string;
      execute: (id: string, params: unknown) => Promise<{ details: unknown }>;
    }>;
    const list = tools.find((candidate) => candidate.name === 'list_materials')!;
    const { details } = await list.execute('list', {});
    const wire = JSON.stringify(details);
    expect(wire).not.toContain('PARSER_BASE_URL');
    return (details as { materials: Array<{ extraction: { reason: string } }> }).materials[0]!
      .extraction.reason;
  }

  async function settle(run: Promise<void>): Promise<void> {
    fake.current.instance?.releasePrompt();
    await run;
  }

  it('uses the language the session was created in for a first prompt with no message event', async () => {
    const run = runSession(
      { running: new Map(), shuttingDown: false },
      { ...SESSION, locale: 'en-US' },
    );
    await waitForReady();
    expect(await listedReason()).toBe(REASON['en-US']);
    await settle(run);
  });

  it('falls back to the project default when neither the session nor a message names one', async () => {
    const run = runSession({ running: new Map(), shuttingDown: false }, SESSION);
    await waitForReady();
    expect(await listedReason()).toBe(REASON['zh-CN']);
    await settle(run);
  });

  it('answers queued messages in their own language, each from when it is consumed', async () => {
    // Two queued messages: the run starts from the first; the second's
    // language must not reach the turn before it.
    mocks.store.listUserMessages.mockResolvedValue([message(5, 'en-US'), message(6, 'ja-JP')]);
    const run = runSession(
      { running: new Map(), shuttingDown: false },
      { ...SESSION, locale: 'zh-CN' },
    );
    await waitForReady();
    expect(await listedReason()).toBe(REASON['en-US']);

    // The second is drained and handed to pi, but not yet consumed.
    fake.current.instance!.deferSteerEnd = true;
    mocks.bus.wake?.();
    await vi.waitFor(() => expect(fake.current.instance?.steerCalls).toHaveLength(1));
    expect(await listedReason()).toBe(REASON['en-US']);

    // Pi takes it into the conversation: from its turn on, its language.
    fake.current.instance!.consumeSteered();
    expect(await listedReason()).toBe(REASON['ja-JP']);
    await settle(run);
  });

  it('keeps the language in effect when a steered message names none, or an unsupported one', async () => {
    mocks.store.listUserMessages.mockResolvedValue([message(5, 'en-US')]);
    const run = runSession({ running: new Map(), shuttingDown: false }, SESSION);
    await waitForReady();
    expect(await listedReason()).toBe(REASON['en-US']);
    mocks.store.listUserMessages.mockResolvedValue([
      message(5, 'en-US'),
      message(6),
      message(7, 'xx-YY'),
    ]);
    mocks.bus.wake?.();
    await vi.waitFor(() => expect(fake.current.instance?.steerCalls).toHaveLength(2));
    expect(await listedReason()).toBe(REASON['en-US']);
    await settle(run);
  });

  it('restores the language of the last consumed message after a restart with nothing pending', async () => {
    // Both messages were consumed before the worker died; the session itself
    // was created in English. The resumed run must not fall back to that.
    mocks.store.listUserMessages.mockResolvedValue([message(5, 'en-US'), message(6, 'ja-JP')]);
    const run = runSession(
      { running: new Map(), shuttingDown: false },
      { ...SESSION, locale: 'en-US', claimReason: 'orphaned', deliveredUserMessageSeq: 6 },
    );
    await waitForReady();
    expect(await listedReason()).toBe(REASON['ja-JP']);
    await settle(run);
  });

  it('continues a cut-off turn in its own language, not that of a message queued since', async () => {
    // The worker died mid-turn after consuming message 5; message 6 arrived
    // meanwhile. The takeover continues turn 5 -- and only consuming 6 moves on.
    mocks.entrySeed.push({ role: 'user', content: 'message 5', timestamp: 5 });
    mocks.history.started = true;
    mocks.store.listUserMessages.mockResolvedValue([message(5, 'en-US'), message(6, 'ja-JP')]);
    const run = runSession(
      { running: new Map(), shuttingDown: false },
      { ...SESSION, locale: 'zh-CN', claimReason: 'orphaned', deliveredUserMessageSeq: 5 },
    );
    await waitForReady();
    expect(await listedReason()).toBe(REASON['en-US']);
    mocks.bus.wake?.();
    await vi.waitFor(() => expect(fake.current.instance?.steerCalls).toHaveLength(1));
    expect(await listedReason()).toBe(REASON['ja-JP']);
    await settle(run);
    mocks.history.started = false;
  });

  it('resumes in the language of a frame saved before its delivered cursor landed', async () => {
    // The worker saved user frame 6 to the transcript, then stopped before the
    // separate delivered-cursor write: the cursor still says 5. The takeover
    // continues the turn answering 6, so it must speak 6's language.
    mocks.entrySeed.push({
      role: 'user',
      content: 'message 6',
      timestamp: 6,
      openmaicDurableUserMessageSeq: 6,
    });
    mocks.history.started = true;
    mocks.store.listUserMessages.mockResolvedValue([message(5, 'en-US'), message(6, 'ja-JP')]);
    const run = runSession(
      { running: new Map(), shuttingDown: false },
      { ...SESSION, locale: 'zh-CN', claimReason: 'orphaned', deliveredUserMessageSeq: 5 },
    );
    await waitForReady();
    expect(await listedReason()).toBe(REASON['ja-JP']);
    await settle(run);
    mocks.history.started = false;
  });

  it('keeps two sessions apart: one run’s language never reaches the next', async () => {
    const first = runSession(
      { running: new Map(), shuttingDown: false },
      { ...SESSION, locale: 'ja-JP' },
    );
    await waitForReady();
    expect(await listedReason()).toBe(REASON['ja-JP']);
    await settle(first);

    fake.current.instance?.reset();
    fake.current.instance = undefined;
    mocks.resetWorker();
    const second = runSession(
      { running: new Map(), shuttingDown: false },
      { ...SESSION, id: 'session-other', locale: 'en-US' },
    );
    await waitForReady();
    expect(await listedReason()).toBe(REASON['en-US']);
    await settle(second);
  });
});

describe('runSession reads the event log incrementally', () => {
  const readProjection = mocks.store.readEventsAfter.getMockImplementation()!;
  const readSession = mocks.store.getSession.getMockImplementation()!;
  /** The durable log of the session under test; `append` is the store's insert. */
  let log: PersistedAgentSessionEvent[] = [];
  let rowsRead = 0;
  const append = (type: string, data: unknown = {}): number => {
    const id = log.length + 1;
    log.push({ id, ts: id, attempt: 1, type, data });
    return id;
  };
  const post = (text: string) => append('user_message', { text, delivery: 'steer', materials: [] });
  const steered = () => fake.current.instance!.steerCalls.map((message) => message.content);
  const drains = () => mocks.store.getSession.mock.calls.length;
  /** Fire the wakeup a durable write sends, and wait for the drain it causes. */
  async function wake(): Promise<void> {
    const before = drains();
    mocks.bus.wake?.();
    await vi.waitFor(() => expect(drains()).toBeGreaterThan(before), { interval: 1 });
  }
  const start = (over: Partial<typeof SESSION> = {}) =>
    runSession({ running: new Map(), shuttingDown: false }, { ...SESSION, ...over });

  beforeEach(() => {
    vi.clearAllMocks();
    fake.current.instance?.reset();
    fake.current.instance = undefined;
    mocks.resetWorker();
    mocks.entrySeed.length = 0;
    mocks.store.getCancelRequestedAt.mockResolvedValue(null);
    mocks.store.finishSession.mockResolvedValue(true);
    mocks.store.listUserMessages.mockResolvedValue([]);
    log = [];
    rowsRead = 0;
    mocks.store.readEventsAfter.mockImplementation(async (_id, after, limit = 500) => {
      const rows = log.filter((event) => event.id > after).slice(0, limit);
      rowsRead += rows.length;
      return rows;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    mocks.store.readEventsAfter.mockReset().mockImplementation(readProjection);
    mocks.store.getSession.mockReset().mockImplementation(readSession);
  });

  it('reads only what was appended since the last read on each wake', async () => {
    post('Build a lesson');
    while (log.length < 1_200) append('trace');
    const run = start();
    await waitForReady();
    rowsRead = 0;
    for (let i = 0; i < 10; i += 1) {
      append('trace');
      await wake();
    }
    const whileRunning = rowsRead;
    fake.current.instance?.releasePrompt();
    await run;
    expect(whileRunning).toBe(10);
  });

  it('delivers a message from the fallback poll when its wakeup is lost', async () => {
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      callback: () => void,
      ms?: number,
      ...args: never[]
    ) => realSetInterval(callback, ms === 5_000 ? 20 : ms, ...args)) as never);
    post('Build a lesson');
    const run = start();
    await waitForReady();
    post('no wakeup for this one');
    await vi.waitFor(() => expect(steered()).toEqual(['no wakeup for this one']));
    fake.current.instance?.releasePrompt();
    await run;
    expect(steered()).toHaveLength(1);
  });

  it('delivers a message whose first drain failed, whether at the read or after it', async () => {
    post('Build a lesson');
    const run = start();
    await waitForReady();

    // The read itself fails: the reader stays where it was.
    post('first');
    const reads = mocks.store.readEventsAfter.mock.calls.length;
    mocks.store.readEventsAfter.mockRejectedValueOnce(new Error('connection lost'));
    mocks.bus.wake?.();
    await vi.waitFor(() =>
      expect(mocks.store.readEventsAfter.mock.calls.length).toBeGreaterThan(reads),
    );
    expect(steered()).toEqual([]);
    await wake();
    await vi.waitFor(() => expect(steered()).toEqual(['first']));

    // The read succeeds and the drain fails after it: the message was already
    // read past, so the next drain must still find it.
    post('second');
    mocks.store.getSession.mockRejectedValueOnce(new Error('connection lost'));
    await wake();
    expect(steered()).toEqual(['first']);
    await wake();
    await vi.waitFor(() => expect(steered()).toEqual(['first', 'second']));

    fake.current.instance?.releasePrompt();
    await run;
    expect(steered()).toEqual(['first', 'second']);
  });

  it('delivers every message once, in order, while others are being written', async () => {
    post('Build a lesson');
    const run = start();
    await waitForReady();
    // pi holds the steered messages, so only the accepted set guards them.
    fake.current.instance!.deferSteerEnd = true;
    const read = mocks.store.readEventsAfter.getMockImplementation()!;
    let posted = 0;
    mocks.store.readEventsAfter.mockImplementation(async (...args) => {
      const rows = await read(...args);
      // A message committed after this read took its snapshot, with its own wakeup.
      if (posted < 20) {
        append('trace');
        post(`message ${(posted += 1)}`);
        mocks.bus.wake?.();
      }
      return rows;
    });
    mocks.bus.wake?.();
    const expected = Array.from({ length: 20 }, (_, i) => `message ${i + 1}`);
    await vi.waitFor(() => expect(steered()).toEqual(expected));
    await wake();
    fake.current.instance!.consumeSteered();
    fake.current.instance!.deferSteerEnd = false;
    fake.current.instance?.releasePrompt();
    await run;
    expect(steered()).toEqual(expected);
    expect(mocks.store.requeueSession).not.toHaveBeenCalled();
  });

  it('starts a takeover from the first event and delivers what its predecessor did not', async () => {
    post('Build a lesson');
    append('session_start');
    append('trace');
    post('sent while the worker was gone');
    mocks.entrySeed.push(
      { role: 'user', content: 'Build a lesson' },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop' },
    );
    const run = start({ attempt: 2, deliveredUserMessageSeq: 1 });
    await waitForReady();
    expect(mocks.store.readEventsAfter.mock.calls[0]?.[1]).toBe(0);
    expect(fake.current.instance!.state.messages.at(-1)).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: 'sent while the worker was gone' }],
    });
    fake.current.instance?.releasePrompt();
    await run;
    expect(steered()).toEqual([]);
  });

  it('delivers nothing it had read once the session is deleted', async () => {
    post('Build a lesson');
    const run = start();
    await waitForReady();
    // Read, then not delivered: the reader still holds this message below.
    post('undelivered');
    mocks.store.getSession.mockRejectedValueOnce(new Error('connection lost'));
    await wake();

    // Deleted: the store answers neither the log nor the session any more.
    log = [];
    mocks.store.getSession.mockResolvedValue(null);
    await wake();
    await run;
    expect(steered()).toEqual([]);
    expect(fake.current.instance!.abortCalls).toBeGreaterThan(0);
    expect(mocks.store.finishSession).not.toHaveBeenCalled();
  });
});
