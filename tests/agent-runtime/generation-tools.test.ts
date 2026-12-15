import { describe, expect, it, vi } from 'vitest';
import { Value } from 'typebox/value';
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';

import { createAgentCompactionRuntime } from '@/lib/server/agent-runtime/compaction';
import { withCourseGenerationNotice } from '@/lib/server/agent-runtime/course-generation';
import { toModelMessages } from '@/lib/agent/runtime/stream-fn';
import type { CourseDocument, CourseStore } from '@/lib/server/agent-runtime/course-tools';
import { buildDslCourseToolset, DSL_TOOLS_PROMPT } from '@/lib/server/agent-runtime/course-tools';
import {
  buildGenerationTools,
  SLIDE_DESIGN_DESCRIPTION,
  collectUnresolvedMediaPlaceholders,
  filterKnownActions,
} from '@/lib/server/agent-runtime/generation-tools';
import { generateImagePromptBlock } from '@/lib/server/agent-runtime/generate-image';
import {
  createInteractiveRuntimeClient,
  type InteractiveRuntimeClient,
} from '@/lib/server/agent-runtime/interactive-runtime';
import * as proxy from '@/lib/server/proxy-fetch';
import type { Scene } from '@/lib/types/stage';

function slide(id: string, order: number, title = id): Scene {
  return {
    id,
    stageId: 'stage-test',
    order,
    title,
    type: 'slide',
    content: {
      type: 'slide',
      canvas: {
        id: `canvas-${id}`,
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: {
          backgroundColor: '#fff',
          themeColors: ['#2463eb'],
          fontColor: '#111',
          fontName: 'Inter',
        },
        elements: [],
      },
    },
    actions: [],
  } as Scene;
}

function document(scenes: Scene[]): CourseDocument {
  return {
    stage: { id: 'stage-test', name: 'Test', createdAt: 1, updatedAt: 1 },
    scenes,
    outline: {
      outlines: scenes.map((scene) => ({
        id: scene.outlineId ?? scene.id,
        order: scene.order,
        title: scene.title,
        type: scene.type,
        description: `${scene.title} brief`,
        keyPoints: [],
      })),
      createdAt: 1,
      updatedAt: 1,
    },
  } as CourseDocument;
}

function state(initial: CourseDocument | null) {
  let doc = initial ? structuredClone(initial) : null;
  const store = {
    loadDocument: vi.fn(async () => doc),
    putScene: vi.fn(async (_stageId: string, scene: Scene) => {
      if (!doc) throw new Error('missing');
      const index = doc.scenes.findIndex((item) => item.id === scene.id);
      doc.scenes =
        index < 0
          ? [...doc.scenes, scene]
          : doc.scenes.map((item) => (item.id === scene.id ? scene : item));
    }),
    saveDocument: vi.fn(async (next: CourseDocument) => {
      doc = structuredClone(next);
    }),
  } as unknown as CourseStore;
  return { store, get: () => doc };
}

function find(tools: AgentTool<never, never>[], name: string) {
  const tool = tools.find((item) => item.name === name);
  if (!tool) throw new Error(`missing ${name}`);
  return tool;
}

function deps(store: CourseStore, extra: Record<string, unknown> = {}) {
  return {
    store,
    stageAccess: async () => ({ kind: 'owned' as const }),
    sessionId: 'session-a',
    onCheckpoint: vi.fn(),
    synthesizeTts: vi.fn(async () => ({
      available: true,
      changed: false,
      generated: 0,
      skipped: 0,
      failed: [],
    })),
    ...extra,
  };
}

describe('course results visible to the model', () => {
  function caller(store: CourseStore, extra: Record<string, unknown> = {}) {
    const tools = buildDslCourseToolset(
      deps(store, {
        aiCall: async () => JSON.stringify({ elements: [], background: null }),
        generateActions: async () => [],
        ...extra,
      }),
    );
    return async (name: string, args: Record<string, unknown> = {}) => {
      const result = await find(tools, name).execute('call', {
        stageId: 'stage-test',
        ...args,
      } as never);
      const [message] = toModelMessages([
        {
          role: 'toolResult',
          toolName: name,
          toolCallId: 'call',
          timestamp: 1,
          ...result,
          isError: (result as { isError?: boolean }).isError === true,
        },
      ]);
      if (message?.role !== 'tool') throw new Error('Expected tool message');
      const part = message.content[0];
      if (part?.type !== 'tool-result') throw new Error('Expected tool result');
      const output = part.output;
      if (output?.type !== 'text' && output?.type !== 'error-text')
        throw new Error('Expected text');
      return {
        type: output.type,
        text: output.value,
        data: () => JSON.parse(output.value.split('\n').at(-1)!),
      };
    };
  }

  it('re-reads the current page id after a reorder, patches speech and voices only missing lines', async () => {
    const current = state(document([slide('first', 1), slide('second', 2)]));
    const generateActions = vi.fn(async () => [
      { type: 'speech', id: 'hidden-action', text: 'Sunlight' },
    ]);
    const synthesizeTts = vi.fn(async ({ scene }: { scene: Scene }) => {
      const line = scene.actions![0] as { text: string; audioId?: string };
      expect(line.text).toBe('Daylight');
      if (line.audioId)
        return { available: true, changed: false, generated: 0, skipped: 1, failed: [] };
      line.audioId = 'secret-audio';
      return { available: true, changed: true, generated: 1, skipped: 0, failed: [] };
    });
    const call = caller(current.store, { generateActions, synthesizeTts });
    await call('edit_deck', { op: 'reorder', orderedIds: ['second', 'first'] });
    const target = (await call('list_scenes')).data().pages[0];
    const actions = await call('generate_actions', { sceneId: target.id, synthesizeAudio: false });
    expect(actions.data()).toMatchObject({ success: true, scene: target, actionCount: 1 });
    expect(actions.data()).not.toHaveProperty('audio');
    expect(actions.text).not.toMatch(/Sunlight|hidden-action/);
    expect(synthesizeTts).not.toHaveBeenCalled();
    const patch = await call('patch_stage', {
      target: '/scenes/1',
      intent: 'Edit speech',
      ops: [
        { op: 'str_replace', path: '/actions/0/text', oldText: 'Sunlight', newText: 'Daylight' },
      ],
    });
    expect(patch.data()).toMatchObject({ scene: target, appliedOps: 1 });
    expect(patch.text).not.toMatch(/Sunlight|Daylight|hidden-action/);
    const voice = await call('generate_tts', { sceneId: patch.data().scene.id });
    expect(voice.data()).toMatchObject({
      scene: target,
      audio: { total: 1, generated: 1, status: 'complete' },
    });
    expect(voice.text).not.toContain('secret-audio');
    const kept = await call('generate_tts', { sceneId: target.id });
    expect(kept.data().audio).toMatchObject({ generated: 0, skipped: 1 });
    expect(current.get()?.scenes.find((s) => s.id === 'first')?.actions).toEqual([]);
  });

  it.each(['generate_actions', 'generate_tts'])(
    'summarizes partial narration without private action data in %s',
    async (name) => {
      const current = state(document([slide('scene-a', 1)]));
      const call = caller(current.store, {
        generateActions: async () => [{ type: 'speech', id: 'private-line', text: 'private-text' }],
        synthesizeTts: async () => ({
          available: true,
          changed: true,
          generated: 1,
          skipped: 1,
          failed: [{ id: 'private-line', reason: 'RATE_LIMITED', raw: 'private-body' }],
        }),
      });
      const result = await call(name, { order: 1 });
      expect(result.type).toBe('text');
      expect(result.data()).toMatchObject({
        success: true,
        scene: { id: 'scene-a' },
        audio: { total: 3, status: 'partial', generated: 1, skipped: 1, failed: 1 },
      });
      expect(result.text).toContain('RATE_LIMITED');
      expect(result.text).not.toContain('private-');
    },
  );

  it.each([true, false])(
    'separates stored actions from unavailable or failed audio (available=%s)',
    async (available) => {
      const current = state(document([slide('scene-a', 1)]));
      const call = caller(current.store, {
        generateActions: async () => [{ type: 'speech', id: 'line', text: 'Hello' }],
        synthesizeTts: async () => ({
          available,
          changed: false,
          generated: 0,
          skipped: 0,
          failed: available ? [{ id: 'line', reason: 'RATE_LIMITED' }] : [],
        }),
      });
      const actions = await call('generate_actions', { order: 1 });
      expect(actions.data()).toMatchObject({
        success: true,
        audio: { total: 1, status: available ? 'failed' : 'unavailable' },
      });
      const tts = await call('generate_tts', { order: 1 });
      expect(tts.type).toBe('error-text');
      expect(tts.data()).toMatchObject({
        success: false,
        scene: { id: 'scene-a' },
        audio: { total: 1 },
        error: { code: available ? 'narration-failed' : 'unavailable' },
      });
    },
  );

  it('identifies the failed edit and leaves the entire batch unapplied', async () => {
    const page = slide('scene-a', 1);
    page.actions = [{ id: 'line', type: 'speech', text: 'Blue light' }] as Scene['actions'];
    const current = state(document([page]));
    const result = await caller(current.store)('patch_stage', {
      intent: 'Change color',
      target: '/scenes/scene-a',
      ops: [
        { op: 'set', path: '/actions/0/text', value: 'Red light' },
        { op: 'str_replace', path: '/actions/0/text', oldText: 'Orange', newText: 'Yellow' },
      ],
    });
    expect(result.type).toBe('error-text');
    expect(result.data()).toMatchObject({
      scene: { id: 'scene-a' },
      success: false,
      error: {
        code: 'anchor-not-found',
        failedOp: 2,
        path: '/actions/0/text',
        suggestedAction: expect.stringContaining('read_stage'),
      },
    });
    expect(current.store.putScene).not.toHaveBeenCalled();
    expect(current.get()?.scenes[0]).toEqual(page);
  });

  it('does not expose a storage exception or repeat an uncertain patch', async () => {
    const current = state(document([slide('scene-a', 1)]));
    vi.mocked(current.store.putScene).mockRejectedValueOnce(new Error('private-database-host'));
    const result = await caller(current.store)('patch_stage', {
      target: '/scenes/1',
      intent: 'Clear',
      ops: [{ op: 'set', path: '/actions', value: [] }],
    });
    expect(result.type).toBe('error-text');
    expect(result.text).not.toContain('private-database-host');
    expect(result.data().error.code).toBe('write-unconfirmed');
    expect(current.store.putScene).toHaveBeenCalledTimes(1);
  });

  it('pages long inventories without losing ids or mistaking the page number for an offset', async () => {
    const pages = Array.from({ length: 103 }, (_, i) => slide('scene-' + i, i + 1));
    const call = caller(state(document(pages)).store);
    const first = (await call('list_scenes')).data();
    expect(first).toMatchObject({ pageCount: 103, nextOffset: 50 });
    expect(first.pages).toHaveLength(50);
    const second = (await call('list_scenes', { offset: first.nextOffset })).data();
    const last = (await call('list_scenes', { offset: second.nextOffset })).data();
    expect(last).not.toHaveProperty('nextOffset');
    expect([...first.pages, ...second.pages, ...last.pages].map((p) => p.id)).toEqual(
      pages.map((p) => p.id),
    );
    const reordered = (
      await call('edit_deck', { op: 'reorder', orderedIds: ['scene-102'] })
    ).data();
    expect(reordered.pages).toHaveLength(50);
    expect(reordered.pages[0].id).toBe('scene-102');
    expect(reordered.nextOffset).toBe(50);
  });

  it('can refresh scene ids through list_scenes after lossy compaction without changing the stored history', async () => {
    const current = state(document([slide('scene-new', 1)]));
    const call = caller(current.store);
    const runtime = createAgentCompactionRuntime({
      streamFn: vi.fn(() => {
        throw new Error('Unexpected model request');
      }),
      contextWindow: 2000,
      settings: { enabled: true, reserveTokens: 400, keepRecentTokens: 500 },
    });
    const history: AgentMessage[] = [
      { role: 'user', content: 'Update narration', timestamp: 1 },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'old',
            name: 'list_scenes',
            arguments: { stageId: 'stage-test' },
          },
        ],
        stopReason: 'toolUse',
        api: 'test',
        provider: 'test',
        model: 'test',
        timestamp: 1,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      {
        role: 'toolResult',
        toolName: 'list_scenes',
        toolCallId: 'old',
        timestamp: 2,
        isError: false,
        content: [{ type: 'text', text: 'scene-old'.repeat(4000) }],
        details: { pages: [{ id: 'scene-old' }] },
      },
    ];
    const snapshot = structuredClone(history);
    try {
      const compressed = await runtime.transformContext(history);
      expect(JSON.stringify(compressed)).toContain('Oversized historical content omitted');
      expect(JSON.stringify(compressed)).not.toContain('scene-old');
      expect(history).toEqual(snapshot);
      const fresh = await call('list_scenes');
      const [page] = fresh.data().pages;
      expect(page.id).toBe('scene-new');
      const voice = await call('generate_tts', { sceneId: page.id });
      expect(voice.data()).toMatchObject({ scene: page, audio: { status: 'no-speech', total: 0 } });
    } finally {
      runtime.dispose();
    }
  });

  it('lists every id in persisted order, including duplicate positions, without exposing page contents', async () => {
    const current = state(
      document([slide('b', 2, 'Second'), slide('a', 1, 'First'), slide('c', 2, 'Third')]),
    );
    const response = await caller(current.store)('list_scenes');
    expect(response.data()).toEqual({
      success: true,
      operation: 'list_scenes',
      pageCount: 3,
      pages: [
        { id: 'a', order: 1, title: 'First', type: 'slide' },
        { id: 'b', order: 2, title: 'Second', type: 'slide' },
        { id: 'c', order: 2, title: 'Third', type: 'slide' },
      ],
    });
    expect(current.get()?.scenes[0]?.id).toBe('b');
  });

  it('retains the read-only notice and scene ids while a course is generating', async () => {
    const current = state(document([slide('a', 1, 'Intro')]));
    const tools = withCourseGenerationNotice(
      buildDslCourseToolset(deps(current.store)) as unknown as AgentTool[],
      async () =>
        new Map([
          ['stage-test', { state: 'generating' as const, scenesCompleted: 1, scenesTotal: 3 }],
        ]),
    );
    const list = tools.find((t) => t.name === 'list_scenes')!;
    const result = await list.execute('list', { stageId: 'stage-test' });
    const first = result.content[0];
    if (first?.type !== 'text') throw new Error('Expected generation notice');
    expect(first.text).toContain('read-only');
    expect(JSON.parse(first.text.split('\n').at(-1)!)).toMatchObject({
      pages: [{ id: 'a', order: 1 }],
    });
    expect(result.details).toMatchObject({ generation: { generating: true }, pageCount: 1 });
  });

  it('distinguishes an empty course from unavailable or foreign documents', async () => {
    const empty = await caller(state(document([])).store)('list_scenes');
    expect(empty.data()).toMatchObject({ success: true, pageCount: 0, pages: [] });
    const unavailable = await caller(state(null).store)('list_scenes');
    expect(unavailable.type).toBe('error-text');
    const foreign = state(document([slide('private-id', 1)]));
    const denied = await caller(foreign.store, { stageAccess: async () => ({ kind: 'foreign' }) })(
      'list_scenes',
    );
    expect(denied.type).toBe('error-text');
    expect(denied.text).not.toContain('private-id');
    expect(foreign.store.loadDocument).not.toHaveBeenCalled();
  });

  it('can perform every deck edit using only ids returned through the model adapter', async () => {
    const current = state(document([]));
    const call = caller(current.store);
    const generated = await call('generate_scene', {
      order: 1,
      title: 'Light',
      type: 'slide',
      brief: 'Explain light',
    });
    const first = generated.data().scene;
    expect(generated.data()).toMatchObject({
      success: true,
      operation: 'generate_scene',
      scene: { id: current.get()?.scenes[0]?.id, order: 1, title: 'Light', type: 'slide' },
      actionCount: 0,
      pendingMedia: 0,
    });
    const inserted = await call('edit_deck', {
      op: 'insert',
      atOrder: 9,
      title: 'Practice',
      type: 'quiz',
    });
    const second = inserted.data().scene;
    expect(second).toEqual({
      id: current.get()?.scenes[1]?.id,
      order: 2,
      title: 'Practice',
      type: 'quiz',
    });
    const renamed = await call('edit_deck', { op: 'retitle', sceneId: second.id, title: ' Quiz ' });
    expect(renamed.data()).toMatchObject({ op: 'retitle', scene: { ...second, title: 'Quiz' } });
    const reordered = await call('edit_deck', { op: 'reorder', orderedIds: [second.id, first.id] });
    expect(reordered.data().pages).toEqual([
      { ...second, title: 'Quiz', order: 1 },
      { ...first, order: 2 },
    ]);
    const removed = await call('edit_deck', {
      op: 'delete',
      sceneId: reordered.data().pages[0].id,
    });
    expect(removed.data()).toEqual({
      success: true,
      operation: 'edit_deck',
      op: 'delete',
      deletedId: second.id,
      pageCount: 1,
    });
    expect((await call('list_scenes')).data().pages).toEqual([first]);
  });

  it('refuses stale edits and never reports an incomplete reorder as successful', async () => {
    const current = state(document([slide('a', 1), slide('b', 2)]));
    const call = caller(current.store);
    for (const edit of [
      { op: 'reorder', orderedIds: ['b', 'missing'] },
      { op: 'reorder', orderedIds: ['b', 'b'] },
      { op: 'delete', sceneId: 'missing' },
      { op: 'retitle', sceneId: 'missing', title: 'Test' },
    ]) {
      const response = await call('edit_deck', edit);
      expect(response.type).toBe('error-text');
      expect(response.data()).toMatchObject({ success: false, operation: 'edit_deck' });
      expect(response.text).toContain('list_scenes');
    }
    expect(current.store.saveDocument).not.toHaveBeenCalled();
    const partial = await call('edit_deck', { op: 'reorder', orderedIds: ['b'] });
    expect(partial.data().pages.map((page: Scene) => page.id)).toEqual(['b', 'a']);
  });

  it('keeps long multiline titles inside the bounded data field and persists the full title', async () => {
    const current = state(document([]));
    const title = 'Intro"\n' + '🌤'.repeat(120) + 'PRIVATE_TAIL';
    const response = await caller(current.store)('edit_deck', {
      op: 'insert',
      title,
      type: 'slide',
    });
    expect(response.data().scene.titleTruncated).toBe(true);
    expect(response.text).not.toContain('PRIVATE_TAIL');
    expect(response.text.split('\n')).toHaveLength(2);
    expect(current.get()?.scenes[0]?.title).toBe(title);
  });

  it('does not report a saved page when the readback cannot confirm the write', async () => {
    const current = state(document([]));
    vi.mocked(current.store.putScene).mockResolvedValueOnce(undefined);
    const response = await caller(current.store)('generate_scene', {
      order: 1,
      title: 'Light',
      type: 'slide',
      brief: 'Explain light',
    });
    expect(response.type).toBe('error-text');
    expect(response.data()).toMatchObject({ success: false, error: { code: 'write-unconfirmed' } });
    expect(current.store.putScene).toHaveBeenCalledTimes(1);
  });
});

describe('generation and deck tools', () => {
  it('checks the candidate interactive page and feeds bounded errors back to the author', async () => {
    const current = state(document([]));
    const html = '<!doctype html><html><body><script>missing()</script></body></html>';
    const actions = [{ id: 'reveal', type: 'widget_reveal', target: '#part' }];
    const checkInteractiveRuntime = vi.fn<InteractiveRuntimeClient>(async () => {
      return [
        { phase: 'load', message: 'ReferenceError: missing is not defined' },
        { phase: 'load', message: 'ReferenceError: missing is not defined' },
        { phase: 'action', actionIndex: 0, actionType: 'REVEAL_ELEMENT', message: 'x'.repeat(500) },
        { phase: 'load', message: 'Third failure' },
        { phase: 'load', message: 'Fourth failure' },
        { phase: 'load', message: 'Fifth failure' },
      ];
    });
    const generate = find(
      buildGenerationTools(
        deps(current.store, {
          aiCall: vi.fn(async () => html),
          generateActions: vi.fn(async () => actions),
          checkInteractiveRuntime,
        }),
      ),
      'generate_scene',
    );
    const response = await generate.execute('runtime', {
      stageId: 'stage-test',
      order: 1,
      title: 'Widget',
      type: 'interactive',
      brief: 'Explore a widget',
    } as never);

    expect(checkInteractiveRuntime).toHaveBeenCalledOnce();
    const persisted = current.get()?.scenes[0];
    expect(persisted).toMatchObject({
      content: { html: expect.stringContaining('<script>missing()</script>') },
      actions,
    });
    expect(checkInteractiveRuntime).toHaveBeenCalledWith(
      persisted,
      expect.objectContaining({ id: 'stage-test' }),
      expect.any(AbortSignal),
    );
    expect(response).not.toHaveProperty('isError');
    const output = response.content[0];
    expect(output?.type).toBe('text');
    const text = output?.type === 'text' ? output.text : '';
    expect(text).toContain('persisted.');
    expect(text).toContain('Fix it with patch_stage');
    expect(text.match(/ReferenceError/g)).toHaveLength(1);
    expect(text).toContain(`actions[0] (REVEAL_ELEMENT) "${'x'.repeat(177)}..."`);
    expect(text).not.toContain('Fifth failure');
  });

  it.each([
    { outcome: 'pass', reply: () => Response.json({ errors: [] }), feedback: '' },
    {
      outcome: 'runtime error',
      reply: () =>
        Response.json({ errors: [{ phase: 'load', message: 'ReferenceError: missing' }] }),
      feedback: 'ReferenceError: missing',
    },
    {
      outcome: 'HTTP 422',
      reply: () =>
        Response.json({ error: 'Interactive HTML exceeds the DOM limit' }, { status: 422 }),
      feedback: 'Interactive HTML exceeds the DOM limit',
    },
    { outcome: 'timeout', feedback: 'Interactive page runtime was not checked.' },
  ])(
    'waits for the interactive check before writing and checkpointing on $outcome',
    async ({ reply, feedback }) => {
      vi.stubEnv('RENDER_SERVICE_URL', 'https://render.example');
      const fetch = vi.spyOn(proxy, 'proxyFetch');
      try {
        const current = state(document([]));
        const putScene = vi.mocked(current.store.putScene);
        const onCheckpoint = vi.fn();
        const tools = buildDslCourseToolset(
          deps(current.store, {
            aiCall: async () => '<!doctype html><html><body>Initial widget</body></html>',
            generateActions: async () => [],
            checkInteractiveRuntime: createInteractiveRuntimeClient('owner'),
            onCheckpoint,
          }),
        );
        const generate = find(tools, 'generate_scene');
        const patch = find(tools, 'patch_stage');

        async function verifyWrite(startTool: () => ReturnType<typeof generate.execute>) {
          const started = Promise.withResolvers<void>();
          const check = Promise.withResolvers<Response>();
          fetch.mockImplementationOnce(() => {
            started.resolve();
            return check.promise;
          });
          putScene.mockClear();
          onCheckpoint.mockClear();
          const pending = startTool();
          await started.promise;
          expect(putScene).not.toHaveBeenCalled();
          expect(onCheckpoint).not.toHaveBeenCalled();

          if (reply) check.resolve(reply());
          else check.reject(new DOMException('Deadline expired', 'TimeoutError'));
          const output = await pending;
          expect(output).not.toHaveProperty('isError');
          expect(putScene).toHaveBeenCalledOnce();
          expect(onCheckpoint).toHaveBeenCalledOnce();
          expect(onCheckpoint).toHaveBeenCalledAfter(putScene);
          const text = (output.content[0] as { text: string }).text;
          if (feedback) expect(text).toContain(feedback);
          else expect(text).not.toMatch(/runtime|patch_stage/);
        }

        await verifyWrite(() =>
          generate.execute('generate', {
            stageId: 'stage-test',
            order: 1,
            title: 'Widget',
            type: 'interactive',
            brief: 'Explore a widget',
          } as never),
        );

        const scene = current.get()!.scenes[0]!;
        const editedHtml = '<!doctype html><html><body>Edited widget</body></html>';
        await verifyWrite(() =>
          patch.execute('patch', {
            stageId: 'stage-test',
            target: `/scenes/${scene.id}`,
            intent: 'Edit the widget',
            ops: [{ op: 'set', path: '/content/html', value: editedHtml }],
          } as never),
        );
        expect(current.get()?.scenes[0]?.content).toMatchObject({ html: editedHtml });
      } finally {
        fetch.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it('reports active-skill diagnostics against the persisted stage after generation', async () => {
    const current = state(document([]));
    const onCheckpoint = vi.fn();
    let calls = 0;
    const generate = find(
      buildGenerationTools(
        deps(current.store, {
          onCheckpoint,
          getActiveSkill: () => ({
            id: 'workshop-style',
            name: 'workshop-style',
            description: 'Workshop',
            content: '# Workshop',
            filePath: '/skills/workshop-style/SKILL.md',
            constraints: { sceneCount: { min: 2 } },
            source: 'builtin',
          }),
          aiCall: vi.fn(async () => {
            calls += 1;
            return calls === 1
              ? JSON.stringify([{ id: 'q1', type: 'short_answer', question: 'Try it?' }])
              : JSON.stringify([{ type: 'text', content: 'Narration' }]);
          }),
        }),
      ),
      'generate_scene',
    );
    const response = await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Practice',
      type: 'quiz',
      brief: 'Try the idea',
    } as never);
    expect((response.content[0] as { text?: string } | undefined)?.text).toContain(
      'SKILL CONSTRAINT CHECK',
    );
    expect(response.details).toMatchObject({
      skill: 'workshop-style',
      skillViolations: ['1 scenes, the skill requires at least 2'],
    });
    expect(onCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({ skill: 'workshop-style', skillViolations: expect.any(Array) }),
    );
  });

  it('keeps an earlier page after a later page generation crashes', async () => {
    const current = state(document([]));
    let contentCalls = 0;
    const aiCall = vi.fn(async () => {
      contentCalls += 1;
      if (contentCalls === 1)
        return JSON.stringify([{ id: 'q1', type: 'short_answer', question: 'First?' }]);
      if (contentCalls === 2) return JSON.stringify([{ type: 'text', content: 'First narration' }]);
      throw new Error('mid-generation failure');
    });
    const tools = buildGenerationTools(deps(current.store, { aiCall }));
    const generate = find(tools, 'generate_scene');
    await generate.execute('first', {
      stageId: 'stage-test',
      order: 1,
      title: 'First',
      type: 'quiz',
      brief: 'First brief',
    } as never);
    await expect(
      generate.execute('second', {
        stageId: 'stage-test',
        order: 2,
        title: 'Second',
        type: 'quiz',
        brief: 'Second brief',
      } as never),
    ).rejects.toThrow('mid-generation failure');
    expect(current.get()?.scenes.map(({ order, title }) => ({ order, title }))).toEqual([
      { order: 1, title: 'First' },
    ]);
  });

  it.each([
    ['slide', 'SLIDE_RAW_SENTINEL', undefined],
    ['quiz', 'QUIZ_RAW_SENTINEL', undefined],
    ['interactive', 'INTERACTIVE_RAW_SENTINEL', { widgetType: 'diagram' }],
  ] as const)(
    'preserves malformed %s generation failures without writing raw model output',
    async (type, rawResponse, interactive) => {
      const existing = slide('existing', 1, 'Existing');
      const current = state(document([existing]));
      const onCheckpoint = vi.fn();
      const generateActions = vi.fn();
      const generate = find(
        buildGenerationTools(
          deps(current.store, {
            onCheckpoint,
            generateActions,
            aiCall: vi.fn(async () => rawResponse),
          }),
        ),
        'generate_scene',
      );
      const before = structuredClone(current.get());
      const originalLogFormat = process.env.LOG_FORMAT;
      const originalLogLevel = process.env.LOG_LEVEL;
      process.env.LOG_FORMAT = 'json';
      process.env.LOG_LEVEL = 'warn';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        const response = await generate.execute('call', {
          stageId: 'stage-test',
          order: 1,
          title: '  Replacement  ',
          type,
          brief: 'A replacement page',
          ...(interactive ?? {}),
        } as never);

        const toolResult = response as { isError?: boolean; details: Record<string, unknown> };
        expect(toolResult.isError).toBe(true);
        expect((response.content[0] as { text: string }).text).toBe(
          'The model response could not be parsed into page content; nothing was written.',
        );
        expect(toolResult.details).toEqual({
          error: 'invalid-model-output',
          order: 1,
          title: 'Replacement',
          type,
          sceneId: 'existing',
        });
        expect(JSON.stringify(response)).not.toContain(rawResponse);
        expect(current.get()).toEqual(before);
        expect(current.store.putScene).not.toHaveBeenCalled();
        expect(current.store.saveDocument).not.toHaveBeenCalled();
        expect(generateActions).not.toHaveBeenCalled();
        expect(onCheckpoint).not.toHaveBeenCalled();

        expect(warn).toHaveBeenCalledTimes(1);
        const warning = JSON.parse(String(warn.mock.calls[0][0]));
        expect(warning).toMatchObject({ level: 'WARN', tag: 'AgentGenerationTools' });
        expect(JSON.parse(warning.message)).toEqual({
          error: 'invalid-model-output',
          stageId: 'stage-test',
          order: 1,
          title: 'Replacement',
          type,
          sceneId: 'existing',
        });
        expect(JSON.stringify(warn.mock.calls)).not.toContain(rawResponse);
      } finally {
        warn.mockRestore();
        if (originalLogFormat === undefined) delete process.env.LOG_FORMAT;
        else process.env.LOG_FORMAT = originalLogFormat;
        if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
        else process.env.LOG_LEVEL = originalLogLevel;
      }
    },
  );

  it('refuses destructive PBL type changes and unresolved generation media', async () => {
    const pbl = slide('project', 1, 'Project') as Scene;
    pbl.type = 'pbl';
    pbl.content = { type: 'pbl', projectV2: { id: 'project' } } as never;
    const current = state(document([pbl]));
    const generate = find(buildGenerationTools(deps(current.store)), 'generate_scene');
    const typeChange = await generate.execute('type-change', {
      stageId: 'stage-test',
      order: 1,
      title: 'Replacement',
      type: 'slide',
      brief: 'Replace the project',
    } as never);
    expect(typeChange).toMatchObject({ isError: true, details: { blocked: 'pbl-type-change' } });
    const badMedia = await generate.execute('bad-media', {
      stageId: 'stage-test',
      order: 2,
      title: 'Media',
      type: 'slide',
      brief: 'Use media',
      media: [{ src: 'image:pending', description: 'Pending image' }],
    } as never);
    expect(badMedia).toMatchObject({ isError: true, details: { error: 'media-placeholder-src' } });
    const dataUrlMedia = await generate.execute('data-url-media', {
      stageId: 'stage-test',
      order: 2,
      title: 'Media',
      type: 'slide',
      brief: 'Use media',
      media: [{ src: 'data:image/png;base64,AAAA', description: 'Inline image' }],
    } as never);
    expect(dataUrlMedia).toMatchObject({ isError: true, details: { error: 'invalid-media-src' } });
    expect(current.get()?.scenes).toHaveLength(1);
  });

  it('accepts the stored-asset id generate_image returns and writes it onto the element', async () => {
    // The documented flow is generate_image -> generate_scene.media, and
    // generate_image returns an allocated id now that it stores its bytes in
    // the pool (#1522). The id has to survive both the media gate and the
    // image-id resolution, and land on the element exactly as issued.
    const current = state(document([]));
    let calls = 0;
    const generate = find(
      buildGenerationTools(
        deps(current.store, {
          aiCall: vi.fn(async () => {
            calls += 1;
            return calls === 1
              ? JSON.stringify({
                  elements: [
                    {
                      id: 'image-1',
                      type: 'image',
                      src: 'img_1',
                      left: 0,
                      top: 0,
                      width: 400,
                      height: 225,
                    },
                  ],
                })
              : JSON.stringify([{ type: 'text', content: 'Narration' }]);
          }),
        }),
      ),
      'generate_scene',
    );

    const response = await generate.execute('pool-media', {
      stageId: 'stage-test',
      order: 1,
      title: 'Media',
      type: 'slide',
      brief: 'Use the generated image',
      media: [{ src: 'ast_generated_1', description: 'A microscope', width: 400, height: 225 }],
    } as never);

    expect(response).not.toMatchObject({ isError: true });
    const scene = current.get()?.scenes[0];
    const elements = (scene?.content as { canvas: { elements: { src?: string }[] } }).canvas
      .elements;
    expect(elements[0]?.src).toBe('ast_generated_1');
  });

  it('passes widgetType and widgetOutline through to interactive generation', async () => {
    const current = state(document([]));
    const prompts: string[] = [];
    let calls = 0;
    const aiCall = vi.fn(async (_system: string, user: string) => {
      calls += 1;
      prompts.push(user);
      return calls === 1
        ? '<!DOCTYPE html><html><body><div id="water-cycle"></div></body></html>'
        : '[]';
    });
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    const response = await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Water Cycle',
      type: 'interactive',
      brief: 'Show how the water cycle works',
      widgetType: 'diagram',
      widgetOutline: { concept: 'Water cycle', diagramType: 'mindmap' },
    } as never);
    expect(response).not.toMatchObject({ isError: true });
    const scene = current.get()?.scenes[0];
    expect(scene).toMatchObject({ type: 'interactive' });
    expect(scene?.content).toMatchObject({ widgetType: 'diagram' });
    expect(prompts[0]).toContain('mindmap');
  });

  it('falls back to a simulation widget when interactive generation omits widgetType', async () => {
    const current = state(document([]));
    let calls = 0;
    const aiCall = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? '<!DOCTYPE html><html><body><div id="energy-slider"></div></body></html>'
        : '[]';
    });
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    const response = await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Energy',
      type: 'interactive',
      brief: 'Explore energy transfer',
    } as never);
    expect(response).not.toMatchObject({ isError: true });
    expect(current.get()?.scenes[0]?.content).toMatchObject({ widgetType: 'simulation' });
  });

  it('persists a slide when a tool call fills both empty widget defaults', async () => {
    const current = state(document([]));
    const generate = find(
      buildGenerationTools(
        deps(current.store, {
          aiCall: async () => JSON.stringify({ elements: [], background: null }),
          generateActions: async () => [],
        }),
      ),
      'generate_scene',
    );
    const response = await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Digestión',
      type: 'slide',
      brief: 'Explain digestion',
      widgetType: 'simulation',
      widgetOutline: {},
      design: 'White background',
      media: [],
      instruction: '',
    } as never);
    expect(response).not.toMatchObject({ isError: true });
    expect(current.get()?.scenes).toHaveLength(1);
    expect(current.get()?.scenes[0]).toMatchObject({ type: 'slide', content: { type: 'slide' } });
    expect(current.get()?.scenes[0].content).not.toHaveProperty('widgetType');
  });

  it.each([
    { widgetType: 'simulation', widgetOutline: { concept: 'Water' } },
    { widgetType: 'diagram', widgetOutline: {} },
    { widgetType: 'simulation', widgetOutline: [] },
  ])('still rejects explicit or malformed slide widgets %j', async (widget) => {
    const current = state(document([]));
    const generate = find(buildGenerationTools(deps(current.store)), 'generate_scene');
    expect(
      await generate.execute('call', {
        stageId: 'stage-test',
        order: 1,
        title: 'Slide',
        type: 'slide',
        brief: 'A plain slide',
        ...widget,
      } as never),
    ).toMatchObject({ isError: true, details: { error: 'widget-requires-interactive' } });
    expect(current.get()?.scenes).toHaveLength(0);
  });

  it('accepts empty defaults on a quiz without adding a widget or a design', async () => {
    const current = state(document([]));
    const generate = find(
      buildGenerationTools(
        deps(current.store, {
          aiCall: async () =>
            JSON.stringify([{ id: 'q1', type: 'short_answer', question: 'Why?' }]),
          generateActions: async () => [],
        }),
      ),
      'generate_scene',
    );
    const result = await generate.execute('quiz', {
      stageId: 'stage-test',
      order: 1,
      title: 'Quiz',
      type: 'quiz',
      brief: 'Explain the sky',
      widgetType: 'simulation',
      widgetOutline: {},
      design: '',
    } as never);
    expect(result).not.toMatchObject({ isError: true });
    expect(current.get()?.scenes[0]?.content).toMatchObject({
      type: 'quiz',
      questions: [{ question: 'Why?' }],
    });
  });

  it.each(['  ', 'n/a', ' N/A '])(
    'ignores the interactive design placeholder %j',
    async (design) => {
      const current = state(document([]));
      const generateActions = vi.fn(async () => []);
      const generate = find(
        buildGenerationTools(
          deps(current.store, {
            aiCall: async () => '<!doctype html><html><body>Simulation</body></html>',
            generateActions,
          }),
        ),
        'generate_scene',
      );
      const result = await generate.execute('interactive', {
        stageId: 'stage-test',
        order: 1,
        title: 'Light',
        type: 'interactive',
        brief: 'Scatter light',
        widgetType: 'simulation',
        widgetOutline: {},
        design,
      } as never);
      expect(result).not.toMatchObject({ isError: true });
      expect(current.get()?.scenes[0]?.type).toBe('interactive');
      expect(generateActions).toHaveBeenCalledWith(
        expect.objectContaining({ widgetType: 'simulation', widgetOutline: { concept: 'Light' } }),
        expect.anything(),
        expect.any(Function),
        expect.anything(),
      );
    },
  );

  it.each([
    { type: 'slide', widgetType: 'game', widgetOutline: {} },
    { type: 'quiz', widgetType: 'simulation', widgetOutline: { concept: 'Gravity' } },
  ])('keeps rejecting incompatible widget settings for $type', async (fields) => {
    const current = state(document([]));
    const aiCall = vi.fn();
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    const result = await generate.execute('invalid-widget', {
      stageId: 'stage-test',
      order: 1,
      title: 'Light',
      brief: 'Scatter light',
      ...fields,
    } as never);
    expect(result).toMatchObject({
      isError: true,
      details: { error: 'widget-requires-interactive' },
    });
    expect(aiCall).not.toHaveBeenCalled();
    expect(current.store.putScene).not.toHaveBeenCalled();
  });

  it('rejects widgetType on non-interactive pages without writing anything', async () => {
    const current = state(document([]));
    const generate = find(buildGenerationTools(deps(current.store)), 'generate_scene');
    const response = await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Slide',
      type: 'slide',
      brief: 'A plain slide',
      widgetType: 'diagram',
    } as never);
    expect(response).toMatchObject({
      isError: true,
      details: { error: 'widget-requires-interactive' },
    });
    expect(current.get()?.scenes).toHaveLength(0);
  });

  it('rejects malformed widgetOutline values without writing anything', async () => {
    const current = state(document([]));
    const generate = find(buildGenerationTools(deps(current.store)), 'generate_scene');
    const base = {
      stageId: 'stage-test',
      order: 1,
      title: 'Slide',
      brief: 'A plain slide',
    };
    const nullOutline = await generate.execute('null-outline', {
      ...base,
      type: 'interactive',
      widgetType: 'diagram',
      widgetOutline: null,
    } as never);
    expect(nullOutline).toMatchObject({
      isError: true,
      details: { error: 'invalid-widget-outline' },
    });
    const stringOutline = await generate.execute('string-outline', {
      ...base,
      type: 'interactive',
      widgetOutline: 'mindmap',
    } as never);
    expect(stringOutline).toMatchObject({
      isError: true,
      details: { error: 'invalid-widget-outline' },
    });
    const wrongType = await generate.execute('wrong-type', {
      ...base,
      type: 'slide',
      widgetOutline: null,
    } as never);
    expect(wrongType).toMatchObject({
      isError: true,
      details: { error: 'widget-requires-interactive' },
    });
    expect(current.get()?.scenes).toHaveLength(0);
  });

  it('mirrors the generator defaults when only one widget field is provided', async () => {
    const current = state(document([]));
    const prompts: string[] = [];
    let calls = 0;
    const aiCall = vi.fn(async (_system: string, user: string) => {
      calls += 1;
      prompts.push(user);
      return calls % 2 === 1
        ? '<!DOCTYPE html><html><body><div id="widget"></div></body></html>'
        : '[]';
    });
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    // Bare widgetType: the handler must supply widgetOutline { concept: title },
    // otherwise generateWidgetContent returns null.
    const typeOnly = await generate.execute('type-only', {
      stageId: 'stage-test',
      order: 1,
      title: 'Gravity Playground',
      type: 'interactive',
      brief: 'Play with gravity',
      widgetType: 'simulation',
    } as never);
    expect(typeOnly).not.toMatchObject({ isError: true });
    expect(current.get()?.scenes[0]?.content).toMatchObject({ widgetType: 'simulation' });
    expect(prompts[0]).toContain('Gravity Playground');
    // Bare widgetOutline: widgetType defaults to simulation and keeps the outline.
    const outlineOnly = await generate.execute('outline-only', {
      stageId: 'stage-test',
      order: 2,
      title: 'Entropy',
      type: 'interactive',
      brief: 'Explore entropy',
      widgetOutline: { concept: 'Entropy of mixing' },
    } as never);
    expect(outlineOnly).not.toMatchObject({ isError: true });
    expect(current.get()?.scenes[1]?.content).toMatchObject({ widgetType: 'simulation' });
    expect(prompts[2]).toContain('Entropy of mixing');
  });

  it('declares design as an optional slide-only look brief, apart from the content fields', () => {
    const generate = find(buildGenerationTools(deps(state(document([])).store)), 'generate_scene');
    const schema = generate.parameters as unknown as {
      required?: string[];
      properties: Record<string, { type?: string; description?: string }>;
    };
    expect(schema.required ?? []).not.toContain('design');
    expect(schema.properties.design).toMatchObject({
      type: 'string',
      description: SLIDE_DESIGN_DESCRIPTION,
    });
    const design = schema.properties.design.description ?? '';
    expect(design).toMatch(/^Slide pages only/);
    for (const part of ['at a glance', 'visual style', 'palette', 'layout', 'proportions']) {
      expect(design).toContain(part);
    }
    expect(design).toContain('never written onto the page');
    // Content stays in brief/materialFacts, and both say the look goes elsewhere.
    expect(schema.properties.brief.description).toContain('content intent only');
    expect(schema.properties.brief.description).toContain('design');
    expect(schema.properties.materialFacts.description).toContain('style and layout go in design');
    expect(generate.description).toContain('design says how it looks');
    const base = { stageId: 'stage-test', order: 1, title: 'T', type: 'slide', brief: 'B' };
    expect(Value.Check(generate.parameters, { ...base, design: 'Navy title band' })).toBe(true);
    expect(Value.Check(generate.parameters, { ...base, design: 42 })).toBe(false);
  });

  it('threads a slide design into the content prompt as its own section', async () => {
    const current = state(document([]));
    const users: string[] = [];
    let calls = 0;
    const aiCall = vi.fn(async (_system: string, user: string) => {
      calls += 1;
      users.push(user);
      return calls === 1 ? JSON.stringify({ elements: [], background: null }) : '[]';
    });
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    const response = await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Special angles',
      type: 'slide',
      brief: 'Find the trig values of the special angles at a glance',
      materialFacts: ['sin 30 = 1/2'],
      design: '  DESIGN-SENTINEL: white page, navy title band, table left 60%  ',
    } as never);
    expect(response).not.toMatchObject({ isError: true });
    const prompt = users[0] ?? '';
    expect(prompt).toContain('## Design Brief');
    expect(prompt).toContain('DESIGN-SENTINEL: white page, navy title band, table left 60%\n');
    expect(prompt).toContain(
      '- **Description**: Find the trig values of the special angles at a glance',
    );
    expect(prompt).toContain('1. sin 30 = 1/2');
  });

  it('generates a slide without the design section when no design is given', async () => {
    const current = state(document([]));
    const users: string[] = [];
    let calls = 0;
    const aiCall = vi.fn(async (_system: string, user: string) => {
      calls += 1;
      users.push(user);
      return calls === 1 ? JSON.stringify({ elements: [], background: null }) : '[]';
    });
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Plain',
      type: 'slide',
      brief: 'A plain slide',
    } as never);
    expect(users[0]).toBeDefined();
    expect(users[0]).not.toContain('Design Brief');
  });

  it('rejects design on non-slide pages without writing anything', async () => {
    const current = state(document([]));
    const aiCall = vi.fn();
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    const response = await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Check',
      type: 'quiz',
      brief: 'Check understanding',
      design: 'Two columns',
    } as never);
    expect(response).toMatchObject({ isError: true, details: { error: 'design-requires-slide' } });
    expect(aiCall).not.toHaveBeenCalled();
    expect(current.get()?.scenes).toHaveLength(0);
  });

  it('tells the agent to keep one course-wide design style across slide designs', () => {
    const guidance = DSL_TOOLS_PROMPT;
    expect(guidance).toContain('pass design (how the page looks)');
    expect(guidance).toContain('settle one design style for the whole course');
    for (const part of ['palette', 'type scale', 'title placement', 'layout grammar']) {
      expect(guidance).toContain(part);
    }
    expect(guidance).toContain('restate that same style in every slide design');
    expect(guidance).toContain('keep its established style');
  });

  it('treats the opening request of a new conversation as a request for a course', () => {
    const guidance = DSL_TOOLS_PROMPT;
    expect(guidance).toContain(
      'the opening request of a new conversation is a request for a course by default: build one',
    );
    for (const exception of [
      'a question about a course the conversation already refers to',
      'a question about settings or how the product works',
      'small talk',
      'a change to an existing course',
    ]) {
      expect(guidance).toContain(exception);
    }
    expect(guidance).toContain(
      'When you genuinely cannot tell whether the user wants a course, ask once with ask_user',
    );
    expect(guidance).toContain('instead of only answering in chat');
  });

  it('gets the first page persisted before any work it does not need', () => {
    const guidance = DSL_TOOLS_PROMPT;
    expect(guidance).toContain('get its first page persisted as early as possible');
    expect(guidance).toContain('generate page 1 before any work that page does not need');
    expect(guidance).toContain('Research the first page relies on still comes first');
    expect(guidance).toContain('the images for page N right before generating page N');
    expect(guidance).toContain(
      'never generate a batch of images or videos for the whole course up front',
    );
    // The page-1 rule follows the stage-design pointer, so a new course still
    // reads the build method first.
    expect(guidance.indexOf('read the `stage-design` skill')).toBeLessThan(
      guidance.indexOf('get its first page persisted'),
    );
  });

  it('tells the image guidance to make images per page, just in time', () => {
    const guidance = generateImagePromptBlock();
    expect(guidance).toContain("obtain that page's real srcs right before generating it");
    expect(guidance).toContain('Generate images one page at a time');
    expect(guidance).toContain(
      'never as a batch for the whole course before its first page exists',
    );
    expect(guidance).not.toContain('obtain every real src first');
  });

  it('validates widget params through the tool schema', () => {
    const generate = find(buildGenerationTools(deps(state(document([])).store)), 'generate_scene');
    const base = {
      stageId: 'stage-test',
      order: 1,
      title: 'Title',
      type: 'interactive',
      brief: 'Brief',
    };
    expect(Value.Check(generate.parameters, { ...base, widgetType: 'diagram' })).toBe(true);
    // procedural-skill stays gated behind task-engine mode: the tool schema
    // must keep rejecting it until a vocational signal reaches this layer.
    expect(Value.Check(generate.parameters, { ...base, widgetType: 'procedural-skill' })).toBe(
      false,
    );
    expect(Value.Check(generate.parameters, { ...base, widgetType: 'hologram' })).toBe(false);
  });

  it('declares generate_scene widgetOutline as an object that accepts extra keys', async () => {
    const current = state(document([]));
    let calls = 0;
    const aiCall = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? '<!DOCTYPE html><html><body><div id="loop"></div></body></html>' : '[]';
    });
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    const widgetOutline = (
      generate.parameters as unknown as {
        properties: {
          widgetOutline: {
            type?: unknown;
            additionalProperties?: unknown;
            description?: unknown;
          };
        };
      }
    ).properties.widgetOutline;
    const description =
      'Interactive pages only: widget configuration object matching widgetType (e.g. { concept, keyVariables } for simulation, { diagramType, nodes } for diagram, { language } for code, { gameType, challenge } for game, { visualizationType, objects } for visualization3d). Must be a plain object. Defaults to { concept: title } when widgetType is set; when only widgetOutline is set, widgetType defaults to simulation.';

    // The model-facing schema is this JSON Schema. Type.Unknown omits `type`,
    // so providers do not require an object and models send a JSON string.
    expect(widgetOutline.type).toBe('object');
    expect(widgetOutline.additionalProperties).not.toBe(false);
    expect(widgetOutline.description).toBe(description);
    expect((generate.parameters as { required?: string[] }).required ?? []).not.toContain(
      'widgetOutline',
    );

    const base = {
      stageId: 'stage-test',
      order: 1,
      title: 'For loops',
      type: 'interactive',
      brief: 'Practice Python for loops',
    };
    expect(
      Value.Check(generate.parameters, {
        ...base,
        widgetType: 'code',
        widgetOutline: { language: 'python', concept: 'for loop', extra: true },
      }),
    ).toBe(true);
    expect(
      Value.Check(generate.parameters, {
        ...base,
        widgetType: 'code',
        widgetOutline: '{"language":"python","concept":"for loop"}',
      }),
    ).toBe(false);

    const response = await generate.execute('call', {
      ...base,
      widgetType: 'code',
      widgetOutline: { language: 'python', concept: 'for loop' },
    } as never);
    expect(response).not.toMatchObject({
      isError: true,
      details: { error: 'invalid-widget-outline' },
    });
    expect(current.get()?.scenes[0]?.content).toMatchObject({ widgetType: 'code' });
  });

  it('detects slide media placeholders without returning page bodies', () => {
    const scene = slide('media', 1);
    (scene.content as Extract<Scene['content'], { type: 'slide' }>).canvas.elements = [
      { id: 'image-1', type: 'image', src: 'image:pending' },
      { id: 'video-1', type: 'video', src: '', mediaRef: 'video:pending' },
    ] as never;
    expect(collectUnresolvedMediaPlaceholders(scene)).toEqual([
      { elementId: 'image-1', type: 'image', placeholder: 'image:pending' },
      { elementId: 'video-1', type: 'video', placeholder: 'video:pending' },
    ]);
  });

  it('makes duplicate_scene idempotent for a replayed call id', async () => {
    const current = state(document([slide('source', 1)]));
    const duplicate = find(buildGenerationTools(deps(current.store)), 'duplicate_scene');
    const params = { stageId: 'stage-test', templateSceneId: 'source', targetOrder: 2 };
    await duplicate.execute('same-call', params as never);
    const replay = await duplicate.execute('same-call', params as never);
    expect(current.get()?.scenes).toHaveLength(2);
    expect(replay.details).toMatchObject({ replay: true });
  });

  it('renumbers scenes and outline entries together for reorder and delete', async () => {
    const a = slide('a', 1, 'A');
    a.outlineId = 'oa';
    const b = slide('b', 2, 'B');
    b.outlineId = 'ob';
    const c = slide('c', 3, 'C');
    c.outlineId = 'oc';
    const current = state(document([a, b, c]));
    const edit = find(buildDslCourseToolset(deps(current.store)), 'edit_deck');
    await edit.execute('reorder', {
      stageId: 'stage-test',
      op: 'reorder',
      orderedIds: ['c', 'a', 'b'],
    } as never);
    await edit.execute('delete', { stageId: 'stage-test', op: 'delete', sceneId: 'a' } as never);
    expect(current.get()?.scenes.map((scene) => [scene.id, scene.order])).toEqual([
      ['c', 1],
      ['b', 2],
    ]);
    expect(
      (current.get()?.outline as { outlines: Array<{ id: string; order: number }> }).outlines.map(
        (entry) => [entry.id, entry.order],
      ),
    ).toEqual([
      ['oc', 1],
      ['ob', 2],
    ]);
  });

  it('drops action types unknown to the shared DSL', () => {
    expect(
      filterKnownActions([
        { id: 'speech', type: 'speech', text: 'Known' },
        { id: 'future', type: 'future_action' } as never,
      ]),
    ).toEqual([{ id: 'speech', type: 'speech', text: 'Known' }]);
  });

  it('marks every new document writer sequential', () => {
    const tools = buildDslCourseToolset(deps(state(document([slide('a', 1)])).store));
    for (const name of [
      'generate_scene',
      'generate_actions',
      'duplicate_scene',
      'generate_tts',
      'edit_deck',
    ]) {
      expect(find(tools, name)).toMatchObject({ executionMode: 'sequential' });
    }
    for (const name of ['list_scenes', 'read_stage', 'grep_stage']) {
      expect(find(tools, name)).not.toHaveProperty('executionMode');
    }
  });

  it.each(['generate_actions', 'generate_tts'] as const)(
    'does not guess the target of %s',
    async (name) => {
      const current = state(document([slide('a', 1, 'Intro'), slide('b', 1, 'Duplicate')]));
      const generateActions = vi.fn(async () => []);
      const synthesizeTts = vi.fn(async () => ({
        available: true,
        changed: false,
        generated: 0,
        skipped: 0,
        failed: [],
      }));
      const tool = find(
        buildDslCourseToolset(deps(current.store, { generateActions, synthesizeTts })),
        name,
      );
      for (const target of [
        { order: 1 },
        { sceneId: 'missing', order: 1 },
        { sceneId: 'a', order: 2 },
        {},
      ]) {
        const response = await tool.execute('invalid', {
          stageId: 'stage-test',
          ...target,
        } as never);
        expect(response).toMatchObject({ isError: true });
      }
      expect(generateActions).not.toHaveBeenCalled();
      expect(synthesizeTts).not.toHaveBeenCalled();
      expect(current.store.putScene).not.toHaveBeenCalled();
    },
  );

  it('keeps explicit false flags and ignores a blank style on a uniquely selected page', async () => {
    const current = state(document([slide('a', 1, 'Intro')]));
    const generateActions = vi.fn(async () => [{ id: 'speech-a', type: 'speech', text: 'Hello' }]);
    const synthesizeTts = vi.fn(async () => ({
      available: true,
      changed: false,
      generated: 0,
      skipped: 1,
      failed: [],
    }));
    const tools = buildDslCourseToolset(deps(current.store, { generateActions, synthesizeTts }));
    const target = { stageId: 'stage-test', sceneId: '', order: 1 };
    expect(
      await find(tools, 'generate_actions').execute('actions', {
        ...target,
        styleDirective: '  ',
        synthesizeAudio: false,
      } as never),
    ).not.toMatchObject({ isError: true });
    expect(generateActions).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.any(Function),
      expect.objectContaining({ userProfile: undefined }),
    );
    expect(synthesizeTts).not.toHaveBeenCalled();
    await find(tools, 'generate_tts').execute('tts', { ...target, force: false } as never);
    expect(synthesizeTts).toHaveBeenCalledWith(
      expect.objectContaining({ scene: expect.objectContaining({ id: 'a' }), force: false }),
    );
  });

  it('protects pages with a shared position until an explicit target resolves the ambiguity', async () => {
    const current = state(document([slide('a', 1), slide('b', 1)]));
    const aiCall = vi.fn();
    const tools = buildDslCourseToolset(deps(current.store, { aiCall }));
    const call = (name: string, args: Record<string, unknown>) =>
      find(tools, name).execute(name, { stageId: 'stage-test', ...args } as never);
    expect(
      await call('generate_scene', {
        order: 1,
        title: 'Light',
        brief: 'Explore light',
        type: 'slide',
      }),
    ).toMatchObject({ isError: true, details: { error: 'ambiguous-order' } });
    expect(await call('duplicate_scene', { templateOrder: 1, targetOrder: 3 })).toMatchObject({
      isError: true,
    });
    expect(await call('edit_deck', { op: 'delete', order: 1 })).toMatchObject({ isError: true });
    expect(await call('edit_deck', { op: 'delete', order: 2, sceneId: 'b' })).toMatchObject({
      isError: true,
    });
    expect(aiCall).not.toHaveBeenCalled();
    expect(current.store.putScene).not.toHaveBeenCalled();
    expect(current.store.saveDocument).not.toHaveBeenCalled();
    expect(
      await call('edit_deck', { op: 'delete', sceneId: 'b', order: 1, content: {}, actions: [] }),
    ).not.toMatchObject({ isError: true });
    expect(current.get()?.scenes.map((scene) => scene.id)).toEqual(['a']);
  });

  it('names the narration voice and the kept lines in the generate_tts result', async () => {
    const current = state(document([slide('a', 1)]));
    const synthesizeTts = vi.fn(async () => ({
      available: true,
      changed: true,
      generated: 1,
      skipped: 2,
      failed: [],
      voice: {
        binding: 'tts-x::voice-default',
        source: 'provider-default' as const,
        teacher: 'Ms. Lin',
        fallbackReason: 'teacher-unbound' as const,
      },
    }));
    const tools = buildDslCourseToolset(deps(current.store, { synthesizeTts }));
    const response = await find(tools, 'generate_tts').execute('tts', {
      stageId: 'stage-test',
      order: 1,
    } as never);
    const text = (response.content[0] as { text: string }).text;
    expect(text).toContain('1 generated, 2 skipped, 0 failed.');
    expect(text).toContain(
      'Voice: tts-x::voice-default (provider default; teacher "Ms. Lin" has no voice bound).',
    );
    expect(text).toContain('2 line(s) kept their existing audio and voice; pass force');
    expect(response.details).toMatchObject({ voice: { binding: 'tts-x::voice-default' } });
  });

  it('fails closed through an owner-bound store for every new write tool', async () => {
    const foreign = state(null);
    const tools = buildDslCourseToolset(deps(foreign.store));
    const calls: Array<[string, Record<string, unknown>]> = [
      ['generate_scene', { stageId: 'foreign', order: 1, title: 'X', type: 'slide', brief: 'X' }],
      ['generate_actions', { stageId: 'foreign', order: 1 }],
      ['duplicate_scene', { stageId: 'foreign', templateOrder: 1, targetOrder: 2 }],
      ['generate_tts', { stageId: 'foreign', order: 1 }],
      ['edit_deck', { stageId: 'foreign', op: 'delete', order: 1 }],
    ];
    for (const [name, params] of calls) {
      const response = await find(tools, name).execute(`call-${name}`, params as never);
      expect(response).toMatchObject({ isError: true });
    }
    expect(foreign.get()).toBeNull();
  });

  it('keeps generate_tts content to the failure tally and the kept-line note', async () => {
    const current = state(document([slide('a', 1, 'Intro')]));
    const raw = 'RAW_PROVIDER_BODY secret-upstream';
    const response = await find(
      buildDslCourseToolset(
        deps(current.store, {
          synthesizeTts: vi.fn(async () => ({
            available: true,
            changed: false,
            generated: 0,
            skipped: 1,
            failed: [{ id: 'speech-a', reason: 'RATE_LIMITED' }],
          })),
        }),
      ),
      'generate_tts',
    ).execute('call', { stageId: 'stage-test', order: 1 } as never);

    const text = (response.content[0] as { text: string }).text;
    expect(text).toBe(
      'Narration audio: 0 generated, 1 skipped, 1 failed (RATE_LIMITED\u00d71). 1 line(s) kept their existing audio and voice; pass force to re-synthesize them.',
    );
    expect(text).not.toContain(raw);
    expect(text).not.toContain('speech-a');
    expect(response.details).toMatchObject({
      failed: [{ id: 'speech-a', reason: 'RATE_LIMITED' }],
    });
    expect(JSON.stringify(response.content)).not.toContain(raw);
  });

  it('mentions narration failures in generate_actions content', async () => {
    const current = state(document([slide('a', 1, 'Intro')]));
    const raw = 'RAW_PROVIDER_BODY secret-upstream';
    const response = await find(
      buildGenerationTools(
        deps(current.store, {
          generateActions: vi.fn(async () => [{ id: 'speech-a', type: 'speech', text: 'Hello' }]),
          synthesizeTts: vi.fn(async () => ({
            available: true,
            changed: false,
            generated: 0,
            skipped: 0,
            failed: [{ id: 'speech-a', reason: 'RATE_LIMITED' }],
          })),
        }),
      ),
      'generate_actions',
    ).execute('call', { stageId: 'stage-test', order: 1 } as never);

    const text = (response.content[0] as { text: string }).text;
    expect(text).toContain('Persisted 1 known actions for "Intro".');
    expect(text).toContain(
      'Narration audio: 0 generated, 0 skipped, 1 failed (RATE_LIMITED\u00d71).',
    );
    expect(text).not.toContain(raw);
    expect(text).not.toContain('speech-a');
    expect(response.details).toMatchObject({
      audio: { failed: [{ id: 'speech-a', reason: 'RATE_LIMITED' }] },
    });
  });

  it('says in generate_actions content that narration was skipped when no TTS is available', async () => {
    const current = state(document([slide('a', 1, 'Intro')]));
    const unavailable = vi.fn(async () => ({
      available: false,
      changed: false,
      generated: 0,
      skipped: 0,
      failed: [],
    }));
    const run = (generateActions: () => Promise<unknown[]>, synthesizeAudio?: boolean) =>
      find(
        buildGenerationTools(
          deps(current.store, {
            generateActions: vi.fn(generateActions),
            synthesizeTts: unavailable,
          }),
        ),
        'generate_actions',
      ).execute('call', {
        stageId: 'stage-test',
        order: 1,
        ...(synthesizeAudio === undefined ? {} : { synthesizeAudio }),
      } as never);
    const skippedNote =
      'Narration audio was skipped: no enabled server TTS capability is available.';

    const speech = await run(async () => [{ id: 'speech-a', type: 'speech', text: 'Hello' }]);
    const speechText = (speech.content[0] as { text: string }).text;
    expect(speechText).toBe(`Persisted 1 known actions for "Intro". ${skippedNote}`);
    expect((speech as { isError?: boolean }).isError).toBeFalsy();
    expect(speech.details).toMatchObject({ audio: { available: false } });

    // A page without speech has nothing to narrate, so there is nothing to report.
    const silent = await run(async () => [{ id: 'spot-a', type: 'spotlight', elementId: 'el-1' }]);
    expect((silent.content[0] as { text: string }).text).toBe(
      'Persisted 1 known actions for "Intro".',
    );

    // An explicit opt-out is the caller's own choice: no synthesis and no note.
    unavailable.mockClear();
    const optedOut = await run(
      async () => [{ id: 'speech-b', type: 'speech', text: 'Hello' }],
      false,
    );
    expect((optedOut.content[0] as { text: string }).text).not.toContain(skippedNote);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it('counts narration failures by error code without provider bodies', async () => {
    const current = state(document([slide('a', 1, 'Intro')]));
    const raw = 'RAW_PROVIDER_BODY secret-upstream';
    const failed = [
      { id: 'speech-a', reason: 'RATE_LIMITED' },
      { id: 'speech-b', reason: 'PROVIDER_QUOTA_EXHAUSTED' },
    ];
    const summary = {
      available: true,
      changed: false,
      generated: 0,
      skipped: 0,
      failed,
    };
    const tally = '2 failed (RATE_LIMITED\u00d71, PROVIDER_QUOTA_EXHAUSTED\u00d71)';
    const tts = await find(
      buildDslCourseToolset(deps(current.store, { synthesizeTts: vi.fn(async () => summary) })),
      'generate_tts',
    ).execute('call-tts', { stageId: 'stage-test', order: 1 } as never);
    const actions = await find(
      buildGenerationTools(
        deps(current.store, {
          generateActions: vi.fn(async () => [{ id: 'speech-a', type: 'speech', text: 'Hello' }]),
          synthesizeTts: vi.fn(async () => summary),
        }),
      ),
      'generate_actions',
    ).execute('call-actions', { stageId: 'stage-test', order: 1 } as never);

    const ttsText = (tts.content[0] as { text: string }).text;
    const actionsText = (actions.content[0] as { text: string }).text;
    expect(ttsText).toBe(`Narration audio: 0 generated, 0 skipped, ${tally}.`);
    expect(actionsText).toContain('Persisted 1 known actions for "Intro".');
    expect(actionsText).toContain(`Narration audio: 0 generated, 0 skipped, ${tally}.`);
    for (const text of [ttsText, actionsText]) {
      expect(text).not.toContain(raw);
      expect(text).not.toContain('speech-a');
      expect(text).not.toContain('speech-b');
      expect(text).not.toContain('secret-upstream');
    }
  });

  it('does not emit a narration audio tally from generate_scene', async () => {
    const current = state(document([]));
    const synthesizeTts = vi.fn(async () => ({
      available: true,
      changed: true,
      generated: 0,
      skipped: 0,
      failed: [
        { id: 'speech-a', reason: 'RATE_LIMITED' },
        { id: 'speech-b', reason: 'PROVIDER_QUOTA_EXHAUSTED' },
      ],
    }));
    let calls = 0;
    const response = await find(
      buildGenerationTools(
        deps(current.store, {
          synthesizeTts,
          aiCall: vi.fn(async () => {
            calls += 1;
            return calls === 1
              ? JSON.stringify([{ id: 'q1', type: 'short_answer', question: 'Try it?' }])
              : JSON.stringify([{ type: 'text', content: 'Hello' }]);
          }),
        }),
      ),
      'generate_scene',
    ).execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Practice',
      type: 'quiz',
      brief: 'Try the idea',
    } as never);

    const text = (response.content[0] as { text: string }).text;
    expect(text).toContain('Page 1 "Practice" persisted.');
    expect(text).not.toMatch(/Narration audio:/);
    expect(text).not.toContain('RATE_LIMITED');
    expect(text).not.toContain('PROVIDER_QUOTA_EXHAUSTED');
    expect(text).not.toContain('speech-a');
    expect(synthesizeTts).not.toHaveBeenCalled();
  });

  it('reports the narration voice and the failure tally together, including when every line fails', async () => {
    const current = state(document([slide('a', 1, 'Intro')]));
    const voice = {
      binding: 'tts-x::warm',
      source: 'roster-teacher' as const,
      teacher: 'Ms. Lin',
    };
    const partial = {
      available: true,
      changed: true,
      generated: 1,
      skipped: 0,
      failed: [
        { id: 'speech-b', reason: 'RATE_LIMITED' },
        { id: 'speech-c', reason: 'PROVIDER_QUOTA_EXHAUSTED' },
      ],
      voice,
    };
    const tally = '2 failed (RATE_LIMITED\u00d71, PROVIDER_QUOTA_EXHAUSTED\u00d71)';
    const voiceNote = 'Voice: tts-x::warm (teacher "Ms. Lin"\'s roster binding).';
    const textOf = (response: { content: ReadonlyArray<unknown> }) => {
      const block = response.content[0];
      return typeof block === 'object' &&
        block !== null &&
        'text' in block &&
        typeof block.text === 'string'
        ? block.text
        : '';
    };

    const tts = await find(
      buildDslCourseToolset(deps(current.store, { synthesizeTts: vi.fn(async () => partial) })),
      'generate_tts',
    ).execute('call-tts', { stageId: 'stage-test', order: 1 } as never);
    const actions = await find(
      buildGenerationTools(
        deps(current.store, {
          generateActions: vi.fn(async () => [{ id: 'speech-a', type: 'speech', text: 'Hello' }]),
          synthesizeTts: vi.fn(async () => partial),
        }),
      ),
      'generate_actions',
    ).execute('call-actions', { stageId: 'stage-test', order: 1 } as never);

    for (const text of [textOf(tts), textOf(actions)]) {
      expect(text).toContain(tally);
      expect(text).toContain(voiceNote);
      expect(text).not.toContain('speech-b');
      expect(text).not.toContain('speech-c');
    }

    const allFailed = {
      available: true,
      changed: false,
      generated: 0,
      skipped: 0,
      failed: [{ id: 'speech-a', reason: 'RATE_LIMITED' }],
      voice,
    };
    const actionsZero = await find(
      buildGenerationTools(
        deps(current.store, {
          generateActions: vi.fn(async () => [{ id: 'speech-a', type: 'speech', text: 'Hello' }]),
          synthesizeTts: vi.fn(async () => allFailed),
        }),
      ),
      'generate_actions',
    ).execute('call-zero', { stageId: 'stage-test', order: 1 } as never);
    const zeroText = textOf(actionsZero);
    expect(zeroText).toContain(
      'Narration audio: 0 generated, 0 skipped, 1 failed (RATE_LIMITED\u00d71).',
    );
    expect(zeroText).not.toContain(voiceNote);
    expect(actionsZero.details).toMatchObject({
      audio: { generated: 0, voice, failed: allFailed.failed },
    });
  });
});
