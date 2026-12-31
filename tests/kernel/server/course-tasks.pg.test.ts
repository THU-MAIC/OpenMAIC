/** Admission to settlement with the actual session store and agent loop. Only the model is scripted. */
import { randomUUID } from 'node:crypto';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const driver = vi.hoisted(() => ({ model: undefined as unknown }));
vi.mock('@/lib/server/agent-runtime/agent-driver-model', () => ({
  resolveAgentDriverModel: async () => ({
    connection: {
      model: driver.model,
      modelString: 'test:driver',
      resolution: { registryId: 'openai' },
    },
    piModel: {
      api: 'openai-completions',
      provider: 'test',
      id: 'driver',
      contextWindow: 128_000,
      maxTokens: 8192,
    },
    reservedOutputTokens: 8192,
  }),
}));
vi.mock('@/lib/server/agent-runtime/skills', async (original) => ({
  ...(await original<typeof import('@/lib/server/agent-runtime/skills')>()),
  inferSkillIdFromPrompt: vi.fn(),
  listSkills: vi.fn(async () => []),
  findSkill: vi.fn(),
}));
vi.mock('@/lib/server/agent-runtime/conversation-title-task', () => ({
  scheduleConversationTitle: vi.fn(),
  recoverConversationTitle: vi.fn(),
}));

import { slide as write, quiz, activity, revision } from '../../agent-runtime/course-task-pages';
import { runSession } from '@/lib/server/agent-runtime/runner';
import { createPersonalHistorySource } from '@/lib/server/agent-runtime/personal-history-tools';
import { inferSkillIdFromPrompt, listSkills, findSkill } from '@/lib/server/agent-runtime/skills';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { configureGenerationRunHooks } from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import {
  assertCourseTaskAuthorized,
  resetCourseTaskHostForTests,
} from '@/lib/server/sessions/course-task-policy';
import {
  configureCourseTaskHost,
  submitCourseTask,
  readCourseTask,
  type CourseTask,
  type CourseTaskReference,
} from '@/lib/server/sessions/course-tasks';
import { bootKernel, type Kernel } from './_kernel';

const principal = {
  ownerId: 'teacher',
  kind: 'service',
  roles: new Set<string>(),
  assurance: 'verified',
} as const;
const { ownerId } = principal;
const create = () =>
  ({
    ownerId,
    operationId: randomUUID(),
    mode: 'create',
    text: '/my-private Explain tides',
  }) as const;
const submit = (task: CourseTask) => submitCourseTask(principal, task);

const finish = { name: 'finish_course', input: { total: 1 } };
type Step = { name: string; input: object; before?: () => Promise<void> };
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

describe.skipIf(!process.env.PG_CONTRACT_URL)('single-course tasks', () => {
  let kernel: Kernel;
  let steps: Step[];
  let prompts: string[];
  let revoked: boolean;
  let scripted = false;
  const select = vi.fn(async () => ({
    policy: 'single-course-v1' as const,
    authorizationRef: 'grant',
  }));
  beforeAll(async () => {
    kernel = await bootKernel('openmaic_course_tasks');
  }, 60_000);
  afterAll(() => kernel?.close());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    revoked = false;
    scripted = false;
    steps = [];
    prompts = [];
    configureCourseTaskHost({
      selectPolicy: select,
      authorizeScriptedInteractive: async (binding) =>
        scripted && binding.authorizationRef === 'grant',
      authorizeExecution: async (binding) => !revoked && binding.authorizationRef === 'grant',
    });
    driver.model = new MockLanguageModelV3({
      doStream: async ({ prompt, tools }) => {
        prompts.push(JSON.stringify({ prompt, tools }));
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
                      input: JSON.stringify(
                        [
                          'read_stage',
                          'list_scenes',
                          'edit_deck',
                          'patch_stage',
                          'generate_tts',
                          'generate_image',
                          'grep_stage',
                        ].includes(step.name)
                          ? {
                              stageId: JSON.stringify(prompt).match(
                                /Assigned stageId: ([\w-]+)/,
                              )?.[1],
                              ...step.input,
                            }
                          : step.input,
                      ),
                    },
                  ]
                : [
                    { type: 'text-start' as const, id: '1' },
                    { type: 'text-delta' as const, id: '1', delta: 'Done.' },
                    { type: 'text-end' as const, id: '1' },
                  ]),
              {
                type: 'finish' as const,
                usage,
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
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetCourseTaskHostForTests();
    resetGenerationRunHooksForTests();
  });
  async function claim(sessionId: string) {
    const claimed = await (
      await getAgentSessionStore()
    ).claimNextSession(randomUUID(), process.pid, {
      includeCourseTasks: true,
      sessionId,
      leaseTtlMs: 10_000,
      maxAttempts: 5,
    });
    if (!claimed) throw new Error('Not claimable');
    return claimed;
  }
  async function run(sessionId: string) {
    await runSession({ running: new Map(), shuttingDown: false }, await claim(sessionId));
  }
  const scenes = async (stageId: string) =>
    (await kernel.pool.query('SELECT * FROM document_scenes WHERE stage_id=$1', [stageId])).rows;

  it('replays a single creation and revises pages within the original session', async () => {
    const admitted = vi.fn(async () => ({ allow: true as const, attributes: { plan: 'trial' } }));
    const wrapped = vi.fn();
    configureGenerationRunHooks({
      name: 'test',
      authorizeSessionTurn: admitted,
      wrapExecution: async (ctx, execute) => {
        wrapped(ctx);
        return execute();
      },
    });
    const task = create();
    const [first, other] = await Promise.all([submit(task), submit(task)]);
    expect(first).toEqual(other);
    expect(first.state).toBe('queued');
    expect(await readCourseTask(task)).toEqual(first);
    expect(await readCourseTask({ ...task, ownerId: 'other' })).toBeNull();
    const count = admitted.mock.calls.length;
    expect(admitted).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: task.operationId }),
    );
    const selections = select.mock.calls.length;
    expect(await submit(task)).toEqual(first);
    expect(select).toHaveBeenCalledTimes(selections);
    expect(admitted).toHaveBeenCalledTimes(count);
    await expect(submit({ ...task, text: 'change' })).rejects.toMatchObject({
      code: 'TASK_CONFLICT',
    });
    const client = kernel.as(ownerId);
    expect((await client.listSessions()).sessions).toEqual([]);
    const history = createPersonalHistorySource();
    expect(await history.listChats(ownerId)).toEqual([]);
    expect(await history.getChat(ownerId, first.sessionId)).toBeNull();
    await expect(
      client.sendSessionMessage({
        id: first.sessionId,
        idempotencyKey: 'more',
        body: { text: 'change' },
      }),
    ).rejects.toMatchObject({ status: 404 });
    steps = [
      write,
      quiz,
      { name: 'list_scenes', input: {} },
      { name: 'read_stage', input: { path: '/scenes/1', detail: 'source' } },
      revision,
      { name: 'grep_stage', input: { query: 'Revised' } },
      { ...finish, input: { total: 2 } },
    ];
    await run(first.sessionId);
    expect(await readCourseTask(task)).toMatchObject({
      state: 'completed',
      total: 2,
      summary: {
        slides: 1,
        quizzes: 1,
        interactive: 0,
        speech: 1,
        images: 0,
        voiced: 0,
        imageEnabled: false,
        ttsEnabled: false,
      },
    });
    expect(wrapped).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: task.operationId,
        sessionId: first.sessionId,
        attributes: { plan: 'trial' },
      }),
    );
    const saved = await scenes(first.stageId);
    expect(saved).toHaveLength(2);
    const slide = saved.find((row) => row.data.type === 'slide').data;
    expect(slide.actions).toMatchObject([
      write.input.actions[0],
      { type: 'speech', text: revision.input.ops[0]!.value },
    ]);
    expect(slide.content.canvas.elements[0].content).toContain('Revised tides');
    expect(saved.find((row) => row.data.type === 'quiz').data.content.questions).toEqual(
      quiz.input.content.questions,
    );
    expect(await submit(task)).toEqual(await readCourseTask(task));
    expect(admitted).toHaveBeenCalledTimes(count);
    expect(wrapped).toHaveBeenCalledTimes(1);
    expect(inferSkillIdFromPrompt).not.toHaveBeenCalled();
    expect(listSkills).not.toHaveBeenCalled();
    expect(findSkill).not.toHaveBeenCalled();
    expect(prompts.join(' ')).not.toMatch(/ask_user|search_library|personal_history/);
  }, 30_000);

  it.each(['TASK_FORBIDDEN', 'TASK_AUTHORIZATION_UNAVAILABLE'])(
    'recovers an accepted receipt when new grants fail with %s',
    async (code) => {
      const admitted = vi.fn(async () => ({ allow: true as const }));
      configureGenerationRunHooks({ name: 'test', authorizeSessionTurn: admitted });
      const task = create();
      const first = await submit(task);
      const deny = vi.fn(async () => {
        if (code === 'TASK_AUTHORIZATION_UNAVAILABLE') throw new Error('Unavailable');
        return null;
      });
      resetCourseTaskHostForTests();
      configureCourseTaskHost({ selectPolicy: deny, authorizeExecution: async () => false });

      expect(await submit(task)).toEqual(first);
      await expect(
        submitCourseTask({ ...principal, ownerId: 'other' }, task),
      ).rejects.toMatchObject({
        code: 'TASK_FORBIDDEN',
      });
      await expect(submit({ ...task, text: 'Different' })).rejects.toMatchObject({
        code: 'TASK_CONFLICT',
      });
      expect(deny).not.toHaveBeenCalled();
      await expect(submit(create())).rejects.toMatchObject({ code });
      expect(deny).toHaveBeenCalledTimes(1);

      await run(first.sessionId);
      expect(await submit(task)).toMatchObject({
        sessionId: first.sessionId,
        stageId: first.stageId,
        state: 'failed',
        errorCode: 'TASK_FORBIDDEN',
      });
      expect(admitted).toHaveBeenCalledTimes(1);
      const sessions = await kernel.pool.query('SELECT id FROM agent_sessions WHERE stage_id=$1', [
        first.stageId,
      ]);
      expect(sessions.rows).toEqual([{ id: first.sessionId }]);
      expect(prompts).toEqual([]);
      expect(await scenes(first.stageId)).toEqual([]);
    },
  );

  it('limits reference reads per binding without granting interactive authoring', async () => {
    const allowed = create();
    const denied = create();
    const path = 'stage-dsl/references/quiz.md';
    resetCourseTaskHostForTests();
    configureCourseTaskHost({
      selectPolicy: select,
      authorizeExecution: async () => true,
      selectReferences: async ({ operationId }) =>
        operationId === allowed.operationId ? [path, 'stage-dsl/references/widget.md'] : [],
    });
    const read = { name: 'read', input: { path } };
    steps = [read, write, finish];
    await run((await submit(allowed)).sessionId);
    expect(await readCourseTask(allowed)).toMatchObject({ state: 'completed' });
    expect(prompts[1]).toContain('Quiz content field reference');
    expect(prompts[0]).not.toMatch(/widget\.md|stage-design\/SKILL\.md/);

    prompts = [];
    steps = [read];
    await run((await submit(denied)).sessionId);
    expect(await readCourseTask(denied)).toMatchObject({
      state: 'failed',
      errorCode: 'TASK_FORBIDDEN',
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain(path);
  });

  it('rejects invalid host reference selections before invoking the model', async () => {
    for (const selection of [
      null,
      'stage-design/SKILL.md',
      ['stage-design/SKILL.md', '../other'],
    ]) {
      resetCourseTaskHostForTests();
      configureCourseTaskHost({
        selectPolicy: select,
        authorizeExecution: async () => true,
        selectReferences: async () => selection as unknown as CourseTaskReference[],
      });
      const task = create();
      await run((await submit(task)).sessionId);
      expect(await readCourseTask(task)).toMatchObject({
        state: 'failed',
        errorCode: 'TASK_FORBIDDEN',
      });
    }
    expect(prompts).toEqual([]);
  });

  it('uses built-in references and preserves an isolated activity through a revision', async () => {
    scripted = true;
    const task = create();
    const receipt = await submit(task);
    const html =
      '<!doctype html><html><body><button id="item">Play</button><script>let score=0;document.querySelector("#item").onclick=()=>score++;</script></body></html>';
    steps = [
      { name: 'read', input: { path: 'stage-dsl/references/widget.md' } },
      {
        ...activity,
        input: {
          ...activity.input,
          atOrder: 1,
          content: { html },
          actions: [
            { type: 'speech', text: 'Try it.' },
            { type: 'widget_highlight', target: '#item' },
            { type: 'widget_setState', state: { score: 0 } },
            { type: 'widget_annotation', target: '#item', content: 'Here' },
            { type: 'widget_reveal', target: '#item' },
          ],
        },
      },
      {
        name: 'patch_stage',
        input: {
          target: '/scenes/1',
          intent: 'Clarify label',
          ops: [{ op: 'set', path: '/content/html', value: html.replace('Play', 'Start') }],
        },
      },
      {
        name: 'patch_stage',
        input: {
          target: '/scenes/1',
          intent: 'Change initial score',
          ops: [
            {
              op: 'str_replace',
              path: '/content/html',
              oldText: '<script>let score=0',
              newText: '<script>let score=1',
            },
          ],
        },
      },
      finish,
    ];
    await run(receipt.sessionId);
    expect(await readCourseTask(task)).toMatchObject({ state: 'completed', total: 1 });
    expect(prompts[1]).toContain('Interactive and widget field reference');
    expect((await scenes(receipt.stageId))[0].data.content.html).toBe(
      html.replace('Play', 'Start').replace('score=0', 'score=1'),
    );
    expect(listSkills).not.toHaveBeenCalled();
    expect(findSkill).not.toHaveBeenCalled();
  });

  it('checks the composed activity after a scripted HTML substring edit', async () => {
    scripted = true;
    const task = create();
    const receipt = await submit(task);
    steps = [
      { ...activity, input: { ...activity.input, atOrder: 1 } },
      {
        name: 'patch_stage',
        input: {
          target: '/scenes/1',
          intent: 'Add a resource',
          ops: [
            {
              op: 'str_replace',
              path: '/content/html',
              oldText: '<h1>',
              newText: '<img src="/external"><h1>',
            },
          ],
        },
      },
      finish,
    ];
    await run(receipt.sessionId);
    expect(await readCourseTask(task)).toMatchObject({
      state: 'failed',
      errorCode: 'TASK_FORBIDDEN',
    });
    expect((await scenes(receipt.stageId))[0].data.content.html).toBe(activity.input.content.html);
  });

  it('can abandon an optional patch and finish with the validated saved page', async () => {
    const task = create();
    const receipt = await submit(task);
    steps = [
      write,
      { ...revision, input: { ...revision.input, target: '/scenes/missing' } },
      finish,
    ];
    await run(receipt.sessionId);
    expect(prompts[2]).toContain('scene-not-found');
    expect(await readCourseTask(task)).toMatchObject({
      state: 'completed',
      total: 1,
      sessionId: receipt.sessionId,
    });
    const pages = await scenes(receipt.stageId);
    expect(pages).toHaveLength(1);
    expect(pages[0].data.actions[1].text).toBe(write.input.actions[1]!.text);
  });

  it('lets a missing scene target be corrected without guessing an id or repeating the page', async () => {
    const task = create();
    const receipt = await submit(task);
    steps = [
      write,
      { name: 'read_stage', input: { path: '/scenes/missing' } },
      { ...revision, input: { ...revision.input, target: '/scenes/missing' } },
      {
        name: 'list_scenes',
        input: {},
        before: async () => {
          const pages = await scenes(receipt.stageId);
          expect(pages).toHaveLength(1);
          expect(pages[0].data.actions[1].text).not.toBe(revision.input.ops[0]!.value);
        },
      },
      revision,
      finish,
    ];
    await run(receipt.sessionId);
    expect(await readCourseTask(task)).toMatchObject({
      state: 'completed',
      total: 1,
      sessionId: receipt.sessionId,
    });
    expect(prompts[2]).toContain('scene-not-found');
    expect(prompts[3]!.match(/scene-not-found/g)).toHaveLength(2);
    const pages = await scenes(receipt.stageId);
    expect(pages).toHaveLength(1);
    expect(pages[0].data.actions[1].text).toBe(revision.input.ops[0]!.value);
  });

  it('rejects an unknown action before writing and lets the same session correct it', async () => {
    const task = create();
    const receipt = await submit(task);
    steps = [
      { ...write, input: { ...write.input, actions: [{ type: 'not-registered' }] } },
      {
        ...write,
        before: async () => {
          expect(await scenes(receipt.stageId)).toEqual([]);
        },
      },
      finish,
    ];
    await run(receipt.sessionId);
    expect(await readCourseTask(task)).toMatchObject({
      state: 'completed',
      total: 1,
      sessionId: receipt.sessionId,
    });
    expect(prompts[1]).toContain('actions/0/type');
    expect(await scenes(receipt.stageId)).toHaveLength(1);
  });

  it('repairs rejected input in one admitted turn without replaying earlier pages', async () => {
    scripted = true;
    const admitted = vi.fn(async () => ({ allow: true as const }));
    const wrapped = vi.fn();
    configureGenerationRunHooks({
      name: 'test',
      authorizeSessionTurn: admitted,
      wrapExecution: async (ctx, execute) => {
        wrapped(ctx);
        return execute();
      },
    });
    const task = create();
    const receipt = await submit(task);
    let firstId: string;
    steps = [
      write,
      quiz,
      {
        ...activity,
        input: {
          ...activity.input,
          content: { html: activity.input.content.html.replace('Reveal', 'x < y') },
        },
      },
      {
        ...activity,
        before: async () => {
          const saved = await scenes(receipt.stageId);
          expect(saved).toHaveLength(2);
          firstId = saved.find((row) => row.data.type === 'slide').data.id;
        },
      },
      { ...finish, input: { total: 3 } },
    ];
    await run(receipt.sessionId);
    expect(await readCourseTask(task)).toMatchObject({
      state: 'completed',
      total: 3,
      sessionId: receipt.sessionId,
    });
    expect(prompts[3]).toContain('interactive-script-format');
    const saved = await scenes(receipt.stageId);
    expect(saved).toHaveLength(3);
    expect(saved.find((row) => row.data.type === 'slide').data.id).toBe(firstId!);
    expect(admitted).toHaveBeenCalledOnce();
    expect(wrapped).toHaveBeenCalledOnce();
  });

  it('rolls back a quiz gap introduced by a patch before accepting a correction', async () => {
    const task = create();
    const receipt = await submit(task);
    const change = (value: string) => ({
      name: 'patch_stage',
      input: {
        target: '/scenes/1',
        intent: 'Revise answer',
        ops: [{ op: 'set', path: '/content/questions/0/answer', value: [value] }],
      },
    });
    steps = [
      quiz,
      change('Z'),
      {
        ...change('A'),
        before: async () => {
          expect((await scenes(receipt.stageId))[0].data.content.questions[0].answer).toEqual([
            'A',
          ]);
        },
      },
      finish,
    ];
    await run(receipt.sessionId);
    expect(prompts[2]).toContain('incomplete-page');
    expect(await readCourseTask(task)).toMatchObject({ state: 'completed', total: 1 });
    expect((await scenes(receipt.stageId))[0].data.content.questions[0].answer).toEqual(['A']);
  });

  it('rejects extra references, editing, id collisions and failed turn admission before writing', async () => {
    const anonymous = 'anon:' + randomUUID();
    await expect(
      submitCourseTask({ ...principal, ownerId: anonymous }, { ...create(), ownerId: anonymous }),
    ).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    const first = await submit(create());
    await expect(
      submit({ ...create(), courseRefs: [{ stageId: first.stageId }] } as CourseTask),
    ).rejects.toMatchObject({ code: 'TASK_INVALID' });
    const edit = { ...create(), mode: 'edit', stageId: first.stageId } as const;
    await expect(submit(edit as unknown as CourseTask)).rejects.toMatchObject({
      code: 'TASK_INVALID',
    });
    expect(select).toHaveBeenCalledTimes(1);
    expect(await readCourseTask(edit)).toBeNull();
    for (const owner of [ownerId, 'other']) {
      const collision = { ...create(), ownerId: owner, stageId: first.stageId };
      await expect(
        submitCourseTask({ ...principal, ownerId: owner }, collision),
      ).rejects.toMatchObject({ code: 'TASK_CONFLICT' });
      expect(await readCourseTask(collision)).toBeNull();
    }
    resetGenerationRunHooksForTests();
    configureGenerationRunHooks({
      name: 'deny',
      authorizeSessionTurn: async () => ({
        allow: false,
        status: 403,
        code: 'DENIED',
        message: 'Denied',
      }),
    });
    const refused = { ...create(), stageId: 'stage-refused' };
    await expect(submit(refused)).rejects.toThrow();
    expect(await readCourseTask(refused)).toBeNull();
    expect(
      (await kernel.pool.query('SELECT 1 FROM stage_meta WHERE stage_id=$1', [refused.stageId]))
        .rowCount,
    ).toBe(0);
    expect(inferSkillIdFromPrompt).not.toHaveBeenCalled();
  });

  it('rolls back the reserved course, session and operation if the opening message cannot commit', async () => {
    const task = { ...create(), stageId: 'stage-rollback', text: 'Blocked opening' };
    await kernel.pool.query(`ALTER TABLE agent_session_events ADD CONSTRAINT reject_opening
      CHECK (type <> 'user_message' OR data->>'text' <> 'Blocked opening') NOT VALID`);
    try {
      await expect(submit(task)).rejects.toMatchObject({ constraint: 'reject_opening' });
    } finally {
      await kernel.pool.query('ALTER TABLE agent_session_events DROP CONSTRAINT reject_opening');
    }
    expect(await readCourseTask(task)).toBeNull();
    expect(
      (await kernel.pool.query('SELECT 1 FROM stage_meta WHERE stage_id=$1', [task.stageId]))
        .rowCount,
    ).toBe(0);
    expect(await submit(task)).toMatchObject({ stageId: task.stageId, state: 'queued' });
  });

  it('rolls back course completion when the successful receipt cannot commit', async () => {
    const task = create();
    const receipt = await submit(task);
    await kernel.pool.query(`ALTER TABLE agent_session_events ADD CONSTRAINT reject_success
      CHECK (type <> 'session_end' OR data->>'status' <> 'succeeded') NOT VALID`);
    try {
      steps = [write, finish];
      await run(receipt.sessionId);
    } finally {
      await kernel.pool.query('ALTER TABLE agent_session_events DROP CONSTRAINT reject_success');
    }
    expect(await readCourseTask(task)).toMatchObject({ state: 'failed' });
    expect(await kernel.as(ownerId).getCourseSnapshot({ id: receipt.stageId })).toMatchObject({
      generationComplete: false,
      sceneCount: 1,
    });
  });

  it('rolls back the page if its recovery marker cannot commit', async () => {
    const task = create();
    const receipt = await submit(task);
    await kernel.pool.query(`ALTER TABLE agent_session_events ADD CONSTRAINT reject_marker
      CHECK (type <> 'course_write') NOT VALID`);
    try {
      steps = [write, finish];
      await run(receipt.sessionId);
    } finally {
      await kernel.pool.query('ALTER TABLE agent_session_events DROP CONSTRAINT reject_marker');
    }
    expect(await readCourseTask(task)).toMatchObject({ state: 'failed' });
    expect(await scenes(receipt.stageId)).toEqual([]);
  });

  it('cannot read or replace another real course of the same owner', async () => {
    const other = await submit(create());
    steps = [{ ...write, input: { ...write.input, title: 'Private page about coral' } }, finish];
    await run(other.sessionId);
    const original = await scenes(other.stageId);
    expect(JSON.stringify(original)).toContain('Private page about coral');
    for (const tool of [{ name: 'read_stage', input: {} }, write]) {
      prompts = [];
      const task = create();
      const target = await submit(task);
      steps = [{ ...tool, input: { ...tool.input, stageId: other.stageId } }];
      await run(target.sessionId);
      expect(await readCourseTask(task)).toMatchObject({
        state: 'failed',
        errorCode: 'TASK_FORBIDDEN',
      });
      expect(prompts.join(' ')).not.toContain('Private page about coral');
      expect(await scenes(other.stageId)).toEqual(original);
      expect(await scenes(target.stageId)).toEqual([]);
    }
  });

  it.each([
    ['ask_user', { question: 'Which grade?' }, 'CLARIFICATION_REQUIRED'],
    ['clarification_required', {}, 'CLARIFICATION_REQUIRED'],
    ['edit_deck', { ...write.input, title: 'ast_abcd1234' }, 'TASK_FORBIDDEN'],
    ['edit_deck', { ...activity.input, atOrder: 1 }, 'TASK_FORBIDDEN'],
    ['read', { path: 'stage-dsl/references/widget.md' }, 'TASK_FORBIDDEN'],
    ['finish_course', { total: 1 }, 'COURSE_TASK_INCOMPLETE'],
  ] as const)('fails closed for %s (%j)', async (name, input, errorCode) => {
    const task = create();
    const receipt = await submit(task);
    steps = [{ name, input }];
    await run(receipt.sessionId);
    expect(await readCourseTask(task)).toMatchObject({ state: 'failed', errorCode });
    expect(await scenes(receipt.stageId)).toEqual([]);
    expect(
      (
        await kernel.pool.query(
          "SELECT 1 FROM agent_session_events WHERE session_id=$1 AND type='user_question'",
          [receipt.sessionId],
        )
      ).rowCount,
    ).toBe(0);
  });

  it('denies revoked grants before execution and again between the model and a write', async () => {
    for (const immediate of [true, false]) {
      const task = create();
      const receipt = await submit(task);
      revoked = immediate;
      steps = [
        {
          ...write,
          before: async () => {
            revoked = true;
          },
        },
      ];
      await run(receipt.sessionId);
      expect(await readCourseTask(task)).toMatchObject({
        state: 'failed',
        errorCode: 'TASK_FORBIDDEN',
      });
      expect(await scenes(receipt.stageId)).toEqual([]);
      if (immediate) expect(prompts).toEqual([]);
    }
    expect(prompts).toHaveLength(1);
  });

  it('settles a nonresponsive authorization check without calling the model', async () => {
    const task = create();
    const receipt = await submit(task);
    resetCourseTaskHostForTests();
    configureCourseTaskHost({
      selectPolicy: select,
      authorizeExecution: () => new Promise(() => {}),
    });
    await run(receipt.sessionId);
    expect(await readCourseTask(task)).toMatchObject({
      state: 'failed',
      errorCode: 'TASK_AUTHORIZATION_UNAVAILABLE',
    });
    expect(prompts).toEqual([]);
  }, 12_000);

  it('never interprets an unknown policy as an unrestricted session', async () => {
    const store = await getAgentSessionStore();
    const task = create();
    const meta = await store.createSession({
      ownerId,
      prompt: task.text,
      executionPolicy: {
        mode: 'create',
        policy: 'unknown',
        operationId: task.operationId,
        authorizationRef: 'grant',
      },
    });
    await store.postUserMessage(meta.id, { text: task.text });
    await run(meta.id);
    expect(await readCourseTask(task)).toMatchObject({
      state: 'failed',
      errorCode: 'UNKNOWN_EXECUTION_POLICY',
    });
    expect(prompts).toEqual([]);
  });

  it('fences the original worker after a takeover during the model request', async () => {
    const task = create();
    const receipt = await submit(task);
    const first = await claim(receipt.sessionId);
    let replacement: typeof first | undefined;
    steps = [
      {
        ...write,
        before: async () => {
          await kernel.pool.query('UPDATE agent_sessions SET lease_heartbeat_at=0 WHERE id=$1', [
            receipt.sessionId,
          ]);
          replacement = await claim(receipt.sessionId);
        },
      },
    ];
    await runSession({ running: new Map(), shuttingDown: false }, first);
    expect(await scenes(receipt.stageId)).toEqual([]);
    expect(replacement?.executionPolicy).toEqual(first.executionPolicy);
    await expect(assertCourseTaskAuthorized(first)).rejects.toMatchObject({
      code: 'TASK_FORBIDDEN',
    });
    steps = [write, finish];
    await runSession({ running: new Map(), shuttingDown: false }, replacement!);
    expect(await readCourseTask(task)).toMatchObject({ state: 'completed' });
  });

  it.each(['expired', 'released'])(
    'recovers only its own committed pages after a %s lease',
    async (handoff) => {
      const task = create();
      const receipt = await submit(task);
      const first = await claim(receipt.sessionId);
      let replacement: typeof first | undefined;
      steps = [
        write,
        {
          ...finish,
          before: async () => {
            if (handoff === 'released') {
              await (
                await getAgentSessionStore()
              ).releaseLease(receipt.sessionId, first.lease!.workerId);
            } else
              await kernel.pool.query(
                'UPDATE agent_sessions SET lease_heartbeat_at=0 WHERE id=$1',
                [receipt.sessionId],
              );
            replacement = await claim(receipt.sessionId);
          },
        },
      ];
      await runSession({ running: new Map(), shuttingDown: false }, first);
      const original = await scenes(receipt.stageId);
      expect(original).toHaveLength(1);
      expect(replacement?.attempt).toBe(handoff === 'released' ? 1 : 2);
      steps = [{ name: 'read_stage', input: {} }, finish];
      await runSession({ running: new Map(), shuttingDown: false }, replacement!);
      expect(await readCourseTask(task)).toMatchObject({
        state: 'completed',
        total: 1,
        summary: { slides: 1, speech: 1, images: 0, voiced: 0 },
      });
      expect((await scenes(receipt.stageId))[0].data.id).toBe(original[0].data.id);
    },
  );

  it('rechecks a revoked grant on takeover before reading the course into a new model request', async () => {
    const task = create();
    const receipt = await submit(task);
    await claim(receipt.sessionId);
    await kernel.pool.query('UPDATE agent_sessions SET lease_heartbeat_at=0 WHERE id=$1', [
      receipt.sessionId,
    ]);
    revoked = true;
    await run(receipt.sessionId);
    expect(await readCourseTask(task)).toMatchObject({
      state: 'failed',
      errorCode: 'TASK_FORBIDDEN',
    });
    expect(prompts).toEqual([]);
    expect(await scenes(receipt.stageId)).toEqual([]);
  });

  it('delivers shared direct authoring guidance to both agents with different grants', async () => {
    vi.stubEnv('OPENMAIC_AGENT_DIRECT_PAGE_AUTHORING', 'true');
    vi.mocked(listSkills).mockResolvedValueOnce([
      {
        id: 'sample',
        name: 'sample',
        source: 'user',
        description: 'Personal sample skill',
        filePath: '/user-skills/sample/SKILL.md',
        content: '',
        constraints: null,
      },
    ]);
    const system = () => {
      const { prompt } = JSON.parse(prompts[0]!) as { prompt: { role: string; content: string }[] };
      return prompt
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n');
    };
    const {
      resource: { id },
    } = await kernel.as(ownerId).createSession({
      idempotencyKey: randomUUID(),
      body: { text: 'Explain tides' },
    });
    await run(id);
    const ordinary = system();
    prompts = [];
    scripted = true;
    steps = [write, finish];
    const receipt = await submit(create());
    await run(receipt.sessionId);
    const assigned = system();
    for (const prefix of [
      'You are a capable assistant',
      'Claim only what tool results show',
      '- Build a page:',
      '- Write the teacher',
      '- Give each element',
      '- Write `content.questions`',
      '- Guide the activity',
    ]) {
      const line = ordinary.split('\n').find((line) => line.startsWith(prefix));
      expect(line).toBeDefined();
      expect(assigned).toContain(line!);
    }
    for (const text of [ordinary, assigned]) {
      expect(text).toContain('<available_skills>');
      expect(text).toContain('A course is one deck.');
      expect(text).toContain('Always read_stage detail:"source"');
    }
    expect(ordinary).toContain('Personal sample skill');
    expect(ordinary).toContain('ask_user');
    expect(ordinary).not.toContain('finish_course');
    expect(assigned).toContain('stage-design/SKILL.md');
    expect(assigned).toContain('finish_course');
    expect(assigned).not.toMatch(
      /Personal sample skill|ask_user|set_roster|create_stage|personal_history/,
    );
    expect(listSkills).toHaveBeenCalledOnce();
  }, 20_000);

  it('keeps ordinary workbench questions and answers available', async () => {
    const client = kernel.as(ownerId);
    const {
      resource: { id },
    } = await client.createSession({ idempotencyKey: randomUUID(), body: { text: 'Tides' } });
    steps = [{ name: 'ask_user', input: { question: 'What grade?' } }];
    await run(id);
    const waiting = await client.getSessionSnapshot({ id });
    expect(waiting.awaitingAnswer).toBe(true);
    await client.answerSessionQuestion({
      id,
      idempotencyKey: randomUUID(),
      body: { questionSeq: waiting.question!.seq, source: 'free_text', text: 'Grade six' },
    });
    await run(id);
    expect(await client.getSessionSnapshot({ id })).toMatchObject({
      status: 'succeeded',
      awaitingAnswer: false,
    });
    expect(prompts.at(-1)).toContain('Grade six');
    expect(select).not.toHaveBeenCalled();
  }, 20_000);
});
