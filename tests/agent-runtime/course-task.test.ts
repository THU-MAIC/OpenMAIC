import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ClaimedAgentSession } from '@openmaic/storage';
import type { PgAgentSessionStore } from '@openmaic/storage/agent-session/pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDocument } from '@/lib/document-store/persistence-types';
import { validateAppScene } from '@/lib/document-store/validators';
import { sanitizeSceneContent } from '@/lib/server/sanitize-scene-content';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import { slide, revision, quiz, activity } from './course-task-pages';
import { executeCourseTask } from '@/lib/server/agent-runtime/course-task';

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  scripted: vi.fn(),
  media: vi.fn(),
  references: vi.fn(),
  render: vi.fn(),
  stream: vi.fn(),
  createStream: vi.fn(),
  documents: vi.fn(),
  contextWindow: 128_000,
}));
vi.mock('@/lib/server/sessions/course-task-policy', () => ({
  assertCourseTaskAuthorized: mocks.authorize,
  courseTaskScriptedAllowed: mocks.scripted,
  courseTaskReferenceSelection: mocks.references,
  courseTaskMediaAllowed: mocks.media,
}));
vi.mock('@/lib/server/model-config/media', () => ({
  serverMediaConnection: async (kind: string) => ({
    providerId: kind === 'tts' ? 'openai-tts' : 'openai-image',
    managed: true,
    userEndpoint: false,
    origin: 'configuration',
    apiKey: 'fake',
  }),
}));
vi.mock('@/lib/server/agent-runtime/interactive-runtime', async (original) => ({
  ...(await original<typeof import('@/lib/server/agent-runtime/interactive-runtime')>()),
  createInteractiveRuntimeClient: () => mocks.render,
}));
vi.mock('@/lib/server/agent-runtime/store', () => ({
  agentSessionStoreIn: () => ({ appendRunEvent: async () => 1, finishSession: async () => true }),
}));
vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', () => ({
  getOwnerScopedDocumentStore: mocks.documents,
  withOwnerDocuments: async (owner: string, body: (documents: unknown, tx: unknown) => unknown) =>
    body(await mocks.documents(owner, async () => {}), { db: tx }),
}));
vi.mock('@/lib/server/agent-runtime/agent-driver-model', () => ({
  resolveAgentDriverModel: async () => ({
    connection: { model: {} },
    piModel: { contextWindow: mocks.contextWindow },
    reservedOutputTokens: 8192,
  }),
}));
vi.mock('@/lib/server/model-config/runtime', () => ({ backgroundWorkspaceId: async () => null }));
vi.mock('@/lib/server/connection-text', () => ({ connectionsOf: () => [] }));
vi.mock('@/lib/agent/runtime/stream-fn', () => ({
  createCallLlmStreamFn: mocks.createStream,
  hasLengthToolCallProvenance: () => false,
}));

const meta = {
  id: 'session',
  ownerId: 'author',
  stageId: 'one',
  prompt: '/personal make a lesson',
  status: 'running',
  attempt: 2,
  claimSeq: 1,
  claimReason: 'orphaned',
  deliveredUserMessageSeq: 1,
  createdAt: 1,
  updatedAt: 1,
  existingCourse: false,
  lease: { workerId: 'worker', workerPid: 1, heartbeatAt: 1 },
} satisfies ClaimedAgentSession;

function call(name: string, args: Record<string, unknown> = {}) {
  return { type: 'toolCall' as const, id: name, name, arguments: args };
}

function reply(...content: AssistantMessage['content']) {
  const stream = createAssistantMessageEventStream();
  const message = {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'test',
    model: 'driver',
    stopReason: 'toolUse',
    timestamp: 1,
  } as AssistantMessage;
  stream.push({ type: 'done', reason: 'toolUse', message });
  return stream;
}

const write = call(slide.name, { stageId: meta.stageId, ...slide.input });
const read = call('read_stage', { stageId: meta.stageId, detail: 'source' });
const finish = call('finish_course', { total: 1 });
const fence = vi.fn();
const tx = {};
const store = {
  readEventsAfter: async () => [{ id: 1, type: 'user_message', data: { text: meta.prompt } }],
  listUserMessages: async () => [{ seq: 1, text: meta.prompt, materials: [] }],
  markUserMessageDelivered: async () => true,
  assertActiveLease: fence,
} as unknown as PgAgentSessionStore;
const run = () => executeCourseTask(meta, store, new AbortController().signal);

let course: AppDocument;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.createStream.mockReturnValue(mocks.stream);
  mocks.contextWindow = 128_000;
  course = {
    stage: { id: 'one', name: 'private metadata', createdAt: 1, updatedAt: 1 },
    scenes: [],
    outline: { generationComplete: false },
  };
  mocks.documents.mockImplementation(async (_owner, guard) => ({
    async loadDocument(id: string) {
      expect(id).toBe(meta.stageId);
      return course;
    },
    async mutateScene(
      id: string,
      sceneId: string,
      change: (page: AppDocument['scenes'][number]) => AppDocument['scenes'][number],
    ) {
      expect(id).toBe(meta.stageId);
      await guard(tx);
      const index = course.scenes.findIndex((page) => page.id === sceneId);
      const next = sanitizeSceneContent(change(course.scenes[index]!));
      await guard(tx);
      course.scenes[index] = next;
      return true;
    },
    async changeDocument(id: string, change: (doc: AppDocument) => AppDocument) {
      expect(id).toBe(meta.stageId);
      await guard(tx);
      const next = sanitizeSceneContent(change(course));
      await guard(tx);
      course = next;
      return next;
    },
  }));
});

describe('unattended course execution', () => {
  it('respects the summary token cap even when the driver has no output limit', async () => {
    mocks.stream.mockReturnValueOnce(reply(write, finish));
    await run();
    const options = mocks.createStream.mock.calls.map(([config]) => config.omitMaxOutputTokens);
    expect(options).toEqual([undefined, true]);
  });

  it('uses only the assigned pages, and requires a complete course receipt', async () => {
    mocks.stream.mockReturnValueOnce(reply(write, finish));
    await expect(run()).resolves.toMatchObject({ total: 1 });
    expect(course.outline).toMatchObject({ generationComplete: true });
    const page = course.scenes[0]!;
    expect(validateAppScene(page).valid).toBe(true);
    expect(fence).toHaveBeenCalledWith('session', 'worker', 2, tx);
    expect(mocks.authorize).toHaveBeenCalledWith(meta, tx);

    course.stage.name = 'private metadata';
    mocks.stream
      .mockReturnValueOnce(reply(read))
      .mockReturnValueOnce(
        reply(call(revision.name, { stageId: meta.stageId, ...revision.input }), finish),
      );
    await expect(run()).resolves.toMatchObject({ total: 1 });
    expect(course.scenes).toMatchObject([
      {
        id: page.id,
        title: 'Tides',
        actions: [{ type: 'spotlight' }, { text: revision.input.ops[0]!.value }],
      },
    ]);
    const context = mocks.stream.mock.calls.at(-1)![1];
    expect(context.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(
      [
        'read',
        'list_scenes',
        'read_stage',
        'grep_stage',
        'patch_stage',
        'edit_deck',
        'finish_course',
        'clarification_required',
      ].sort(),
    );
    const deck = context.tools.find((tool: { name: string }) => tool.name === 'edit_deck');
    expect(JSON.stringify(deck.parameters)).not.toMatch(/widget|interactive|pbl/i);
    expect(context.systemPrompt).not.toMatch(
      /widget\.md|widget_highlight|publishState|Interactive pages:/,
    );
    expect(JSON.stringify(context.messages)).toContain('Lunar gravity');
    expect(JSON.stringify(context.messages)).not.toContain('private metadata');
  });

  it.each(['image', 'tts'])(
    'exposes %s independently of scripts and the other media tool',
    async (enabled) => {
      mocks.media.mockImplementation(async (_, kind) => enabled === kind);
      mocks.stream.mockReturnValueOnce(reply(write, finish));
      const receipt = await run();
      const { tools, systemPrompt } = mocks.stream.mock.calls[0]![1];
      expect(
        tools
          .map((tool: { name: string }) => tool.name)
          .filter((name: string) => name.startsWith('generate_')),
      ).toEqual(['generate_' + enabled]);
      expect(receipt.summary).toMatchObject({
        imageEnabled: enabled === 'image',
        ttsEnabled: enabled === 'tts',
      });
      expect(systemPrompt).not.toContain('Interactive pages:');
      if (enabled === 'image') {
        expect(systemPrompt).toContain(
          'Use only image assets generated for or already authorized on this course',
        );
        expect(systemPrompt).toContain('Keep narration as speech text without audio');
      } else {
        expect(systemPrompt).toContain('Do not insert image elements');
        expect(systemPrompt).toContain('Use generate_tts after narration edits.');
      }
    },
  );

  it('omits disabled references from discovery and refuses attempts to read them', async () => {
    const path = 'stage-design/SKILL.md';
    const omitted = 'slide-craft/SKILL.md';
    for (const selection of [[], [path]]) {
      mocks.references.mockResolvedValue(selection);
      mocks.stream.mockReturnValueOnce(reply(write, call('read', { path: omitted }), finish));
      await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
      expect(course.scenes).toEqual([]);
      const { tools, systemPrompt } = mocks.stream.mock.calls.at(-1)![1];
      const readTool = tools.find((tool: { name: string }) => tool.name === 'read');
      expect(!!readTool).toBe(selection.length > 0);
      expect(systemPrompt).not.toContain(omitted);
      if (readTool) {
        expect(systemPrompt).toContain(path);
        expect(JSON.stringify(readTool.parameters)).toContain(path);
        expect(JSON.stringify(readTool.parameters)).not.toContain(omitted);
      }
    }
    expect(mocks.references).toHaveBeenCalledWith(meta);
  });

  it('rejects a withdrawn reference before it reaches the model', async () => {
    const path = 'stage-design/SKILL.md';
    mocks.references.mockResolvedValue([path]);
    mocks.stream.mockImplementationOnce(() => {
      mocks.references.mockResolvedValue([]);
      return reply(call('read', { path }));
    });
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(mocks.stream).toHaveBeenCalledOnce();
  });

  it('accepts the shared implicit insert only for a valid page with the assigned stage', async () => {
    const { op: _op, type: _type, ...page } = write.arguments;
    for (const invalid of [
      { ...page, stageId: 'other' },
      { ...page, stageId: undefined },
      { ...page, stageId: null },
      { ...page, stageId: '' },
      { ...page, op: 'unknown' },
      { ...page, extra: 1 },
    ]) {
      mocks.stream.mockReturnValueOnce(reply(call('edit_deck', invalid)));
      await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
      expect(course.scenes).toEqual([]);
    }
    mocks.stream.mockReturnValueOnce(reply(call('edit_deck', page), finish));
    await expect(run()).resolves.toMatchObject({ total: 1 });
  });

  it.each([
    [call('ask_user'), 'CLARIFICATION_REQUIRED'],
    [call('clarification_required'), 'CLARIFICATION_REQUIRED'],
    [call('search_library'), 'TASK_FORBIDDEN'],
    [call('read_stage', { stageId: 'other' }), 'TASK_FORBIDDEN'],
    [call('edit_deck', { ...write.arguments, stageId: 'other' }), 'TASK_FORBIDDEN'],
    [call('edit_deck', { ...write.arguments, title: 'ast_other' }), 'TASK_FORBIDDEN'],
    [
      call('edit_deck', { ...write.arguments, title: '<img src="/api/assets/other">' }),
      'TASK_FORBIDDEN',
    ],
    [call('read'), 'TASK_FORBIDDEN'],
    [call('generate_scene'), 'TASK_FORBIDDEN'],
    [call('create_stage'), 'TASK_FORBIDDEN'],
    [call('generate_image'), 'TASK_FORBIDDEN'],
    [call('generate_tts'), 'TASK_FORBIDDEN'],
    [call('edit_deck', { ...write.arguments, type: 'pbl' }), 'TASK_FORBIDDEN'],
    [
      call('edit_deck', {
        ...write.arguments,
        content: {
          elements: [
            { type: 'image', left: 0, top: 0, width: 200, height: 200, src: 'ast_unauthorized' },
          ],
        },
      }),
      'TASK_FORBIDDEN',
    ],
    [
      call('edit_deck', {
        stageId: 'one',
        ...activity.input,
        content: { html: '<img src="/secret">' },
      }),
      'TASK_FORBIDDEN',
    ],
    [
      call('edit_deck', {
        stageId: 'one',
        ...activity.input,
        content: { ...activity.input.content, widgetConfig: {}, widgetType: 'html' },
      }),
      'TASK_FORBIDDEN',
    ],
    [finish, 'COURSE_TASK_INCOMPLETE'],
  ] as const)('refuses %j without additional calls', async (tool, code) => {
    mocks.stream.mockReturnValueOnce(reply(tool));
    await expect(run()).rejects.toMatchObject({ code });
    expect(course.scenes).toEqual([]);
    expect(mocks.stream).toHaveBeenCalledOnce();
  });

  it('blocks shape resources on insert, substring edits and persisted reads', async () => {
    const shape = {
      type: 'shape',
      id: 'last_name',
      left: 60,
      top: 80,
      width: 90,
      height: 90,
      fill: '#445566',
      path: 'M0 0 L90 0 L90 90 Z',
      viewBox: [90, 90],
      fixedRatio: true,
    };
    const insert = (extra: object) =>
      call('edit_deck', {
        stageId: 'one',
        op: 'insert',
        type: 'slide',
        title: 'Data: mean and median',
        content: { elements: [{ ...shape, ...extra }] },
      });
    for (const extra of [{ pattern: '../picture' }, { fill: 'u\\72l(relative)' }]) {
      mocks.stream.mockReturnValueOnce(reply(insert(extra)));
      await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
      expect(course.scenes).toEqual([]);
    }
    mocks.stream.mockReturnValueOnce(reply(insert({}), finish));
    await expect(run()).resolves.toMatchObject({ total: 1 });
    mocks.stream.mockReturnValueOnce(
      reply(
        call('patch_stage', {
          stageId: 'one',
          target: '/scenes/1',
          intent: 'Texture',
          ops: [{ op: 'set', path: '/content/canvas/elements/0/pattern', value: '../picture' }],
        }),
      ),
    );
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    const page = course.scenes[0]!;
    if (page.type !== 'slide') throw new Error('Missing slide');
    Object.assign(page.content.canvas.elements[0]!, { pattern: '../picture' });
    mocks.stream.mockReturnValueOnce(reply(read));
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
  });

  it('checks a patch against the resulting document even for a substring edit', async () => {
    mocks.stream.mockReturnValueOnce(reply(write, finish));
    await run();
    mocks.stream.mockReturnValueOnce(
      reply(
        call('patch_stage', {
          stageId: 'one',
          ...revision.input,
          ops: [
            {
              op: 'str_replace',
              path: '/actions/1/text',
              oldText: 'Compare',
              newText: 'ast_foreign',
            },
          ],
        }),
      ),
    );
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(JSON.stringify(course)).not.toContain('ast_foreign');
  });

  it('blocks an impossible context budget before requesting a model response', async () => {
    mocks.contextWindow = 8192;
    await expect(run()).rejects.toThrow();
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('never drops an oversized opening instruction to fit a smaller model', async () => {
    mocks.contextWindow = 16_384;
    const prompt = 'Build a lesson. '.repeat(1900);
    const session = { ...meta, prompt };
    const source = {
      ...store,
      readEventsAfter: async () => [{ seq: 1, type: 'user_message', data: { text: prompt } }],
    } as unknown as PgAgentSessionStore;
    await expect(
      executeCourseTask(session, source, new AbortController().signal),
    ).rejects.toThrow();
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('allows mathematical comparisons in narration and quiz text', async () => {
    const text = 'What can we conclude when 0 < a < 1?';
    const question = { ...quiz.input.content.questions[0], question: text };
    mocks.stream.mockReturnValueOnce(
      reply(
        call('edit_deck', { ...write.arguments, actions: [{ type: 'speech', text }] }),
        call('edit_deck', { stageId: 'one', ...quiz.input, content: { questions: [question] } }),
        call('finish_course', { total: 2 }),
      ),
    );
    await expect(run()).resolves.toMatchObject({ total: 2 });
  });

  const badQuiz = call('edit_deck', {
    stageId: 'one',
    ...quiz.input,
    content: { questions: [{ ...quiz.input.content.questions[0], answer: ['private-value'] }] },
  });
  it.each([
    [call('edit_deck', { ...write.arguments, atOrder: '1' }), 'atOrder'],
    [call('edit_deck', { ...write.arguments, content: undefined }), 'content'],
    [
      call('edit_deck', { ...write.arguments, content: { elements: [{ type: 'text' }] } }),
      'canvas/elements/0',
    ],
    [call('edit_deck', slide.input), 'stageId'],
    [call('edit_deck', { ...badQuiz.arguments, atOrder: 1 }), 'incomplete-page'],
    [
      call('edit_deck', { ...write.arguments, actions: [{ type: 'speech', elementId: 'moon' }] }),
      'actions/0/text',
    ],
    [
      call('edit_deck', {
        ...write.arguments,
        actions: [...slide.input.actions, { type: 'private-value' }],
      }),
      'actions/2/type',
    ],
  ] as const)(
    'returns a safe diagnostic for case %# and ignores a premature finish',
    async (bad, issue) => {
      mocks.stream.mockReturnValueOnce(reply(bad, finish)).mockImplementationOnce((_, context) => {
        expect(course.scenes).toEqual([]);
        const results = context.messages.filter((m: { role: string }) => m.role === 'toolResult');
        expect(results.map((r: { isError: boolean }) => r.isError)).toEqual([true, true]);
        const diagnostic = JSON.parse(results[0].content[0].text);
        expect(diagnostic.field ?? diagnostic.issue).toBe(issue);
        expect(diagnostic.written).toBe(false);
        expect(JSON.stringify(results)).not.toContain('private-value');
        return reply(write, finish);
      });
      await expect(run()).resolves.toMatchObject({ total: 1 });
      expect(mocks.stream).toHaveBeenCalledTimes(2);
    },
  );

  it('requires the model to supply an omitted stage before retrying a patch', async () => {
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(reply(call('patch_stage', revision.input), finish))
      .mockImplementationOnce((_, ctx) => {
        expect(JSON.parse(ctx.messages.at(-1).content[0].text)).toMatchObject({
          field: 'stageId',
          written: false,
        });
        return reply(call('patch_stage', { stageId: 'one', ...revision.input }), finish);
      });
    await expect(run()).resolves.toMatchObject({ total: 1 });
  });

  it('can finish after correcting a read but a read cannot clear a rejected write', async () => {
    const target = '/scenes/missing';
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(reply(call('read_stage', { stageId: 'one', path: target })))
      .mockReturnValueOnce(
        reply(call('read_stage', { stageId: 'one', path: '/scenes/1' }), finish),
      );
    await expect(run()).resolves.toMatchObject({ total: 1 });
    mocks.stream
      .mockReturnValueOnce(
        reply(call('patch_stage', { stageId: 'one', ...revision.input, target })),
      )
      .mockReturnValueOnce(reply(read, finish));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
  });

  it('cannot finish after a missing read skipped a sibling patch', async () => {
    const missing = call('read_stage', { stageId: 'one', path: '/scenes/missing' });
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(
        reply(missing, call('patch_stage', { stageId: 'one', ...revision.input }), finish),
      )
      .mockReturnValueOnce(reply(read, finish));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
    expect(course.scenes[0]!.actions![1]).not.toMatchObject({ text: revision.input.ops[0]!.value });
  });

  it('does not finish after a failed read skips narration, even after a page edit', async () => {
    mocks.media.mockImplementation(async (_, kind) => kind === 'tts');
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(
        reply(
          call('read_stage', { stageId: 'one', path: '/scenes/missing' }),
          call('generate_tts', { stageId: 'one', order: 1 }),
        ),
      )
      .mockReturnValueOnce(
        reply(read, call('patch_stage', { stageId: 'one', ...revision.input }), finish),
      );
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
  });

  it.each(['image', 'tts'])('stops on withdrawal of unused %s permission', async (kind) => {
    mocks.media.mockImplementation(async (_, k) => k === kind);
    mocks.stream.mockImplementationOnce(() => {
      mocks.media.mockResolvedValue(false);
      return reply(write, finish);
    });
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(course.scenes).toEqual([]);
  });

  const replacement = revision.input.ops[1]!;
  const patchText = (ops: object[]) =>
    call('patch_stage', { stageId: 'one', ...revision.input, ops });
  it('acknowledges an exact repeat from the preceding text patch without another write', async () => {
    const extra = {
      op: 'str_replace',
      path: '/actions/1/text',
      oldText: 'Compare',
      newText: 'Contrast',
    };
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(reply(patchText([replacement, extra])))
      .mockReturnValueOnce(reply(patchText([replacement])))
      .mockImplementationOnce((_, ctx) => {
        expect(ctx.messages.at(-1)).toMatchObject({
          isError: false,
          details: { alreadyApplied: true },
        });
        return reply(finish);
      });
    await expect(run()).resolves.toMatchObject({ total: 1 });
  });

  it.each(['changed field', 'different anchor', 'intervening read'])(
    'does not infer a repeat from the replacement text after a %s',
    async (reason) => {
      mocks.stream
        .mockReturnValueOnce(reply(write))
        .mockReturnValueOnce(reply(patchText([replacement])));
      if (reason === 'intervening read') mocks.stream.mockReturnValueOnce(reply(read));
      mocks.stream
        .mockImplementationOnce(() => {
          if (reason === 'changed field') {
            const scene = course.scenes[0]!;
            if (scene.type !== 'slide') throw new Error('expected slide');
            Object.assign(scene.content.canvas.elements[0]!, {
              content: '<p>Revised tides today</p>',
            });
          }
          return reply(
            patchText([
              reason === 'different anchor'
                ? { ...replacement, oldText: 'unrelated' }
                : replacement,
            ]),
          );
        })
        .mockReturnValueOnce(reply(finish));
      await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
    },
  );

  it('applies a repeated edit again while its anchor still matches', async () => {
    const append = patchText([
      { op: 'str_replace', path: '/actions/1/text', oldText: 'Compare', newText: 'Compare now' },
    ]);
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(reply(append))
      .mockReturnValueOnce(reply(append, finish));
    await expect(run()).resolves.toMatchObject({ total: 1 });
    expect(course.scenes[0]?.actions?.[1]).toMatchObject({
      text: expect.stringContaining('Compare now now'),
    });
  });

  it('never accepts an identical replacement on an invalid patch path', async () => {
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(reply(patchText([replacement])))
      .mockReturnValueOnce(
        reply(
          call('patch_stage', {
            ...patchText([replacement]).arguments,
            target: '/scenes/1/actions',
          }),
        ),
      );
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_FAILED' });
  });

  it('cannot clear a rejected patch by editing another page', async () => {
    const patch = (order: number) =>
      call('patch_stage', {
        stageId: 'one',
        ...revision.input,
        target: '/scenes/' + order,
        ops: [{ op: 'set', path: '/actions/1/text', value: order === 1 ? '' : 'Changed.' }],
      });
    mocks.stream
      .mockReturnValueOnce(reply(write, call('edit_deck', { ...write.arguments, atOrder: 2 })))
      .mockReturnValueOnce(reply(patch(1)))
      .mockReturnValueOnce(reply(patch(2), call('finish_course', { total: 2 })));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
    expect(course.scenes[1]?.actions?.[1]).toMatchObject({ text: 'Changed.' });
  });

  it('matches a rejected patch by scene id after a new page shifts its order', async () => {
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(
        reply(
          call('patch_stage', {
            stageId: 'one',
            ...revision.input,
            ops: [{ op: 'set', path: '/actions/1/text', value: '' }],
          }),
        ),
      )
      .mockReturnValueOnce(reply(write))
      .mockImplementationOnce(() =>
        reply(
          call('patch_stage', {
            stageId: 'one',
            ...revision.input,
            target: '/scenes/' + course.scenes[1]!.id,
          }),
          call('finish_course', { total: 2 }),
        ),
      );
    await expect(run()).resolves.toMatchObject({ total: 2 });
  });

  it.each(['spotlight', 'laser'])('diagnoses a missing %s target only on a draft', async (type) => {
    const cue = { type, elementId: 'private-value' };
    const bad = call('edit_deck', { ...write.arguments, actions: [cue, slide.input.actions[1]] });
    mocks.stream.mockReturnValueOnce(reply(bad, finish)).mockImplementationOnce((_, ctx) => {
      expect(course.scenes).toEqual([]);
      const diagnostic = ctx.messages.at(-1).content[0].text;
      expect(diagnostic).toContain('action-target');
      expect(diagnostic).not.toContain('private-value');
      return reply(write, finish);
    });
    await expect(run()).resolves.toMatchObject({ total: 1 });
    Object.assign(course.scenes[0]!.actions![0]!, cue);
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(mocks.stream).toHaveBeenCalledTimes(2);
  });

  it('bounds repeated misses across reads and patches and keeps other failures fatal', async () => {
    const missing = call('read_stage', { stageId: 'one', path: '/scenes/unknown/actions' });
    const patch = call('patch_stage', {
      stageId: 'one',
      ...revision.input,
      target: '/scenes/missing',
    });
    for (const action of [missing, patch, missing, patch])
      mocks.stream.mockReturnValueOnce(reply(action));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_FAILED' });
    expect(mocks.stream).toHaveBeenCalledTimes(4);
    mocks.stream.mockReturnValueOnce(reply(missing, call('read_stage', { stageId: 'other' })));
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(mocks.stream).toHaveBeenCalledTimes(5);
  });

  it('never repairs an absent target or discloses it in the diagnostic', async () => {
    const bad = call('patch_stage', {
      stageId: 'one',
      ...revision.input,
      target: '/scenes/private-value',
    });
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(reply(bad, finish))
      .mockImplementationOnce((_, context) => {
        const results = context.messages
          .filter((m: { role: string }) => m.role === 'toolResult')
          .slice(-2);
        expect(results.every((r: { isError: boolean }) => r.isError)).toBe(true);
        expect(JSON.stringify(results)).not.toContain('private-value');
        expect(JSON.parse(results[0].content[0].text)).toMatchObject({
          issue: 'scene-not-found',
          written: false,
        });
        const ops = revision.input.ops.map((op) =>
          Object.fromEntries(Object.entries(op).reverse()),
        );
        return reply(call('patch_stage', { stageId: 'one', ...revision.input, ops }), finish);
      });
    await expect(run()).resolves.toMatchObject({ total: 1 });
    mocks.stream.mockReturnValueOnce(
      reply(call('patch_stage', { ...bad.arguments, stageId: 'other' })),
    );
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(mocks.stream).toHaveBeenCalledTimes(4);
  });

  it('rejects a mixed batch before a sibling can write or request a correction', async () => {
    for (const unsafe of [
      call('read_stage', { stageId: 'other' }),
      call('edit_deck', { ...slide.input, actions: [{ type: 'discussion' }] }),
      call('edit_deck', { ...badQuiz.arguments, title: 'https://example.org' }),
      call('patch_stage', {
        stageId: 'one',
        ...revision.input,
        ops: [{ op: 'set', path: '/content/html', value: '<form></form>' }],
      }),
      call('patch_stage', {
        stageId: 'one',
        ...revision.input,
        ops: [
          {
            op: 'set',
            path: '/content/html',
            value: '<p>https://example.org</p>',
          },
        ],
      }),
      call('patch_stage', {
        stageId: 'one',
        ...revision.input,
        ops: [{ op: 'set', path: '/actions/0', value: { type: 'discussion' } }],
      }),
      call('patch_stage', {
        stageId: 'one',
        ...revision.input,
        ops: [{ op: 'set', path: '/content/canvas/elements/0/src', value: 'ast_foreign' }],
      }),
      call('edit_deck', {
        stageId: 'one',
        ...activity.input,
        content: { html: '<p>x < y</p>' },
      }),
    ]) {
      mocks.stream.mockReturnValueOnce(reply(write, badQuiz, unsafe, finish));
      await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
      expect(course.scenes).toEqual([]);
    }
    expect(mocks.stream).toHaveBeenCalledTimes(8);
  });

  it('does not dispatch siblings of an unknown action or downgrade a known denial', async () => {
    const unknown = { type: 'unregistered' };
    const action = (...actions: object[]) => call('edit_deck', { ...write.arguments, actions });
    mocks.stream
      .mockReturnValueOnce(reply(write, action(unknown), finish))
      .mockImplementationOnce(() => {
        expect(course.scenes).toEqual([]);
        return reply(write, finish);
      });
    await expect(run()).resolves.toMatchObject({ total: 1 });
    for (const denied of ['discussion', 'wb_open', 'play_video', 'widget_highlight']) {
      mocks.stream.mockReturnValueOnce(reply(action(unknown, { type: denied }), finish));
      await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
      expect(course.scenes).toHaveLength(1);
    }
  });

  it('bounds repeated authoring errors', async () => {
    for (let i = 0; i < 6; i++) mocks.stream.mockReturnValueOnce(reply(badQuiz));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_FAILED' });
    expect(mocks.stream).toHaveBeenCalledTimes(4);
    expect(course.scenes).toEqual([]);
  });

  it('keeps earlier checkpoints and resets the correction budget after a successful page', async () => {
    for (let atOrder = 1; atOrder <= 4; atOrder++) {
      mocks.stream
        .mockReturnValueOnce(reply(call('edit_deck', { ...badQuiz.arguments, atOrder }), finish))
        .mockReturnValueOnce(reply(call('edit_deck', { ...write.arguments, atOrder })));
    }
    mocks.stream.mockReturnValueOnce(reply(call('finish_course', { total: 4 })));
    await expect(run()).resolves.toMatchObject({ total: 4 });
  });

  it('matches a skipped patch between two inserted pages', async () => {
    const patch = call('patch_stage', { stageId: 'one', ...revision.input });
    const second = call('edit_deck', { ...write.arguments, atOrder: 2 });
    const invalid = call('edit_deck', { ...write.arguments, content: undefined });
    mocks.stream
      .mockReturnValueOnce(reply(invalid, patch, second))
      .mockReturnValueOnce(reply(invalid, patch, second))
      .mockReturnValueOnce(reply(write, patch, second, call('finish_course', { total: 2 })));
    await expect(run()).resolves.toMatchObject({ total: 2 });
  });

  it('does not treat an unrelated write as a corrected read', async () => {
    mocks.stream
      .mockReturnValueOnce(reply(call('read_stage', { stageId: 'one', path: '/scenes/missing' })))
      .mockReturnValueOnce(reply(write, finish));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
  });

  it('matches the effective append position after a correction', async () => {
    const { atOrder: _, ...append } = slide.input;
    mocks.stream
      .mockReturnValueOnce(reply(badQuiz))
      .mockReturnValueOnce(reply(call('edit_deck', { ...append, stageId: 'one' }), finish));
    await expect(run()).resolves.toMatchObject({ total: 1 });
  });

  it('resolves a skipped patch after retrying the insert that changes its page order', async () => {
    const patch = call('patch_stage', { stageId: 'one', ...revision.input });
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(
        reply(call('edit_deck', { ...write.arguments, content: undefined }), patch),
      )
      .mockReturnValueOnce(reply(write, patch, call('finish_course', { total: 2 })));
    await expect(run()).resolves.toMatchObject({ total: 2 });
    expect(course.scenes[0]?.actions?.[1]).toMatchObject({ text: revision.input.ops[0]!.value });
  });

  it('resets the correction budget after progressing past a read miss', async () => {
    for (let atOrder = 1; atOrder <= 4; atOrder++)
      mocks.stream
        .mockReturnValueOnce(reply(call('read_stage', { stageId: 'one', path: '/scenes/missing' })))
        .mockReturnValueOnce(reply(read, call('edit_deck', { ...write.arguments, atOrder })));
    mocks.stream.mockReturnValueOnce(reply(call('finish_course', { total: 4 })));
    await expect(run()).resolves.toMatchObject({ total: 4 });
  });

  it('cannot satisfy a missing target with an unrelated patch', async () => {
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(
        reply(
          call('patch_stage', { ...revision.input, stageId: 'one', target: '/scenes/missing' }),
        ),
      )
      .mockReturnValueOnce(reply(patchText([replacement]), finish));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
  });

  it('keeps distinct skipped inserts pending after a rejected batch', async () => {
    mocks.stream
      .mockReturnValueOnce(
        reply(
          call('edit_deck', { ...write.arguments, content: undefined }),
          call('edit_deck', { ...quiz.input, stageId: 'one' }),
        ),
      )
      .mockReturnValueOnce(reply(write, finish));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
  });

  it('cannot finish on an earlier checkpoint after a rejection', async () => {
    mocks.stream
      .mockReturnValueOnce(reply(write))
      .mockReturnValueOnce(reply(badQuiz, finish))
      .mockReturnValueOnce(reply(finish));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
    expect(course.scenes).toHaveLength(1);
    expect(course.outline).toMatchObject({ generationComplete: false });
  });

  it('does not offer to repair invalid stored pages or an uncertain write', async () => {
    mocks.stream.mockReturnValueOnce(reply(write, finish));
    await run();
    course.scenes[0]!.actions = [{ type: 'speech', id: 'speech', text: '' }];
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(mocks.stream).toHaveBeenCalledOnce();
    course.scenes = [];
    mocks.documents.mockResolvedValueOnce({
      loadDocument: async () => course,
      changeDocument: async () => {
        throw new Error('unknown outcome');
      },
    });
    mocks.stream.mockReturnValueOnce(reply(write, finish));
    await expect(run()).rejects.toThrow('unknown outcome');
    expect(mocks.stream).toHaveBeenCalledTimes(2);
  });

  it('refuses the whole batch before a sibling can write', async () => {
    mocks.stream.mockReturnValueOnce(reply(write, call('read_skill'), finish));
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(course.scenes).toEqual([]);
  });

  it('never promotes a successful model message to course completion', async () => {
    mocks.stream.mockReturnValueOnce(reply({ type: 'text', text: 'Done' }));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
  });

  it('refuses unsupported media on the target before calling the model', async () => {
    course.stage.videoManifest = { opaque: { type: 'video', prompt: 'private' } };
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(course.scenes).toEqual([]);
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('stops before the next model call if the host revokes execution', async () => {
    mocks.authorize
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new CourseTaskError('TASK_FORBIDDEN'));
    mocks.stream.mockReturnValueOnce(reply(read));
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(mocks.stream).toHaveBeenCalledOnce();
  });

  it('cannot finish with missing pages', async () => {
    mocks.stream.mockReturnValueOnce(reply(write, call('finish_course', { total: 2 })));
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_INCOMPLETE' });
    expect(course.outline).toMatchObject({ generationComplete: false });
  });

  it('rejects a revoked grant before commit, including for a batch ending in finish', async () => {
    mocks.authorize.mockImplementation((_meta, db) => {
      if (db === tx && fence.mock.calls.length === 2) throw new CourseTaskError('TASK_FORBIDDEN');
    });
    mocks.stream.mockReturnValueOnce(reply(write, finish));
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(course.scenes).toEqual([]);
  });
});

describe('isolated interactive authoring', () => {
  const html =
    '<!doctype html><html><body><button id="try">Pick</button><script>let n=0; document.querySelector("#try").onclick = () => n++;</script></body></html>';
  const scripted = call('edit_deck', {
    ...activity.input,
    stageId: 'one',
    atOrder: 1,
    content: { html },
    actions: [
      { type: 'speech', text: 'Pick one.' },
      { type: 'widget_highlight', target: '#try' },
    ],
  });
  it('checks inline syntax before insert and patch and saves one local state publisher', async () => {
    mocks.scripted.mockResolvedValue(true);
    mocks.render.mockResolvedValue([]);
    function savedHtml() {
      const content = course.scenes[0]?.content;
      return content?.type === 'interactive' ? content.html : undefined;
    }
    const page = (script: string) =>
      html.replace('<body>', '<body id="experiment">').replace('let n=0;', script);
    const invalid = page('let n=;');
    const valid = page('let n=0;publishState({summary:"Ready",state:{n}});');
    const insert = (html: string) =>
      call('edit_deck', { ...scripted.arguments, content: { html } });
    const patch = (html: string) =>
      call('patch_stage', {
        stageId: meta.stageId,
        target: '/scenes/1',
        intent: 'Update the activity',
        ops: [{ op: 'set', path: '/content/html', value: html }],
      });
    mocks.stream
      .mockReturnValueOnce(reply(insert(invalid), finish))
      .mockImplementationOnce((_model, ctx) => {
        expect(ctx.systemPrompt).toContain('platform supplies publishState');
        expect(ctx.systemPrompt).not.toContain('Repair runtime feedback with patch_stage');
        expect(JSON.stringify(ctx.messages)).toContain('invalid-insert-payload');
        expect(course.scenes).toEqual([]);
        return reply(insert(valid));
      })
      .mockReturnValueOnce(reply(patch(invalid), finish))
      .mockImplementationOnce((_model, ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain('invalid-patch');
        expect(savedHtml()).toContain('data-maic-publisher');
        expect(mocks.render).toHaveBeenCalledOnce();
        return reply(patch(valid.replace('Ready', 'Updated')), finish);
      });
    await expect(run()).resolves.toMatchObject({ total: 1 });
    expect(mocks.render).toHaveBeenCalledTimes(2);
    const saved = savedHtml();
    expect(saved).toContain('Updated');
    expect(saved?.match(/data-maic-publisher/g)).toHaveLength(1);
    expect(saved).not.toContain('/api/');
    expect(mocks.render.mock.calls[1]![0].content.html).toEqual(saved);
  });

  it('refuses even script-free interactive content before dispatching siblings by default', async () => {
    const page = call('edit_deck', {
      stageId: 'one',
      ...activity.input,
      atOrder: 2,
      content: { html: '<p>Hint</p>' },
    });
    mocks.stream.mockReturnValueOnce(reply(write, page, call('finish_course', { total: 2 })));
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(course.scenes).toEqual([]);
    expect(mocks.render).not.toHaveBeenCalled();
  });

  it('rejects script and action capabilities by default', async () => {
    mocks.stream.mockReturnValueOnce(reply(scripted, finish));
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(course.scenes).toEqual([]);
    expect(mocks.render).not.toHaveBeenCalled();
  });
  it('rejects a persisted activity before the first model request on an unprivileged takeover', async () => {
    mocks.scripted.mockResolvedValue(true);
    mocks.render.mockResolvedValue([]);
    mocks.stream.mockReturnValueOnce(reply(scripted, finish));
    await expect(run()).resolves.toMatchObject({ total: 1 });
    mocks.scripted.mockResolvedValue(false);
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(mocks.stream).toHaveBeenCalledOnce();
    expect(course.scenes[0]?.content).toMatchObject({ html });
  });

  it('checks the candidate and returns only a static runtime diagnostic for a broken draft', async () => {
    mocks.scripted.mockResolvedValue(true);
    mocks.render
      .mockResolvedValueOnce([{ phase: 'load', message: 'private render details' }])
      .mockResolvedValue([]);
    mocks.stream
      .mockReturnValueOnce(reply(scripted, finish))
      .mockImplementationOnce((_model, ctx) => {
        expect(course.scenes).toEqual([]);
        expect(JSON.stringify(ctx.messages)).toContain('interactive-runtime');
        expect(JSON.stringify(ctx.messages)).not.toContain('private render details');
        return reply(scripted, finish);
      });
    await expect(run()).resolves.toMatchObject({ total: 1 });
    expect(mocks.render).toHaveBeenCalledTimes(2);
    expect(mocks.render.mock.calls[0]![1]).toEqual({ id: 'one', name: 'Course' });
    expect(course.scenes[0]?.content).toMatchObject({ html });
  });
  it('refuses to write if the isolated renderer fails or permission expires during rendering', async () => {
    mocks.scripted.mockResolvedValue(true);
    mocks.render
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementationOnce(async () => {
        mocks.scripted.mockResolvedValue(false);
        return [];
      });
    for (let attempt = 0; attempt < 2; attempt++) {
      mocks.stream.mockReturnValueOnce(reply(scripted, finish));
      await expect(run()).rejects.toThrow();
      expect(course.scenes).toEqual([]);
    }
    expect(mocks.render).toHaveBeenCalledTimes(2);
  });
  it('preserves a policy refusal before submitting a composed draft for rendering', async () => {
    mocks.scripted.mockResolvedValue(true);
    mocks.render.mockResolvedValue([]);
    mocks.stream.mockReturnValueOnce(reply(scripted)).mockReturnValueOnce(
      reply(
        call('patch_stage', {
          stageId: meta.stageId,
          target: '/scenes/1',
          intent: 'Add a link',
          ops: [
            {
              op: 'str_replace',
              path: '/content/html',
              oldText: 'Pick',
              newText: '<a href="/other">Pick</a>',
            },
          ],
        }),
        finish,
      ),
    );
    await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(mocks.render).toHaveBeenCalledOnce();
    expect(course.scenes[0]?.content).toMatchObject({ html });
  });

  it('keeps script permission confined to interactive HTML', async () => {
    mocks.scripted.mockResolvedValue(true);
    for (const args of [
      { ...scripted.arguments, title: html },
      { ...write.arguments, actions: scripted.arguments.actions },
      { ...scripted.arguments, content: { html, widgetConfig: {} } },
    ]) {
      mocks.stream.mockReturnValueOnce(reply(call('edit_deck', args), finish));
      await expect(run()).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
      expect(course.scenes).toEqual([]);
    }
  });
});
