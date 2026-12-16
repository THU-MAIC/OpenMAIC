import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import type { StatelessChatRequest, StatelessEvent } from '@/lib/types/chat';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
const mocks = vi.hoisted(() => ({ streamLLM: vi.fn(), resolveModel: vi.fn(), searchWeb: vi.fn() }));
vi.mock('@/lib/ai/llm', () => ({ streamLLM: mocks.streamLLM }));
vi.mock('@/lib/server/resolve-model', () => ({ resolveModel: mocks.resolveModel }));
vi.mock('@/lib/web-search', async (original) => ({
  ...(await original<typeof import('@/lib/web-search')>()),
  searchWeb: mocks.searchWeb,
}));
import { runChildFailureEval } from '@/eval/orchestration/child-failure';
import { runPiDirectorLoop } from '@/lib/chat/pi/director-loop';
import {
  getAgentStepKey,
  type AgentLifecycleObserver,
  type AgentStepKey,
  type ToolEventObserver,
} from '@/lib/agent/runtime/tool-observer';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';
import {
  buildChildActionTools,
  createPiWhiteboardRuntimeState,
} from '@/lib/chat/pi/tools/classroom-actions';
const teacher: AgentConfig = {
  id: 'teacher-1',
  name: 'Teacher',
  role: 'teacher',
  persona: 'Teach clearly',
  avatar: '',
  color: '#fff',
  allowedActions: ['wb_open', 'wb_draw_text', 'wb_draw_line'],
  priority: 10,
  createdAt: new Date(),
  updatedAt: new Date(),
  isDefault: true,
};
const model = { provider: 'test.provider', modelId: 'offline' };
function body(): StatelessChatRequest {
  return {
    messages: [
      { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Explain thoroughly' }] },
    ],
    storeState: {
      stage: { id: 'stage-1', name: 'Test', createdAt: 1, updatedAt: 1 },
      outlines: [],
      scenes: [],
      currentSceneId: null,
      mode: 'autonomous',
      whiteboardOpen: false,
    },
    config: { agentIds: [teacher.id], agentConfigs: [teacher] },
    apiKey: '',
  } as StatelessChatRequest;
}
function finish(reason = 'stop') {
  return {
    type: 'finish',
    finishReason: reason,
    totalUsage: {
      inputTokens: 0,
      outputTokens: 0,
      inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  };
}
function result(parts: Record<string, unknown>[]) {
  return {
    fullStream: (async function* () {
      yield* parts;
    })(),
    usage: new Promise(() => {}),
  };
}
function hangingResult(parts: Record<string, unknown>[]) {
  return {
    fullStream: (async function* () {
      yield* parts;
      await new Promise(() => {});
    })(),
    usage: new Promise(() => {}),
  };
}
function call(name: string, id: string, input: unknown) {
  return { type: 'tool-call', toolName: name, toolCallId: id, input };
}
const invoke = (id: string) =>
  call('call_agent', id, { agentId: teacher.id, instruction: 'Continue the explanation' });
const speech = (text = 'Useful answer') => result([{ type: 'text-delta', text }, finish()]);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { resolve, promise };
}
async function run(
  events: StatelessEvent[],
  controller = new AbortController(),
  mode: 'native' | 'legacy' = 'legacy',
  onToolEvent?: ToolEventObserver,
  lifecycle?: Pick<
    Parameters<typeof runPiDirectorLoop>[0],
    | 'onLifecycleEvent'
    | 'createRunId'
    | 'nativeWhiteboardService'
    | 'nativeWhiteboardStageId'
    | 'nativeWhiteboardLearnerKey'
  >,
) {
  const b = body();
  await runPiDirectorLoop({
    body: b,
    agentConfigs: [teacher],
    send: async (e) => {
      events.push(e);
    },
    languageModel: model as never,
    thinkingConfig: { mode: 'disabled', enabled: false },
    abortSignal: controller.signal,
    signal: controller.signal,
    enableWhiteboardTools: true,
    childRuntimeMode: mode,
    onToolEvent,
    ...lifecycle,
    nativeWebSearchConfig: {
      providerId: 'tavily',
      apiKey: 'offline',
      baseUrl: 'https://offline.invalid',
    },
  });
}
async function runRoute(
  events: StatelessEvent[],
  mode: 'native' | 'legacy' = 'legacy',
  agents = [teacher],
) {
  vi.stubEnv('OPENMAIC_ENABLE_PI_NATIVE_CHILD_RUNTIME', String(mode === 'native'));
  mocks.resolveModel.mockResolvedValue({ model, apiKey: 'offline', providerId: 'openai' });
  const { POST } = await import('@/app/api/chat/pi/route');
  const request = body();
  request.config.agentIds = agents.map((agent) => agent.id);
  request.config.agentConfigs = agents;
  request.config.piEnableWhiteboardTools = true;
  const response = await POST(
    new Request('http://localhost/api/chat/pi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    }) as NextRequest,
  );
  expect(response.status).toBe(200);
  for (const frame of (await response.text()).split('\n\n')) {
    if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)));
  }
}
function done(events: StatelessEvent[]) {
  const e = events.find((e) => e.type === 'done');
  if (e?.type !== 'done') throw Error('missing done');
  return e.data;
}

it('streams the public recovery reason when the first director request is refused', async () => {
  const error = new Error('Reconnect in settings', {
    cause: new ProviderActionRequiredError('Reconnect in settings', {
      statusCode: 401,
      reason: 'reauth-required',
      messageKey: 'settings.chatgptPlan.reauthRequired',
    }),
  });
  mocks.streamLLM.mockImplementation(() => result([{ type: 'error', error }]));
  const events: StatelessEvent[] = [];
  await runRoute(events);
  expect(events).toContainEqual({
    type: 'error',
    data: {
      errorCode: 'PROVIDER_ACTION_REQUIRED',
      reason: 'reauth-required',
      messageKey: 'settings.chatgptPlan.reauthRequired',
      message: 'Reconnect in settings',
    },
  });
  expect(events.some((event) => event.type === 'done')).toBe(false);
});
describe('Pi Director completion and request cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.streamLLM.mockReset();
    mocks.searchWeb.mockReset();
    vi.stubEnv('OPENMAIC_ENABLE_PI_NATIVE_CHILD_RUNTIME', 'false');
  });
  afterEach(() => vi.unstubAllEnvs());
  it.each(['legacy', 'native'] as const)(
    'lets the route complete eight %s delegations under default settings',
    async (mode) => {
      let directorCalls = 0;
      let childCalls = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        if (source !== 'pi-chat-director') {
          childCalls++;
          return speech();
        }
        directorCalls++;
        return result([
          directorCalls <= 8 ? invoke('d' + directorCalls) : call('cue_user', 'cue', {}),
          finish('tool-calls'),
        ]);
      });
      const events: StatelessEvent[] = [];
      await runRoute(events, mode);
      expect(childCalls).toBe(8);
      expect(done(events).totalAgents).toBe(8);
      expect(done(events).cueUserReceived).toBe(true);
    },
  );
  const invalid = { startX: 410, startY: 80, endX: 410, endY: 80, width: 2, color: '#c00000' };
  const valid = { ...invalid, endY: 180 };
  async function draw(batches: (typeof invalid)[][]) {
    const events: StatelessEvent[] = [];
    const append = vi.fn(async ({ payload }) => ({
      committedSeq: 0,
      replayed: false,
      state: {
        sessionId: 'board',
        lastSeq: 0,
        whiteboard: {
          id: 'board',
          viewportSize: 1000,
          viewportRatio: 0.5625,
          elements: [payload.operation.element],
        },
      },
    }));
    let children = 0,
      directors = 0;
    mocks.streamLLM.mockImplementation((_p, source) => {
      if (source === 'pi-chat-director') {
        directors++;
        return result(
          directors === 1
            ? [invoke('first'), invoke('second'), finish('tool-calls')]
            : [call('cue_user', 'cue', {}), finish('tool-calls')],
        );
      }
      const lines = batches[children++];
      return lines
        ? result([
            ...lines.map((args, i) => call('wb_draw_line', 'line-' + children + '-' + i, args)),
            finish('tool-calls'),
          ])
        : speech();
    });
    await run(events, new AbortController(), 'native', undefined, {
      nativeWhiteboardService: {
        read: async () => ({ sessionId: null, whiteboard: null, lastSeq: null }),
        append,
        reconcileOperation: vi.fn(),
      },
      nativeWhiteboardStageId: 'stage-1',
      nativeWhiteboardLearnerKey: 'learner',
    });
    return { events, children, directors, append };
  }

  it('ends repeated invalid line batches before dispatch and skips a queued delegation', async () => {
    const { events, children, directors, append } = await draw(Array(10).fill([valid, invalid]));
    expect(children).toBe(4);
    expect(directors).toBe(1);
    expect(append).toHaveBeenCalledTimes(3);
    expect(events.filter((e) => e.type === 'cue_user')).toHaveLength(1);
    expect(done(events)).toMatchObject({
      totalAgents: 1,
      endReason: 'native_tool_retry_limit',
      cueUserReceived: true,
      sessionClosed: false,
    });
  });

  it('counts replies rather than call IDs and allows a correction on the fourth reply', async () => {
    const batch = [invalid, invalid, invalid, invalid];
    const { events, append } = await draw([batch, batch, batch, [valid]]);
    expect(append).toHaveBeenCalledTimes(1);
    expect(done(events).endReason).not.toBe('native_tool_retry_limit');
  });

  it('stops the same invalid line under fresh call IDs regardless of argument key order', async () => {
    const reordered = {
      color: invalid.color,
      width: 2,
      endY: 80,
      endX: 410,
      startY: 80,
      startX: 410,
    };
    const { events, children, append } = await draw([
      [invalid],
      [reordered],
      [invalid],
      [reordered],
    ]);
    expect(children).toBe(4);
    expect(append).not.toHaveBeenCalled();
    expect(done(events).endReason).toBe('native_tool_retry_limit');
  });

  it('allows changing companion lines and repeated valid lines', async () => {
    const { events, append } = await draw([
      ...[1, 2, 3, 4].map((width) => [{ ...valid, width }, invalid]),
      ...Array(5).fill([valid]),
    ]);
    expect(append).toHaveBeenCalledTimes(9);
    expect(done(events).endReason).not.toBe('native_tool_retry_limit');
  });

  it('hands back after eight successful Native delegations even when the Director keeps calling', async () => {
    let children = 0;
    let directors = 0;
    mocks.streamLLM.mockImplementation((_p, source) => {
      if (source !== 'pi-chat-director') {
        children++;
        return speech();
      }
      directors++;
      return result([invoke('repeat-' + directors), finish('tool-calls')]);
    });
    const events: StatelessEvent[] = [];
    await run(events, new AbortController(), 'native');
    expect(children).toBe(8);
    expect(directors).toBe(8);
    expect(done(events)).toMatchObject({
      totalAgents: 8,
      cueUserReceived: true,
      endReason: 'delegation_limit',
    });
  });

  it('refuses additional Native delegations in the same tool batch after the budget', async () => {
    let children = 0;
    mocks.streamLLM.mockImplementation((_p, source) => {
      if (source !== 'pi-chat-director') {
        children++;
        return speech();
      }
      return result([
        ...Array.from({ length: 12 }, (_, i) => invoke('batch-' + i)),
        finish('tool-calls'),
      ]);
    });
    const events: StatelessEvent[] = [];
    await run(events, new AbortController(), 'native');
    expect(children).toBe(8);
    expect(done(events).endReason).toBe('delegation_limit');
    expect(events.filter((e) => e.type === 'cue_user')).toHaveLength(1);
  });

  it.each(['cue_user', 'close_session'])(
    'stops after three rejected %s calls without an agent result',
    async (toolName) => {
      let calls = 0;
      mocks.streamLLM.mockImplementation(() =>
        ++calls <= 8
          ? result([call(toolName, 'terminal-' + calls, {}), finish('tool-calls')])
          : speech('Safety stop'),
      );
      const events: StatelessEvent[] = [];
      await runRoute(events);
      expect(calls).toBe(3);
      expect(done(events).directorToolTrace).toHaveLength(3);
      expect(done(events).agentHadContent).toBe(false);
      expect(done(events).cueUserReceived).toBe(false);
      expect(done(events).sessionClosed).toBe(false);
    },
  );

  it('counts alternating terminal rejections across scene reads and fresh call IDs', async () => {
    const names = ['cue_user', 'read_scene', 'close_session', 'read_scene', 'cue_user'];
    let calls = 0;
    mocks.streamLLM.mockImplementation(() => {
      const name = names[calls++];
      return name
        ? result([
            call(name, 'call-' + calls, name === 'read_scene' ? { sceneId: 'missing' } : {}),
            finish('tool-calls'),
          ])
        : speech('Safety stop');
    });
    const events: StatelessEvent[] = [];
    await runRoute(events);
    expect(calls).toBe(5);
    expect(done(events).directorToolTrace).toHaveLength(5);
    expect(done(events).agentHadContent).toBe(false);
  });

  it('keeps termination set across mixed tool batches after the rejection limit', async () => {
    let calls = 0;
    mocks.streamLLM.mockImplementation(() => {
      calls++;
      if (calls > 5) return speech('Safety stop');
      return result([
        call('read_scene', 'read-' + calls, { sceneId: 'missing' }),
        call('cue_user', 'cue-' + calls, {}),
        call('read_scene', 'tail-read-' + calls, { sceneId: 'missing' }),
        finish('tool-calls'),
      ]);
    });
    const events: StatelessEvent[] = [];
    await runRoute(events);
    // The third batch's first read predates the sticky flag. Pi requires every
    // result to terminate, so the next batch settles without a fifth request.
    expect(calls).toBe(4);
    expect(done(events).directorToolTrace).toHaveLength(12);
    expect(done(events).agentHadContent).toBe(false);
  });

  it.each(['cue_user', 'close_session'])(
    'recovers from a rejected %s with a teacher response',
    async (toolName) => {
      let calls = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        if (source !== 'pi-chat-director') return speech();
        calls++;
        if (calls > 3) return speech('Safety stop');
        return result([
          calls === 2 ? invoke('teacher') : call(toolName, 'terminal-' + calls, {}),
          finish('tool-calls'),
        ]);
      });
      const events: StatelessEvent[] = [];
      await runRoute(events);
      expect(calls).toBe(3);
      expect(done(events).totalAgents).toBe(1);
      expect(done(events).agentHadContent).toBe(true);
      expect(done(events).cueUserReceived).toBe(toolName === 'cue_user');
      expect(done(events).sessionClosed).toBe(toolName === 'close_session');
    },
  );

  it('resets terminal rejection counting after a new empty agent result', async () => {
    let directorCalls = 0;
    let childCalls = 0;
    mocks.streamLLM.mockImplementation((_p, source) => {
      if (source !== 'pi-chat-director') return speech(++childCalls === 1 ? '' : 'Useful answer');
      directorCalls++;
      if (directorCalls > 7) return speech('Safety stop');
      return result([
        directorCalls === 3 || directorCalls === 6
          ? invoke('teacher-' + directorCalls)
          : call('close_session', 'close-' + directorCalls, {}),
        finish('tool-calls'),
      ]);
    });
    const events: StatelessEvent[] = [];
    await runRoute(events);
    expect(directorCalls).toBe(7);
    expect(childCalls).toBe(2);
    expect(done(events).sessionClosed).toBe(true);
  });

  it('allows twenty Director tools through the route under default settings', async () => {
    let n = 0;
    mocks.streamLLM.mockImplementation(() =>
      ++n <= 20
        ? result([call('read_scene', 'read' + n, { sceneId: 'missing' }), finish('tool-calls')])
        : speech('Finished'),
    );
    const events: StatelessEvent[] = [];
    await runRoute(events);
    expect(n).toBe(21);
    expect(done(events).directorToolTrace).toHaveLength(20);
    expect(done(events).totalAgents).toBe(0);
  });
  it('delivers nine valid Legacy actions and subsequent speech through the route under default settings', async () => {
    let n = 0;
    const actions = [
      { type: 'action', name: 'wb_open', params: {} },
      ...Array.from({ length: 8 }, (_, i) => ({
        type: 'action',
        name: 'wb_draw_text',
        params: { content: 'item ' + i, x: 20, y: 40 + i * 40 },
      })),
      { type: 'text', content: 'All steps explained' },
    ];
    mocks.streamLLM.mockImplementation((_p, source) =>
      source === 'pi-chat-director'
        ? result([++n === 1 ? invoke('d1') : call('cue_user', 'cue', {}), finish('tool-calls')])
        : speech(JSON.stringify(actions)),
    );
    const events: StatelessEvent[] = [];
    await runRoute(events);
    expect(events.filter((e) => e.type === 'action')).toHaveLength(9);
    expect(done(events).totalActions).toBe(9);
    expect(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.data.content)
        .join(''),
    ).toContain('All steps explained');
  });
  it.each([
    ['legacy', false],
    ['native', false],
    ['legacy', true],
    ['native', true],
  ] as const)(
    'surfaces a %s teaching provider refusal and stops the turn (partial answer: %s)',
    async (mode, partial) => {
      let turn = 0;
      const error = new Error('Reconnect in settings', {
        cause: new ProviderActionRequiredError('Reconnect in settings', {
          statusCode: 401,
          reason: 'reauth-required',
          messageKey: 'settings.chatgptPlan.reauthRequired',
        }),
      });
      mocks.streamLLM.mockImplementation((_options, source) => {
        if (source !== 'pi-chat-director')
          return result([
            ...(partial ? [{ type: 'text-delta', text: 'One example is' }] : []),
            { type: 'error', error },
          ]);
        return ++turn === 1 ? result([invoke('d1'), finish('tool-calls')]) : speech('done');
      });
      const events: StatelessEvent[] = [];
      await runRoute(events, mode);
      expect(
        events.some((e) => e.type === 'text_delta' && e.data.content === 'One example is'),
      ).toBe(partial);
      expect(events).toContainEqual({
        type: 'error',
        data: expect.objectContaining({
          errorCode: 'PROVIDER_ACTION_REQUIRED',
          messageKey: 'settings.chatgptPlan.reauthRequired',
        }),
      });
      expect(events.some((event) => event.type === 'done')).toBe(false);
      expect(turn).toBe(1);
    },
  );
  it.each(['legacy', 'native'] as const)(
    'surfaces a %s student refusal after the teacher has spoken',
    async (mode) => {
      const student: AgentConfig = {
        ...teacher,
        role: 'student',
        id: 'student-1',
        name: 'Student',
      };
      const failure = new Error('Shorten the request.', {
        cause: new ProviderActionRequiredError('Shorten the request.', {
          statusCode: 413,
          reason: 'request-too-large',
          messageKey: 'settings.chatgptPlan.requestTooLarge',
        }),
      });
      let directors = 0;
      let children = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        if (source !== 'pi-chat-director')
          return ++children === 1
            ? speech('Teacher example')
            : result([{ type: 'error', error: failure }]);
        directors++;
        if (directors === 1) return result([invoke('t'), finish('tool-calls')]);
        if (directors === 2)
          return result([
            call('call_agent', 's', { agentId: student.id, instruction: 'Give it a try.' }),
            finish('tool-calls'),
          ]);
        return speech('Done');
      });
      const events: StatelessEvent[] = [];
      await runRoute(events, mode, [teacher, student]);
      expect(
        events.some((e) => e.type === 'text_delta' && e.data.content === 'Teacher example'),
      ).toBe(true);
      expect(events).toContainEqual({
        type: 'error',
        data: expect.objectContaining({ messageKey: 'settings.chatgptPlan.requestTooLarge' }),
      });
      expect(events.some((e) => e.type === 'done')).toBe(false);
      expect(directors).toBe(2);
    },
  );
  it.each(['legacy', 'native'] as const)(
    'reports %s provider errors without exposing diagnostics and still emits done',
    async (mode) => {
      let turn = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        if (source !== 'pi-chat-director') throw new Error('private gateway credential');
        return ++turn === 1 ? result([invoke('d1'), finish('tool-calls')]) : speech('done');
      });
      const events: StatelessEvent[] = [];
      await run(events, new AbortController(), mode);
      const trace = done(events).directorToolTrace?.find(
        (entry) => entry.toolName === 'call_agent',
      );
      expect(trace?.isError).toBe(true);
      expect(trace?.resultPreview).toContain('provider or child execution error');
      expect(trace?.resultPreview).not.toContain('private gateway');
      expect(done(events).directorState).toBeDefined();
    },
  );
  it.each(['error', 'empty', 'timeout', 'partial'] as const)(
    'injects Native %s in the eval without using the child provider',
    async (scenario) => {
      let turn = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        expect(source).toBe('pi-chat-director');
        return ++turn === 1 ? result([invoke('d1'), finish('tool-calls')]) : speech('done');
      });
      const report = await runChildFailureEval(
        body(),
        { model: model as never, modelInfo: null },
        scenario,
        'native',
        { providerCalls: 30, childCalls: 10, timeoutMs: 2000, toolTimeoutMs: 25 },
      );
      expect(report.capped).toBe(false);
      expect(report.error).toBeUndefined();
      expect(report.done).toBeDefined();
      expect(report.childCalls).toBe(1);
      expect(report.providerCalls).toBe(2);
      expect(report.injectedTransports).toBe(1);
      expect(report.childResults[0]?.isError).toBe(scenario !== 'empty');
      const reasons = {
        error: 'execution error',
        empty: 'stayed silent',
        timeout: 'execution budget',
        partial: 'output token limit reached',
      };
      expect(report.childResults[0]?.text).toContain(reasons[scenario]);
      if (scenario === 'partial') expect(report.childResults[0]?.text).toContain('first part');
    },
  );
  it.each(['error', 'empty', 'timeout', 'partial'] as const)(
    'injects Legacy %s',
    async (scenario) => {
      let turn = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        expect(source).toBe('pi-chat-director');
        return ++turn === 1 ? result([invoke('d1'), finish('tool-calls')]) : speech('done');
      });
      const report = await runChildFailureEval(
        body(),
        { model: model as never, modelInfo: null },
        scenario,
        'legacy',
        { providerCalls: 30, childCalls: 10, timeoutMs: 2000, toolTimeoutMs: 25 },
      );
      expect(report.error).toBeUndefined();
      expect(report.done).toBeDefined();
      expect(report.childResults[0]?.isError).toBe(scenario !== 'empty');
    },
  );
  it.each(['legacy', 'native'] as const)(
    'lets another %s child answer after teacher failure',
    async (mode) => {
      const request = body();
      const assistant = { ...teacher, id: 'assistant-1', name: 'Assistant', role: 'assistant' };
      request.config.agentConfigs = [teacher, assistant];
      request.config.agentIds = [teacher.id, assistant.id];
      let turn = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        if (source !== 'pi-chat-director') return speech('Useful assistant answer');
        turn++;
        if (turn === 1) return result([invoke('d1'), finish('tool-calls')]);
        if (turn === 2)
          return result([
            call('call_agent', 'd2', { agentId: assistant.id, instruction: 'Please answer' }),
            finish('tool-calls'),
          ]);
        return speech('done');
      });
      const report = await runChildFailureEval(
        request,
        { model: model as never, modelInfo: null },
        'teacher-error',
        mode,
      );
      expect(report.error).toBeUndefined();
      expect(report.ending).toBe('auto_cue');
      expect(report.covered).toBe(true);
      expect(report.childCalls).toBe(2);
      expect(report.injectedTransports).toBe(1);
      expect(report.providerCalls).toBe(4);
    },
  );
  it.each(['legacy', 'native'] as const)(
    'reports an explicit %s cue after teacher failure and a student reply',
    async (mode) => {
      const request = body();
      const student = { ...teacher, id: 'student-1', name: 'Student', role: 'student' };
      request.config.agentConfigs = [teacher, student];
      request.config.agentIds = [teacher.id, student.id];
      let turn = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        if (source !== 'pi-chat-director') return speech('A student reaction');
        turn++;
        if (turn === 1) return result([invoke('d1'), finish('tool-calls')]);
        if (turn === 2)
          return result([
            call('call_agent', 'd2', { agentId: student.id, instruction: 'React briefly' }),
            finish('tool-calls'),
          ]);
        if (turn === 3) return result([call('cue_user', 'cue', {}), finish('tool-calls')]);
        return speech('done');
      });
      const report = await runChildFailureEval(
        request,
        { model: model as never, modelInfo: null },
        'teacher-error-student',
        mode,
      );
      expect(report.error).toBeUndefined();
      expect(report.ending).toBe('explicit_cue');
      expect(report.covered).toBe(true);
      expect(report.teachingAgentFailedOrEmpty).toBe(true);
      expect(report.perAgent).toEqual({ [teacher.id]: 1, [student.id]: 1 });
    },
  );
  it('reports an eval cap as no_done, retaining repeated child-call counts', async () => {
    let turn = 0;
    mocks.streamLLM.mockImplementation(() => result([invoke('d' + ++turn), finish('tool-calls')]));
    const report = await runChildFailureEval(
      body(),
      { model: model as never, modelInfo: null },
      'empty',
      'legacy',
      {
        providerCalls: 10,
        childCalls: 2,
        timeoutMs: 2000,
        toolTimeoutMs: 1000,
      },
    );
    expect(report.capped).toBe(true);
    expect(report.ending).toBe('no_done');
    expect(report.childCalls).toBe(2);
    expect(report.repeatedCalls).toBe(1);
    expect(report.done).toBeUndefined();
  });
  it('allows a third delegation after two empty Legacy results', async () => {
    let n = 0;
    let child = 0;
    mocks.streamLLM.mockImplementation((_p, source) => {
      if (source !== 'pi-chat-director') {
        child++;
        return result([finish()]);
      }
      return ++n <= 3 ? result([invoke('d' + n), finish('tool-calls')]) : speech('done');
    });
    const events: StatelessEvent[] = [];
    await run(events);
    expect(child).toBe(3);
    expect(done(events).totalAgents).toBe(3);
  });
  it('allows a third Native delegation after two partial token-limited responses', async () => {
    let n = 0;
    let child = 0;
    mocks.streamLLM.mockImplementation((_p, source) => {
      if (source !== 'pi-chat-director') {
        child++;
        return result([
          { type: 'text-delta', text: 'Partial visible explanation' },
          finish('length'),
        ]);
      }
      return ++n <= 3 ? result([invoke('d' + n), finish('tool-calls')]) : speech('done');
    });
    const events: StatelessEvent[] = [];
    await run(events, new AbortController(), 'native');
    expect(child).toBe(3);
    expect(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.data.content)
        .join(''),
    ).toContain('Partial visible explanation');
    expect(done(events).totalAgents).toBe(3);
  });
  it.each(['director', 'legacy', 'native'] as const)(
    'cancels while %s provider is pending without a done event',
    async (phase) => {
      const controller = new AbortController();
      const started = deferred();
      let pendingSignal: AbortSignal | undefined;
      mocks.streamLLM.mockImplementation((p, source) => {
        if (phase !== 'director' && source === 'pi-chat-director')
          return result([invoke('d1'), finish('tool-calls')]);
        pendingSignal = p.abortSignal;
        started.resolve();
        return new Promise(() => {});
      });
      const events: StatelessEvent[] = [];
      const running = run(events, controller, phase === 'native' ? 'native' : 'legacy');
      await started.promise;
      controller.abort();
      await running;
      expect(pendingSignal?.aborted).toBe(true);
      expect(events.some((e) => e.type === 'done' || e.type === 'cue_user')).toBe(false);
    },
  );
  it('links the Native child run to the Director attempt with lifecycle observation alone', async () => {
    mocks.streamLLM
      .mockReturnValueOnce(result([invoke('delegate'), finish('tool-calls')]))
      .mockReturnValueOnce(speech())
      .mockReturnValueOnce(speech('Director complete'));
    const onLifecycleEvent = vi.fn<AgentLifecycleObserver>();
    const createRunId = vi
      .fn()
      .mockReturnValueOnce('director-run')
      .mockReturnValueOnce('child-run');

    await run([], new AbortController(), 'native', undefined, { onLifecycleEvent, createRunId });

    const parentAttempt = {
      runId: 'director-run',
      stepSeq: 1,
      toolCallId: 'delegate',
      attemptSeq: 1,
      toolName: 'call_agent',
    };
    expect(createRunId).toHaveBeenCalledTimes(2);
    expect(onLifecycleEvent.mock.calls.map(([event]) => event)).toMatchObject([
      { type: 'run_start', actor: 'director', runId: 'director-run' },
      { type: 'step_end', stepKey: { runId: 'director-run', stepSeq: 1 }, toolCallCount: 1 },
      {
        type: 'run_start',
        actor: 'child',
        agentId: teacher.id,
        messageId: expect.any(String),
        runId: 'child-run',
        parentAttempt,
      },
      { type: 'step_end', stepKey: { runId: 'child-run', stepSeq: 1 }, localOnly: false },
      { type: 'run_end', actor: 'child', runId: 'child-run', parentAttempt, outcome: 'completed' },
      { type: 'step_end', stepKey: { runId: 'director-run', stepSeq: 2 }, localOnly: false },
      { type: 'run_end', actor: 'director', runId: 'director-run', outcome: 'completed' },
    ]);
  });

  it('cancels a Native child during pending web_search with no continuation', async () => {
    const controller = new AbortController();
    const started = deferred();
    let searchSignal: AbortSignal | undefined;
    const steps = new Map<string, AgentStepKey | undefined>();
    mocks.streamLLM.mockImplementation((_p, source) => {
      steps.set(source, getAgentStepKey());
      return result([
        source === 'pi-chat-director' ? invoke('d1') : call('web_search', 's1', { query: 'test' }),
        finish('tool-calls'),
      ]);
    });
    mocks.searchWeb.mockImplementation((p) => {
      searchSignal = p.signal;
      started.resolve();
      return new Promise(() => {});
    });
    const events: StatelessEvent[] = [];
    const observe = vi.fn<ToolEventObserver>();
    const running = run(events, controller, 'native', observe);
    await started.promise;
    controller.abort();
    await running;
    expect(searchSignal?.aborted).toBe(true);
    expect(mocks.streamLLM).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.type === 'done')).toBe(false);
    const directorStep = steps.get('pi-chat-director');
    const childStep = steps.get('pi-chat-native-child');
    expect(directorStep).toMatchObject({ runId: expect.any(String), stepSeq: 1 });
    expect(childStep).toMatchObject({ runId: expect.any(String), stepSeq: 1 });
    expect(directorStep?.runId).not.toBe(childStep?.runId);
    expect(observe.mock.calls.map(([event]) => event)).toMatchObject([
      { type: 'tool_start', actor: 'director', toolName: 'call_agent', stepKey: directorStep },
      {
        type: 'tool_start',
        actor: 'child',
        agentId: teacher.id,
        messageId: expect.any(String),
        toolCallId: 's1',
        toolName: 'web_search',
        stepKey: childStep,
      },
    ]);
  });
  it('finalizes a timed-out Legacy child without counting a completed agent turn', async () => {
    vi.stubEnv('OPENMAIC_AGENT_TOOL_TIMEOUT_MS', '25');
    let n = 0;
    mocks.streamLLM.mockImplementation((_p, source) => {
      if (source !== 'pi-chat-director') return new Promise(() => {});
      return ++n === 1
        ? result([invoke('d1'), finish('tool-calls')])
        : speech('Tool failed, ending naturally');
    });
    const events: StatelessEvent[] = [];
    await run(events);
    expect(n).toBe(2);
    expect(events.filter((event) => event.type === 'agent_end')).toHaveLength(1);
    expect(done(events).totalAgents).toBe(0);
    expect(done(events).directorState?.agentResponses).toEqual([
      expect.objectContaining({ agentId: teacher.id, contentPreview: '', actionCount: 0 }),
    ]);
    expect(done(events).directorToolTrace?.[0]).toMatchObject({
      isError: true,
      resultPreview: expect.stringContaining('execution budget'),
    });
  });
  it('retains a timed-out Native child partial response without counting it complete', async () => {
    vi.stubEnv('OPENMAIC_AGENT_TOOL_TIMEOUT_MS', '50');
    let directorCalls = 0;
    let childCalls = 0;
    mocks.streamLLM.mockImplementation((_p, source) => {
      if (source === 'pi-chat-director') {
        directorCalls++;
        return result([
          directorCalls <= 2 ? invoke('d' + directorCalls) : call('cue_user', 'cue', {}),
          finish('tool-calls'),
        ]);
      }
      childCalls++;
      return childCalls === 1
        ? hangingResult([{ type: 'text-delta', text: 'Partial answer from timed out child' }])
        : speech('Recovered answer');
    });
    const events: StatelessEvent[] = [];
    await run(events, new AbortController(), 'native');

    expect(childCalls).toBe(2);
    expect(events.filter((event) => event.type === 'agent_start')).toHaveLength(2);
    expect(events.filter((event) => event.type === 'agent_end')).toHaveLength(2);
    expect(
      events
        .filter((event) => event.type === 'text_delta')
        .map((event) => event.data.content)
        .join(''),
    ).toContain('Partial answer from timed out child');
    expect(done(events).totalAgents).toBe(1);
    expect(done(events).directorState?.agentResponses).toEqual([
      expect.objectContaining({
        agentId: teacher.id,
        contentPreview: 'Partial answer from timed out child',
      }),
      expect.objectContaining({ agentId: teacher.id, contentPreview: 'Recovered answer' }),
    ]);
    expect(done(events).directorToolTrace?.[0]).toMatchObject({ isError: true });
  });
  it('does not call a provider when cancelled during route model resolution', async () => {
    const controller = new AbortController();
    mocks.resolveModel.mockImplementation(async () => {
      controller.abort();
      return { model, apiKey: 'offline', providerId: 'openai' };
    });
    mocks.streamLLM.mockImplementation(() => speech('Provider still called after early abort'));
    const { POST } = await import('@/app/api/chat/pi/route');
    const response = await POST(
      new Request('http://localhost/api/chat/pi', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body()),
        signal: controller.signal,
      }) as NextRequest,
    );
    await response.text();
    expect(controller.signal.aborted).toBe(true);
    expect(mocks.streamLLM).not.toHaveBeenCalled();
  });
  it.each(['request cancellation', 'tool timeout'])(
    'stops a parsed Legacy action batch on %s while delivery is pending',
    async (reason) => {
      if (reason === 'tool timeout') vi.stubEnv('OPENMAIC_AGENT_TOOL_TIMEOUT_MS', '50');
      let directorCalls = 0;
      const controller = new AbortController();
      const started = deferred();
      const release = deferred();
      const events: StatelessEvent[] = [];
      const payload = JSON.stringify([
        { type: 'action', name: 'wb_open', params: {} },
        { type: 'action', name: 'wb_draw_text', params: { content: 'late', x: 20, y: 40 } },
        { type: 'text', content: 'late speech' },
      ]);
      mocks.streamLLM.mockImplementation((_p, source) =>
        source === 'pi-chat-director'
          ? ++directorCalls === 1
            ? result([invoke('d1'), finish('tool-calls')])
            : speech('Tool failed, ending naturally')
          : speech(payload),
      );
      const b = body();
      let settled = false;
      const running = runPiDirectorLoop({
        body: b,
        agentConfigs: [teacher],
        send: async (e) => {
          events.push(e);
          if (e.type === 'action' && e.data.actionName === 'wb_open') {
            started.resolve();
            await release.promise;
          }
        },
        languageModel: model as never,
        thinkingConfig: { mode: 'disabled', enabled: false },
        abortSignal: controller.signal,
        signal: controller.signal,
        enableWhiteboardTools: true,
        childRuntimeMode: 'legacy',
      }).finally(() => {
        settled = true;
      });
      await started.promise;
      if (reason === 'request cancellation') controller.abort();
      try {
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 250 });
      } finally {
        release.resolve();
        await running;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events.filter((e) => e.type === 'action').map((e) => e.data.actionName)).toEqual([
        'wb_open',
      ]);
      if (reason === 'request cancellation') {
        expect(events.some((e) => e.type === 'agent_end' || e.type === 'text_delta')).toBe(false);
        expect(events.some((e) => e.type === 'done')).toBe(false);
      } else {
        expect(events.filter((e) => e.type === 'agent_end')).toHaveLength(1);
        expect(events.some((e) => e.type === 'text_delta')).toBe(false);
        expect(done(events).totalAgents).toBe(0);
        expect(done(events).totalActions).toBe(1);
        expect(done(events).directorState?.agentResponses).toEqual([
          expect.objectContaining({ agentId: teacher.id, contentPreview: '', actionCount: 1 }),
        ]);
        expect(done(events).directorState?.whiteboardLedger).toEqual([
          expect.objectContaining({ actionName: 'wb_open' }),
        ]);
        expect(done(events).directorToolTrace?.[0]).toMatchObject({ isError: true });
        expect(directorCalls).toBe(2);
      }
    },
  );
  it.each(['before next child', 'after next child starts'])(
    'retains a timed-out dispatched draw for the next child when delivery resumes %s',
    async (releaseWhen) => {
      vi.stubEnv('OPENMAIC_AGENT_TOOL_TIMEOUT_MS', '50');
      const release = deferred();
      const events: StatelessEvent[] = [];
      let directorCalls = 0;
      let childCalls = 0;
      let secondChildPrompt = '';
      mocks.streamLLM.mockImplementation((params, source) => {
        if (source === 'pi-chat-director') {
          directorCalls++;
          if (directorCalls === 2 && releaseWhen === 'before next child') release.resolve();
          return result([
            directorCalls <= 2 ? invoke('d' + directorCalls) : call('cue_user', 'cue', {}),
            finish('tool-calls'),
          ]);
        }
        childCalls++;
        if (childCalls === 2) {
          secondChildPrompt = JSON.stringify(params);
          if (releaseWhen === 'after next child starts') release.resolve();
        }
        return speech(
          JSON.stringify(
            childCalls === 1
              ? [
                  {
                    type: 'action',
                    name: 'wb_draw_text',
                    params: { elementId: 'el-1', content: 'drawn before timeout', x: 20, y: 40 },
                  },
                  { type: 'action', name: 'wb_clear', params: {} },
                  { type: 'text', content: 'must not be delivered' },
                ]
              : [
                  { type: 'action', name: 'wb_delete', params: { elementId: 'el-1' } },
                  { type: 'text', content: 'Removed it' },
                ],
          ),
        );
      });
      const controller = new AbortController();
      try {
        await runPiDirectorLoop({
          body: body(),
          agentConfigs: [{ ...teacher, allowedActions: ['wb_draw_text', 'wb_clear', 'wb_delete'] }],
          send: async (event) => {
            events.push(event);
            if (event.type === 'action' && event.data.actionName === 'wb_draw_text')
              await release.promise;
          },
          languageModel: model as never,
          thinkingConfig: { mode: 'disabled', enabled: false },
          abortSignal: controller.signal,
          signal: controller.signal,
          enableWhiteboardTools: true,
          childRuntimeMode: 'legacy',
        });
      } finally {
        release.resolve();
      }
      expect(events.filter((e) => e.type === 'action').map((e) => e.data.actionName)).toEqual([
        'wb_draw_text',
        'wb_delete',
      ]);
      expect(secondChildPrompt).toContain('el-1');
      expect(done(events).totalActions).toBe(2);
      expect(done(events).totalAgents).toBe(1);
      expect(
        done(events).directorState?.whiteboardLedger?.map((action) => action.actionName),
      ).toEqual(['wb_draw_text', 'wb_delete']);
      expect(done(events).directorToolTrace?.[0]).toMatchObject({ isError: true });
      expect(events.filter((e) => e.type === 'agent_end')).toHaveLength(2);
      expect(
        events.some(
          (e) => e.type === 'text_delta' && e.data.content.includes('must not be delivered'),
        ),
      ).toBe(false);
    },
  );
  it.each(['pre-aborted', 'synchronous failure', 'asynchronous failure'])(
    'does not bookkeep an action on %s before accepted delivery',
    async (failure) => {
      const controller = new AbortController();
      if (failure === 'pre-aborted') controller.abort();
      const send = vi.fn(() => {
        if (failure === 'synchronous failure') throw new Error('send failed');
        return Promise.reject(new Error('send failed'));
      });
      const request = body();
      const state = createPiWhiteboardRuntimeState(request);
      const onActionDone = vi.fn();
      const tool = buildChildActionTools({
        body: request,
        agent: teacher,
        messageId: 'message-1',
        send,
        onActionDone,
        abortSignal: controller.signal,
        enableWhiteboardTools: true,
        whiteboardState: state,
      }).find((tool) => tool.name === 'wb_draw_text')!;
      await expect(
        tool.execute('action-1', { elementId: 'el-1', content: 'text', x: 20, y: 40 }),
      ).rejects.toBeDefined();
      expect(send).toHaveBeenCalledTimes(failure === 'pre-aborted' ? 0 : 1);
      expect(onActionDone).not.toHaveBeenCalled();
      expect(state.visibleElementCount).toBe(0);
      expect(state.knownElementIds.size).toBe(0);
    },
  );
  it.each(['legacy', 'native'] as const)(
    'cancels %s while agent_start delivery is pending',
    async (mode) => {
      const controller = new AbortController();
      const started = deferred();
      const release = deferred();
      const events: StatelessEvent[] = [];
      mocks.streamLLM.mockImplementation((_p, source) =>
        source === 'pi-chat-director' ? result([invoke('d1'), finish('tool-calls')]) : speech(),
      );
      const b = body();
      let settled = false;
      const running = runPiDirectorLoop({
        body: b,
        agentConfigs: [teacher],
        send: async (e) => {
          events.push(e);
          if (e.type === 'agent_start') {
            started.resolve();
            await release.promise;
          }
        },
        languageModel: model as never,
        thinkingConfig: { mode: 'disabled', enabled: false },
        abortSignal: controller.signal,
        signal: controller.signal,
        enableWhiteboardTools: true,
        childRuntimeMode: mode,
      }).finally(() => {
        settled = true;
      });
      await started.promise;
      controller.abort();
      try {
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 250 });
      } finally {
        release.resolve();
        await running;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mocks.streamLLM).toHaveBeenCalledTimes(1);
    },
  );
  it('cancels fallback cue delivery without emitting done', async () => {
    let calls = 0;
    const controller = new AbortController();
    const events: StatelessEvent[] = [];
    const started = deferred();
    const release = deferred();
    mocks.streamLLM.mockImplementation((_p, source) =>
      source === 'pi-chat-director'
        ? ++calls === 1
          ? result([invoke('d1'), finish('tool-calls')])
          : speech()
        : speech(),
    );
    const b = body();
    let settled = false;
    const running = runPiDirectorLoop({
      body: b,
      agentConfigs: [teacher],
      send: async (e) => {
        events.push(e);
        if (e.type === 'cue_user') {
          started.resolve();
          await release.promise;
        }
      },
      languageModel: model as never,
      thinkingConfig: { mode: 'disabled', enabled: false },
      abortSignal: controller.signal,
      signal: controller.signal,
      enableWhiteboardTools: true,
      childRuntimeMode: 'legacy',
    }).finally(() => {
      settled = true;
    });
    await started.promise;
    controller.abort();
    try {
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 250 });
    } finally {
      release.resolve();
      await running;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });
});

describe('Pi Director after a failed teaching call', () => {
  beforeEach(() => vi.clearAllMocks());
  const student: AgentConfig = { ...teacher, id: 'student-1', name: 'Student', role: 'student' };
  const askStudent = (id: string) =>
    call('call_agent', id, { agentId: student.id, instruction: 'React briefly' });
  async function runWith(agents: AgentConfig[], mode: 'native' | 'legacy') {
    const events: StatelessEvent[] = [];
    const b = body();
    b.config.agentConfigs = agents;
    b.config.agentIds = agents.map((agent) => agent.id);
    await runPiDirectorLoop({
      body: b,
      agentConfigs: agents,
      send: async (e) => {
        events.push(e);
      },
      languageModel: model as never,
      thinkingConfig: { mode: 'disabled', enabled: false },
      abortSignal: new AbortController().signal,
      signal: new AbortController().signal,
      enableWhiteboardTools: false,
      childRuntimeMode: mode,
    });
    return events;
  }
  const cueTrace = (events: StatelessEvent[]) =>
    done(events).directorToolTrace?.find((entry) => entry.toolName === 'cue_user');

  it.each(['legacy', 'native'] as const)(
    'lets the %s Director cue the user after the teacher fails and a student speaks',
    async (mode) => {
      let turn = 0;
      mocks.streamLLM.mockImplementation((p, source) => {
        if (source !== 'pi-chat-director') {
          if (JSON.stringify(p).includes('Student')) return speech('A student reaction');
          throw new Error('provider down');
        }
        turn++;
        if (turn === 1) return result([invoke('d1'), finish('tool-calls')]);
        if (turn === 2) return result([askStudent('d2'), finish('tool-calls')]);
        if (turn === 3) return result([call('cue_user', 'cue', {}), finish('tool-calls')]);
        return speech('done');
      });
      const events = await runWith([teacher, student], mode);
      expect(cueTrace(events)?.details).toMatchObject({ emitted: true });
      expect(done(events)).toMatchObject({
        cueUserReceived: true,
        agentHadContent: true,
        teachingAgentFailedOrEmpty: true,
      });
    },
  );

  it.each(['legacy', 'native'] as const)(
    'still rejects a %s cue when only a student was called',
    async (mode) => {
      let turn = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        if (source !== 'pi-chat-director') throw new Error('provider down');
        turn++;
        if (turn === 1) return result([askStudent('d1'), finish('tool-calls')]);
        if (turn === 2) return result([call('cue_user', 'cue', {}), finish('tool-calls')]);
        return speech('done');
      });
      const events = await runWith([teacher, student], mode);
      expect(cueTrace(events)?.details).toMatchObject({
        emitted: false,
        reason: 'no_substantive_teaching_turn',
      });
      expect(done(events)).toMatchObject({
        agentHadContent: false,
        teachingAgentFailedOrEmpty: false,
      });
    },
  );

  it.each([
    ['legacy', 'empty'],
    ['native', 'empty'],
    ['legacy', 'token limit'],
    ['native', 'token limit'],
  ] as const)('flags a %s teacher %s result', async (mode, failure) => {
    let turn = 0;
    mocks.streamLLM.mockImplementation((_p, source) => {
      if (source !== 'pi-chat-director') {
        return failure === 'empty'
          ? result([finish()])
          : result([{ type: 'text-delta', text: 'Partial answer' }, finish('length')]);
      }
      return ++turn === 1 ? result([invoke('d1'), finish('tool-calls')]) : speech('done');
    });
    const events = await runWith([teacher], mode);
    expect(done(events)).toMatchObject({
      totalAgents: 1,
      agentHadContent: failure !== 'empty',
      teachingAgentFailedOrEmpty: true,
    });
  });

  it.each(['legacy', 'native'] as const)(
    'does not flag a normal %s teacher answer',
    async (mode) => {
      let turn = 0;
      mocks.streamLLM.mockImplementation((_p, source) => {
        if (source !== 'pi-chat-director') return speech('A full answer');
        return ++turn === 1 ? result([invoke('d1'), finish('tool-calls')]) : speech('done');
      });
      const events = await runWith([teacher], mode);
      expect(done(events).teachingAgentFailedOrEmpty).toBe(false);
    },
  );
});
