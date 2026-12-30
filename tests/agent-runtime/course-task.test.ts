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
  stream: vi.fn(),
  createStream: vi.fn(),
  documents: vi.fn(),
  contextWindow: 128_000,
}));
vi.mock('@/lib/server/sessions/course-task-policy', () => ({
  assertCourseTaskAuthorized: mocks.authorize,
  courseTaskMediaAllowed: async () => false,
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
    expect(JSON.stringify(deck.parameters)).not.toMatch(/widgetConfig|widgetType|pbl/);
    expect(deck.parameters.properties.content.description).toContain('html as the only field');
    expect(JSON.stringify(context.messages)).toContain('Lunar gravity');
    expect(JSON.stringify(context.messages)).not.toContain('private metadata');
  });

  it('accepts the shared implicit insert only for a valid page with the assigned stage', async () => {
    const { op: _op, ...page } = write.arguments;
    for (const invalid of [
      { ...page, stageId: 'other' },
      { ...page, stageId: undefined },
      { ...page, content: undefined },
      { ...page, op: 'unknown' },
      { ...page, atOrder: '1' },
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
        content: { html: '<details><summary>Show</summary><img src="/secret"></details>' },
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

  it('rejects an invalid quiz answer through the direct authoring validator', async () => {
    const question = { ...quiz.input.content.questions[0], answer: ['Z'] };
    mocks.stream.mockReturnValueOnce(
      reply(
        call('edit_deck', { stageId: 'one', ...quiz.input, content: { questions: [question] } }),
        finish,
      ),
    );
    await expect(run()).rejects.toMatchObject({ code: 'COURSE_TASK_FAILED' });
    expect(course.scenes).toEqual([]);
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
