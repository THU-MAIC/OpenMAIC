/** Real Runtime, session log, tools and PG. Script only the provider responses. */
import { randomUUID } from 'node:crypto';
import { APICallError } from 'ai';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { attachModelFallback } from '@/lib/ai/model-fallbacks';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { runSession } from '@/lib/server/agent-runtime/runner';
import { listUserSkills } from '@/lib/server/agent-runtime/user-skills';
import {
  configureCourseTaskHost,
  submitAgentLoopJob,
  readAgentLoopJob,
} from '@/lib/server/agent-loop-job';
import { resetCourseTaskHostForTests } from '@/lib/server/sessions/course-task-policy';
import { bootKernel, type Kernel } from './_kernel';

const media = vi.hoisted(() => ({
  image: vi.fn(async () => ({
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    width: 1,
    height: 1,
  })),
  speech: vi.fn(async () => ({
    audio: new Uint8Array([73, 68, 51, 4, 0, 0, 0, 0, 0, 0]),
    format: 'mp3',
  })),
}));
vi.mock('@/lib/server/model-config/media', async (original) => ({
  ...(await original<typeof import('@/lib/server/model-config/media')>()),
  serverMediaConnection: async (slot: string) =>
    slot === 'video'
      ? null
      : {
          providerId: 'openai-' + slot,
          apiKey: 'test',
          modelId: slot === 'image' ? 'gpt-image-1' : 'tts-1',
          origin: 'configuration',
        },
}));
vi.mock('@/lib/server/media/image-registry', async (original) => ({
  ...(await original<typeof import('@/lib/server/media/image-registry')>()),
  generateImage: media.image,
}));
vi.mock('@/lib/audio/tts-providers', async (original) => ({
  ...(await original<typeof import('@/lib/audio/tts-providers')>()),
  generateTTS: media.speech,
}));
vi.mock('@/lib/server/agent-runtime/user-skills', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/agent-runtime/user-skills')>()),
  listUserSkills: vi.fn(async () => []),
}));
vi.mock('@/lib/server/agent-runtime/agent-driver-model', () => ({
  resolveAgentDriverModel: async () => ({
    connection: { model: driver, modelString: 'test:driver', resolution: { registryId: 'openai' } },
    piModel: {
      api: 'openai-completions',
      provider: 'test',
      id: 'driver',
      contextWindow: 128000,
      maxTokens: 8192,
    },
    reservedOutputTokens: 8192,
  }),
}));

const ownerId = 'teacher';
const principal = {
  ownerId,
  kind: 'service',
  roles: new Set<string>(),
  assurance: 'verified',
} as const;
const task = () => ({
  ownerId,
  operationId: randomUUID(),
  mode: 'create' as const,
  text: '/my-private Explain tides',
});
const submit = (input = task()) => submitAgentLoopJob(principal, input);
const requests: { prompt: string; names: string[]; deck: string }[] = [];
type Step = { name: string; input: object; before?: () => Promise<void> };
const steps: Step[] = [];
const model = new MockLanguageModelV3({
  doStream: async ({ prompt, tools }) => {
    requests.push({
      deck: JSON.stringify(tools?.find((t) => t.name === 'edit_deck')),
      prompt: JSON.stringify(prompt),
      names: tools?.map((tool) => tool.name) ?? [],
    });
    const step = steps.shift();
    await step?.before?.();
    return {
      stream: simulateReadableStream({
        chunks: [
          ...(step
            ? [
                {
                  type: 'tool-call' as const,
                  toolCallId: randomUUID(),
                  toolName: step.name,
                  input: JSON.stringify(step.input),
                },
              ]
            : [
                { type: 'text-start' as const, id: '1' },
                { type: 'text-delta' as const, id: '1', delta: 'Done.' },
                { type: 'text-end' as const, id: '1' },
              ]),
          {
            type: 'finish' as const,
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
            finishReason: {
              unified: step ? ('tool-calls' as const) : ('stop' as const),
              raw: 'stop',
            },
          },
        ],
      }),
    };
  },
});
let driver = model;
const insert = (
  stageId: string,
  html = '<button onclick="publishState({})">Try</button><script>publishState({})</script>',
) => ({
  name: 'edit_deck',
  input: {
    stageId,
    op: 'insert',
    type: 'interactive',
    title: 'Tide',
    atOrder: 1,
    content: { html, widgetType: 'simulation', widgetConfig: { type: 'simulation' } },
    actions: [{ type: 'speech', text: 'Try it.' }],
  },
});
async function claim(sessionId: string, includeCourseTasks = true) {
  return (await getAgentSessionStore()).claimNextSession(randomUUID(), process.pid, {
    sessionId,
    includeCourseTasks,
    leaseTtlMs: 10000,
    maxAttempts: 5,
  });
}
async function run(sessionId: string) {
  const meta = await claim(sessionId);
  expect(meta).toBeTruthy();
  await runSession({ running: new Map(), shuttingDown: false }, meta!);
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('unattended workbench session', () => {
  let kernel: Kernel;
  let revoked: boolean;
  let interactive: boolean;
  let allowMedia: boolean;
  const selectPolicy = vi.fn(async () => ({
    policy: 'single-course-v1' as const,
    authorizationRef: 'grant',
  }));
  beforeAll(async () => {
    kernel = await bootKernel('openmaic_course_tasks');
  }, 60000);
  afterAll(() => kernel?.close());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    requests.length = steps.length = 0;
    driver = model;
    revoked = false;
    interactive = true;
    allowMedia = false;
    configureCourseTaskHost({
      selectPolicy,
      authorizeExecution: async (binding) => !revoked && binding.authorizationRef === 'grant',
      authorizeScriptedInteractive: async () => interactive,
      authorizeMedia: async () => allowMedia,
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetCourseTaskHostForTests();
  });
  const pages = async (stageId: string) =>
    (await kernel.pool.query('SELECT data FROM document_scenes WHERE stage_id=$1', [stageId])).rows;
  const events = async (sessionId: string) =>
    (
      await kernel.pool.query(
        'SELECT type FROM agent_session_events WHERE session_id=$1 ORDER BY seq',
        [sessionId],
      )
    ).rows.map((e) => e.type);

  it('rolls back the reservation with a rejected opening and serializes concurrent retries', async () => {
    const input = { ...task(), stageId: randomUUID() };
    await getAgentSessionStore();
    await kernel.pool.query(
      "ALTER TABLE agent_session_events ADD CONSTRAINT reject_opening CHECK (type <> 'user_message') NOT VALID",
    );
    try {
      await expect(submitAgentLoopJob(principal, input)).rejects.toThrow(/reject_opening/);
    } finally {
      await kernel.pool.query('ALTER TABLE agent_session_events DROP CONSTRAINT reject_opening');
    }
    expect(await readAgentLoopJob(input)).toBeNull();
    const [first, second] = await Promise.all([
      submitAgentLoopJob(principal, input),
      submitAgentLoopJob(principal, input),
    ]);
    expect(first).toEqual(second);
    expect(first.stageId).toBe(input.stageId);
    expect((await events(first.sessionId)).filter((type) => type === 'user_message')).toHaveLength(
      1,
    );
  });

  it('refuses new course tasks until a pre-upgrade worker cannot claim from its cached schema check', async () => {
    const input = task();
    // Older than the lease TTL, but inside the window where the legacy runner
    // may still claim using a schema check it cached before its heartbeat stopped.
    await kernel.pool.query(
      `INSERT INTO agent_runner_workers
         (worker_id, max_concurrent, active_count, draining, heartbeat_at)
       VALUES ('legacy-worker', 1, 0, false, $1)`,
      [Date.now() - 15_000],
    );
    try {
      await expect(submitAgentLoopJob(principal, input)).rejects.toMatchObject({
        code: 'TASK_WORKERS_UPGRADING',
      });
      expect(await readAgentLoopJob(input)).toBeNull();
      expect(selectPolicy).not.toHaveBeenCalled();
      await kernel.pool.query(
        `UPDATE agent_runner_workers SET heartbeat_at = $1 WHERE worker_id = 'legacy-worker'`,
        [Date.now() - 60_000],
      );
      const started = await submit(input);
      expect(await readAgentLoopJob(started)).toMatchObject({ state: 'queued' });
    } finally {
      await kernel.pool.query(`DELETE FROM agent_runner_workers WHERE worker_id = 'legacy-worker'`);
    }
  });

  it('fails closed on an unknown persisted policy before skill or model discovery', async () => {
    const store = await getAgentSessionStore();
    const session = await store.createSession({
      ownerId,
      prompt: 'Test',
      executionPolicy: {
        mode: 'create',
        policy: 'unsupported',
        operationId: randomUUID(),
        authorizationRef: 'grant',
      },
    });
    await store.postUserMessage(session.id, { text: session.prompt });
    await run(session.id);
    expect(await store.getSession(session.id)).toMatchObject({
      status: 'failed',
      error: 'UNKNOWN_EXECUTION_POLICY',
    });
    expect(requests).toEqual([]);
    expect(listUserSkills).not.toHaveBeenCalled();
  });

  it('replays the accepted command and the same finished course, using the ordinary authoring loop', async () => {
    const input = task();
    const start = await submit(input);
    const { sessionId, stageId } = start;
    expect(await submit(input)).toEqual(start);
    expect(selectPolicy).toHaveBeenCalledTimes(1);
    expect(await readAgentLoopJob({ ...input, ownerId: 'other' })).toBeNull();
    await expect(submit({ ...input, text: 'Another' })).rejects.toMatchObject({
      code: 'TASK_CONFLICT',
    });
    expect(await claim(sessionId, false)).toBeNull();
    steps.push(
      { name: 'read', input: { path: 'stage-dsl/references/coding-project.md' } },
      insert(stageId),
      {
        name: 'patch_stage',
        input: {
          stageId,
          target: '/scenes/1',
          intent: 'Update',
          ops: [
            {
              op: 'set',
              path: '/content/html',
              value: '<button>Updated</button><script>publishState({})</script>',
            },
          ],
        },
      },
    );
    await run(sessionId);
    const done = await readAgentLoopJob(input);
    expect(done).toMatchObject({
      ...start,
      state: 'completed',
      total: 1,
      summary: { speech: 1, interactive: 1 },
    });
    expect(await submit(input)).toEqual(done);
    const { rows } = await kernel.pool.query(
      `SELECT generation_complete, data->'generationComplete' AS outline_complete
         FROM stage_meta JOIN document_outlines USING (stage_id) WHERE stage_id=$1`,
      [stageId],
    );
    expect(rows[0]).toEqual({ generation_complete: true, outline_complete: true });
    expect((await pages(stageId))[0].data.content.html).toContain('Updated');
    expect(listUserSkills).not.toHaveBeenCalled();
    expect(requests).toHaveLength(4);
    expect(requests[0].deck).toContain('interactive');
    expect(requests[0].deck).not.toContain('pbl');
    for (const { prompt, names } of requests) {
      expect(prompt).toContain(stageId);
      expect(names.sort()).toEqual([
        'edit_deck',
        'grep_stage',
        'list_course_issues',
        'list_scenes',
        'patch_stage',
        'read',
        'read_stage',
        'rename_stage',
      ]);
    }
    expect(await events(sessionId)).toContain('checkpoint');
  });
  it('rejects a supplied existing target, additional messages and rebinding', async () => {
    const { sessionId: id, stageId } = await submit();
    await expect(submitAgentLoopJob(principal, { ...task(), stageId })).rejects.toMatchObject({
      code: 'TASK_CONFLICT',
    });
    const client = kernel.as(ownerId);
    await expect(client.getSessionSnapshot({ id })).rejects.toThrow();
    await expect(
      client.sendSessionMessage({ id, idempotencyKey: randomUUID(), body: { text: 'Again' } }),
    ).rejects.toThrow();
    await expect(
      (await getAgentSessionStore()).postUserMessage(id, { text: 'Again' }),
    ).rejects.toThrow(/opening/);
  });

  it('blocks same-owner reads and writes, foreign media and questions, then accepts a corrected call', async () => {
    const other = await submit();
    const start = await submit();
    steps.push(
      { name: 'rename_stage', input: { stageId: other.stageId, name: 'Hidden name' } },
      insert(other.stageId),
    );
    await run(other.sessionId);
    requests.length = 0;
    steps.push(
      { name: 'ask_user', input: { question: 'Which?' } },
      { name: 'read_stage', input: { stageId: other.stageId, detail: 'source' } },
      insert(other.stageId),
      insert(start.stageId, '<img src="/api/assets/ast_remote"><script>publishState({})</script>'),
      insert(start.stageId),
      {
        name: 'patch_stage',
        input: {
          stageId: start.stageId,
          target: '/scenes/1',
          intent: 'Edit',
          ops: [
            {
              op: 'str_replace',
              path: '/content/html',
              oldText: 'Try',
              newText: '<img src="//example.org/a.png">',
            },
          ],
        },
      },
    );
    await run(start.sessionId);
    expect(requests).toHaveLength(7);
    expect(requests.at(-1)?.prompt).not.toContain('Hidden name');
    expect(await events(start.sessionId)).not.toContain('user_question');
    expect(await pages(other.stageId)).toHaveLength(1);
    const saved = await pages(start.stageId);
    expect(saved).toHaveLength(1);
    expect(saved[0].data.content.html).toContain('Try');
    expect(await readAgentLoopJob(start)).toMatchObject({ state: 'completed', total: 1 });
  });

  it('checks authorization before the first request and again after model output', async () => {
    const start = await submit();
    revoked = true;
    await run(start.sessionId);
    expect(requests).toHaveLength(0);
    expect(await readAgentLoopJob(start)).toMatchObject({
      state: 'failed',
      errorCode: 'TASK_FORBIDDEN',
    });
    revoked = false;
    const next = await submit();
    steps.push({
      ...insert(next.stageId),
      before: async () => {
        revoked = true;
      },
    });
    await run(next.sessionId);
    expect(requests).toHaveLength(1);
    expect(await pages(next.stageId)).toEqual([]);
    expect(await readAgentLoopJob(next)).toMatchObject({ state: 'failed' });
  });

  it.each(['retry', 'fallback'])('rechecks revocation before a provider %s', async (kind) => {
    const start = await submit();
    driver = new MockLanguageModelV3({
      doStream: async () => {
        revoked = true;
        if (kind === 'fallback') throw Object.assign(new Error('Busy'), { statusCode: 503 });
        throw new APICallError({
          message: 'Busy',
          url: 'https://example.org',
          requestBodyValues: {},
          responseHeaders: { 'retry-after-ms': '1' },
          statusCode: 503,
          isRetryable: true,
        });
      },
    });
    if (kind === 'fallback')
      attachModelFallback(driver, async () => ({ model, modelString: 'test:backup' }));
    await run(start.sessionId);
    expect(driver.doStreamCalls).toHaveLength(1);
    expect(requests).toHaveLength(0);
    expect(await readAgentLoopJob(start)).toMatchObject({ state: 'failed' });
  });

  it.each([false, true])(
    'fences the old lease and resumes the original course (revoked=%s)',
    async (deny) => {
      const start = await submit();
      const { sessionId, stageId } = start;
      let replacement: Awaited<ReturnType<typeof claim>> = null;
      steps.push(insert(stageId), {
        ...insert(stageId),
        before: async () => {
          await kernel.pool.query('UPDATE agent_sessions SET lease_heartbeat_at=0 WHERE id=$1', [
            sessionId,
          ]);
          replacement = await claim(sessionId);
        },
      });
      await run(sessionId);
      expect(replacement).toMatchObject({
        stageId,
        attempt: 2,
        claimReason: 'orphaned',
        executionPolicy: { operationId: start.operationId, authorizationRef: 'grant' },
      });
      expect(await pages(stageId)).toHaveLength(1);
      revoked = deny;
      requests.length = 0;
      await runSession({ running: new Map(), shuttingDown: false }, replacement!);
      expect(requests).toHaveLength(deny ? 0 : 1);
      expect(await readAgentLoopJob(start)).toMatchObject({
        sessionId,
        stageId,
        state: deny ? 'failed' : 'completed',
      });
      expect(await pages(stageId)).toHaveLength(1);
      if (!deny) expect(await events(sessionId)).toContain('session_resumed');
    },
  );

  it('keeps simulation settings and local SVG paint servers on insert and patch', async () => {
    const { stageId, sessionId } = await submit();
    const page = insert(
      stageId,
      '<svg><defs><pattern id="gridPattern"/></defs><rect fill="url(#gridPattern)"/></svg><script>publishState({})</script>',
    );
    const config = {
      type: 'simulation',
      concept: 'Area',
      description: 'Adjust the base.',
      variables: [{ name: 'base', label: 'Base', min: 4, max: 12, default: 8, step: 1 }],
    };
    page.input.content.widgetConfig = config;
    const updated = { ...config, presets: [{ name: 'Wide', variables: { base: 11 } }] };
    const patch = (value: object) => ({
      name: 'patch_stage',
      input: {
        stageId,
        target: '/scenes/1',
        intent: 'Update simulation settings',
        ops: [{ op: 'set', path: '/content/widgetConfig', value }],
      },
    });
    steps.push(page, patch(updated), patch({ ...updated, description: '/api/assets/other' }));
    await run(sessionId);
    expect(requests.at(-1)?.prompt).toContain('TASK_FORBIDDEN');
    expect((await pages(stageId))[0]?.data.content).toMatchObject({
      html: expect.stringContaining('fill="url(#gridPattern)"'),
      widgetConfig: updated,
    });
  });

  it('rejects nested resource references in widget settings and external SVG paint servers', async () => {
    const other = await submit();
    const { stageId, sessionId } = await submit();
    for (const resource of [
      { stageId: other.stageId },
      { label: 'ast_unallocated' },
      { src: '../other/file.png' },
      { label: 'https://example.org/external' },
      { icon: '//example.org/external' },
      { label: '<a href="../other">link</a>' },
      { label: '<a title="x > y" href="../other">link</a>' },
      { label: '<img alt="x < y" src="../plot.png">' },
      { label: '<a onclick="run()">link</a>' },
    ]) {
      const page = insert(stageId);
      Object.assign(page.input.content.widgetConfig, { variables: [resource] });
      steps.push(page);
    }
    steps.push(insert(stageId, '<svg><rect fill="url(other.svg#grid)"/></svg>'));
    await run(sessionId);
    // The initial turn plus three validation feedback rounds after it saves nothing.
    expect(requests).toHaveLength(14);
    expect(await pages(stageId)).toEqual([]);
  });

  it('uses the ordinary slide and quiz writers and refuses hidden references', async () => {
    const start = await submit();
    const { stageId, sessionId } = start;
    const shape = {
      type: 'shape',
      left: 10,
      top: 10,
      width: 100,
      height: 100,
      viewBox: [100, 100],
      path: 'M0 0 L100 0 L100 100 L0 100 Z',
      fill: '#ffffff',
      fixedRatio: false,
    };
    const slide = (element: object) => ({
      name: 'edit_deck',
      input: {
        stageId,
        op: 'insert',
        type: 'slide',
        title: 'High tide',
        content: { canvas: { elements: [element] } },
        actions: [{ type: 'speech', text: 'Read last_name if (online === true && retries < 3).' }],
      },
    });
    steps.push(slide({ ...shape, pattern: '//elsewhere/secret.png' }), slide(shape), {
      name: 'edit_deck',
      input: {
        stageId,
        op: 'insert',
        type: 'quiz',
        title: 'Question',
        content: {
          questions: [
            {
              id: 'q1',
              type: 'single',
              question: 'Which values satisfy 0<a<1, x<a and y>b?',
              options: [
                { label: 'Alpha', value: 'A' },
                { label: 'Beta', value: 'B' },
              ],
              answer: ['A'],
              analysis: 'Because Alpha.',
            },
          ],
        },
      },
    });
    await run(sessionId);
    expect(await readAgentLoopJob(start)).toMatchObject({
      state: 'completed',
      total: 2,
      summary: { slides: 1, quizzes: 1, speech: 1 },
    });
    expect(JSON.stringify(await pages(stageId))).not.toContain('secret.png');
  });

  it('allocates and counts only the authorized course media, ignoring model overrides', async () => {
    allowMedia = true;
    const start = await submit();
    const { stageId } = start;
    const element = {
      type: 'image',
      fixedRatio: true,
      left: 10,
      top: 10,
      width: 100,
      height: 100,
      src: '',
    };
    const write = {
      name: 'edit_deck',
      input: {
        stageId,
        op: 'insert',
        type: 'slide',
        title: 'Tides',
        content: { canvas: { elements: [element] } },
        actions: [{ type: 'speech', text: 'Listen.' }],
      },
    };
    steps.push(
      {
        name: 'generate_image',
        input: { stageId, prompt: 'Sea', model: 'unapproved', ownerId: 'elsewhere' },
      },
      {
        ...write,
        before: async () => {
          element.src = (
            await kernel.pool.query("SELECT id FROM asset_entries WHERE meta->>'stageId'=$1", [
              stageId,
            ])
          ).rows[0]?.id;
        },
      },
      { name: 'generate_tts', input: { stageId, order: 1, voice: 'unapproved' } },
    );
    await run(start.sessionId);
    expect(media.image).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-image-1' }),
      expect.objectContaining({ stageId }),
    );
    expect(media.speech).toHaveBeenCalledWith(
      expect.objectContaining({ voice: 'alloy' }),
      'Listen.',
    );
    expect(await readAgentLoopJob(start)).toMatchObject({
      state: 'completed',
      summary: { images: 1, voiced: 1, imageEnabled: true, ttsEnabled: true },
    });
    const other = await submit();
    steps.push({ ...write, input: { ...write.input, stageId: other.stageId } });
    await run(other.sessionId);
    expect(await pages(other.stageId)).toEqual([]);
  });

  it('never publishes success after losing the terminal receipt', async () => {
    const start = await submit();
    steps.push(insert(start.stageId));
    await kernel.pool.query(
      `ALTER TABLE agent_session_events ADD CONSTRAINT reject_receipt CHECK(type <> 'session_end' OR NOT (data ? 'course')) NOT VALID`,
    );
    try {
      await run(start.sessionId);
      expect((await (await getAgentSessionStore()).getSession(start.sessionId))?.status).toBe(
        'failed',
      );
      expect(await readAgentLoopJob(start)).toMatchObject({ state: 'failed' });
    } finally {
      await kernel.pool.query('ALTER TABLE agent_session_events DROP CONSTRAINT reject_receipt');
    }
  });

  it('offers only authorized page types and rejects forced interactive inserts', async () => {
    interactive = false;
    const start = await submit();
    steps.push(insert(start.stageId));
    await run(start.sessionId);
    expect(requests[0].deck).not.toMatch(/interactive|pbl/);
    expect(requests[0].prompt).not.toContain('Interactive pages:');
    expect(await pages(start.stageId)).toEqual([]);
    expect(await readAgentLoopJob(start)).toMatchObject({ state: 'failed' });
  });
  it('does not accept a text-only turn as a course', async () => {
    const start = await submit();
    await run(start.sessionId);
    expect(await readAgentLoopJob(start)).toMatchObject({
      state: 'failed',
      errorCode: 'COURSE_TASK_INCOMPLETE',
    });
    // The opening turn and the three validation feedback rounds that follow it.
    expect(requests).toHaveLength(4);
  });

  it('sends validation problems back to the agent and commits the fixed course', async () => {
    const start = await submit();
    const { stageId, sessionId } = start;
    let calls = 0;
    const finish = {
      type: 'finish' as const,
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      finishReason: { unified: 'stop' as const, raw: 'stop' },
    };
    driver = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        calls += 1;
        requests.push({ prompt: JSON.stringify(prompt), names: [], deck: '' });
        if (calls === 2) {
          const page = insert(stageId);
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call' as const,
                  toolCallId: randomUUID(),
                  toolName: page.name,
                  input: JSON.stringify(page.input),
                },
                {
                  ...finish,
                  finishReason: { unified: 'tool-calls' as const, raw: 'tool-calls' },
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start' as const, id: '1' },
              { type: 'text-delta' as const, id: '1', delta: 'Done.' },
              { type: 'text-end' as const, id: '1' },
              finish,
            ],
          }),
        };
      },
    });
    await run(sessionId);
    expect(await readAgentLoopJob(start)).toMatchObject({ state: 'completed', total: 1 });
    expect(requests).toHaveLength(3);
    expect(requests[1].prompt).toContain('the course has no pages yet');
    expect(requests[1].prompt).toContain('Fix these problems');
    expect(await pages(stageId)).toHaveLength(1);
  });

  it('fails an operation whose time budget ran out before or during the run', async () => {
    const store = await getAgentSessionStore();
    const operationId = randomUUID();
    const stageId = 'stage-' + randomUUID();
    const session = await store.createSession({
      ownerId,
      prompt: 'Build a course',
      stageId,
      executionPolicy: {
        policy: 'single-course-v1',
        authorizationRef: 'grant',
        operationId,
        mode: 'create',
        deadlineAt: Date.now() - 1,
      },
    });
    await store.postUserMessage(session.id, { text: session.prompt });
    expect(await readAgentLoopJob({ ownerId, operationId })).toMatchObject({
      state: 'failed',
      errorCode: 'COURSE_TASK_TIMEOUT',
    });
    await run(session.id);
    expect(await readAgentLoopJob({ ownerId, operationId })).toMatchObject({
      state: 'failed',
      errorCode: 'COURSE_TASK_TIMEOUT',
    });
    expect(requests).toHaveLength(0);
  });
  it('keeps workbench questions and personal discovery enabled', async () => {
    const store = await getAgentSessionStore();
    const session = await store.createSession({ ownerId, prompt: 'Help' });
    await store.postUserMessage(session.id, { text: 'Help' });
    steps.push({ name: 'ask_user', input: { question: 'Which topic?' } });
    await run(session.id);
    expect(listUserSkills).toHaveBeenCalledWith(ownerId);
    expect(requests[0].names).toContain('ask_user');
    expect(requests[0].deck).toContain('pbl');
    expect(await events(session.id)).toContain('user_question');
    await store.postUserMessage(session.id, { text: 'Tides' });
    await run(session.id);
    expect((await store.getSession(session.id))?.status).toBe('succeeded');
  });
});
