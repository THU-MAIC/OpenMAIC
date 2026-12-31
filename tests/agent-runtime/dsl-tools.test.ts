import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Check } from 'typebox/value';
import { PGlite } from '@electric-sql/pglite';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { PPTTextElement } from '@openmaic/dsl';
import { ensureAssetSchema } from '@openmaic/storage/asset/pg';
import { ensureDocumentSchema } from '@openmaic/storage/document/pg';
import {
  buildCourseAllowlist,
  buildDslCourseToolset,
  DSL_TOOLS_PROMPT,
  type CourseDocument,
  type CourseStore,
} from '@/lib/server/agent-runtime/course-tools';
import {
  buildDslCourseTools,
  foldNfkcCaseWithOffsets,
  GREP_COURSE_SCHEMA,
  PATCH_COURSE_SCHEMA,
  READ_COURSE_SCHEMA,
} from '@/lib/server/agent-runtime/dsl-tools';
import {
  buildCurriculumTools,
  probeStageAccess,
  type StageAccess,
} from '@/lib/server/agent-runtime/curriculum-tools';
import { buildRunnerCoursePrompt } from '@/lib/server/agent-runtime/runner-contract';
import { withPlainJsonDocumentWrites } from '@/lib/document-store/plain-json-store';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import { ensurePBLProjectSchema } from '@/lib/persistence/pbl-projects';
import { ensureStageMetaSchema } from '@/lib/persistence/stage-meta';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { validateSlideCanvas } from '@/lib/server/agent-runtime/course-edit/element-schema';
import type {
  InteractiveContent,
  PBLContent,
  QuizContent,
  Scene,
  SlideContent,
} from '@/lib/types/stage';

function slideScene(order = 1, id = 'scene_slide'): Scene {
  return {
    id,
    stageId: 'stage-test',
    order,
    title: 'ＡＩ 开场',
    type: 'slide',
    content: {
      type: 'slide',
      canvas: {
        id: 'canvas-1',
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: {
          backgroundColor: '#fff',
          themeColors: ['#2563eb'],
          fontColor: '#111',
          fontName: 'Inter',
        },
        elements: [
          {
            id: 'el-title',
            type: 'text',
            left: 10,
            top: 10,
            width: 400,
            height: 80,
            rotate: 0,
            content: '<p>Hello AI</p>',
            defaultFontName: 'Inter',
            defaultColor: '#111',
            fill: '#fff',
          } as PPTTextElement,
        ],
      },
    },
    actions: [{ id: 'act-1', type: 'speech', text: 'Welcome', audioId: 'asset-old' }],
  } as Scene;
}

function quizScene(): Scene {
  return {
    id: 'scene_quiz',
    stageId: 'stage-test',
    order: 2,
    title: 'Quiz',
    type: 'quiz',
    content: {
      type: 'quiz',
      questions: [
        {
          id: 'q1',
          type: 'single',
          question: 'Which answer?',
          options: [
            { label: 'Alpha', value: 'A' },
            { label: 'Beta', value: 'B' },
          ],
          answer: ['A'],
          analysis: 'Because Alpha.',
        },
      ],
    },
    actions: [],
  } as Scene;
}

function interactiveScene(): Scene {
  return {
    id: 'scene_widget',
    stageId: 'stage-test',
    order: 3,
    title: 'Widget',
    type: 'interactive',
    content: {
      type: 'interactive',
      html: '<html><style>.hidden{}</style><body>Visible widget words</body></html>',
      widgetType: 'simulation',
      widgetConfig: {
        type: 'simulation',
        concept: 'gravity',
        description: 'Change the mass',
        variables: [{ name: 'mass', label: 'Mass', min: 1, max: 10, default: 2 }],
      },
    },
    actions: [],
  } as Scene;
}

function pblScene(): Scene {
  return {
    id: 'scene_pbl',
    stageId: 'stage-test',
    order: 4,
    title: 'Project',
    type: 'pbl',
    content: {
      type: 'pbl',
      projectV2: {
        uiPhase: 'hero',
        title: 'Build a bridge',
        description: 'Make a model',
        proficiency: '',
        language: 'en',
        tags: [],
        status: 'designing',
        roles: [{ id: 'role-1', type: 'instructor', name: 'Instructor' }],
        milestones: [
          {
            id: 'ms-1',
            title: 'Plan',
            status: 'locked',
            order: 1,
            microtasks: [
              {
                id: 'mt-1',
                title: 'Sketch',
                status: 'todo',
                assignee: 'user',
                hints: ['Use triangles'],
                order: 1,
              },
            ],
          },
        ],
        submissions: [],
        evaluations: [],
        threads: [{ agentId: 'role-1', messages: [] }],
        engagementEvents: [],
        createdAt: '2026-08-22T00:00:00.000Z',
        updatedAt: '2026-08-22T00:00:00.000Z',
      },
    },
    actions: [],
  } as Scene;
}

function course(scenes: Scene[] = [slideScene(), quizScene(), interactiveScene(), pblScene()]) {
  return {
    stage: {
      id: 'stage-test',
      name: 'Test course',
      description: 'Course description',
      createdAt: 1,
      updatedAt: 1,
    },
    outline: {
      outlines: scenes.map((scene) => ({
        id: `outline-${scene.id}`,
        order: scene.order,
        type: scene.type,
        title: scene.title,
        description: `Outline ${scene.title}`,
        keyPoints: [],
      })),
    },
    scenes,
  } as unknown as CourseDocument;
}

function state(initial = course()) {
  let doc = structuredClone(initial);
  const putScene = vi.fn(async (_stageId: string, scene: Scene) => {
    doc = {
      ...doc,
      scenes: doc.scenes.map((item) => (item.id === scene.id ? scene : item)),
    };
  });
  const loadDocument = vi.fn(async (stageId: string) => (stageId === doc.stage.id ? doc : null));
  return {
    store: { loadDocument, putScene } as unknown as CourseStore,
    get: () => doc,
    putScene,
    loadDocument,
  };
}

const OWNED: StageAccess = { kind: 'owned', stage: { stageId: 'stage-test', name: 'Test course' } };

function dslTools(store: CourseStore) {
  return buildDslCourseTools({
    store,
    stageAccess: async () => OWNED,
    onCheckpoint: () => undefined,
  });
}

function tool(tools: AgentTool<never, never>[], name: string) {
  const found = tools.find((item) => item.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return {
    ...found,
    execute(callId: string, params: Record<string, unknown>, signal?: AbortSignal) {
      return found.execute(callId, { stageId: 'stage-test', ...params } as never, signal);
    },
  };
}

function textOf(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content[0]!.text;
}

describe('read_stage', () => {
  it('reads tree/source/text and resolves both order and scene id', async () => {
    const current = state();
    const read = tool(dslTools(current.store), 'read_stage');

    const tree = await read.execute('tree', {} as never);
    const parsedTree = JSON.parse(textOf(tree));
    expect(parsedTree.stage).toMatchObject({ id: 'stage-test' });
    expect(parsedTree.scenes[0]).toMatchObject({
      id: 'scene_slide',
      elements: { total: 1, types: { text: 1 } },
      actions: { total: 1 },
    });

    const byOrder = await read.execute('source-order', {
      path: '/scenes/2',
      detail: 'source',
    } as never);
    expect(JSON.parse(textOf(byOrder))).toMatchObject({ id: 'scene_quiz', type: 'quiz' });

    const byId = await read.execute('source-id', {
      path: '/scenes/scene_widget',
      detail: 'source',
    } as never);
    expect(JSON.parse(textOf(byId))).toMatchObject({
      id: 'scene_widget',
      content: { widgetType: 'simulation' },
    });

    const text = await read.execute('text', {
      path: '/scenes/scene_slide',
      detail: 'text',
    } as never);
    expect(JSON.parse(textOf(text)).combinedText).toContain('Hello AI');
    expect(JSON.parse(textOf(text)).combinedText).toContain('Welcome');
  });

  it('returns an error with legal forms for bad paths and inaccessible explicit stages', async () => {
    const current = state();
    const read = tool(dslTools(current.store), 'read_stage');
    const missing = await read.execute('missing', {
      path: '/scenes/99',
      detail: 'source',
    } as never);
    expect(missing).toMatchObject({ isError: true });
    expect(textOf(missing)).toContain('Legal paths');

    const foreign = await read.execute('foreign', { stageId: 'stage-foreign' } as never);
    expect(foreign).toMatchObject({ isError: true });
    expect(textOf(foreign)).toContain('not accessible');
    expect(current.loadDocument).toHaveBeenLastCalledWith('stage-foreign');
  });

  it('omits large media bytes and paginates source/text at 12000 characters', async () => {
    const scene = slideScene();
    const imageBytes = Buffer.alloc(5_000, 0x61).toString('base64');
    (scene.content as SlideContent).canvas.elements.unshift({
      id: 'image-1',
      type: 'image',
      left: 0,
      top: 100,
      width: 100,
      height: 100,
      rotate: 0,
      fixedRatio: true,
      src: `data:image/png;base64,${imageBytes}`,
    });
    ((scene.content as SlideContent).canvas.elements[1] as PPTTextElement).content =
      `<p>${'x'.repeat(25_000)}</p>`;
    const current = state(course([scene]));
    const read = tool(dslTools(current.store), 'read_stage');
    const first = await read.execute('first', {
      path: '/scenes/1',
      detail: 'source',
    } as never);
    expect(textOf(first)).toContain('bytes omitted');
    expect(textOf(first)).not.toContain(imageBytes);
    expect(textOf(first)).toContain('grep_stage');
    expect(textOf(first)).toContain('Output truncated at 12000 chars');
    expect(textOf(first)).toContain('offset=12000');
    expect(first.details).toMatchObject({ totalChars: expect.any(Number), nextOffset: 12_000 });
    const nextOffset = (first.details as { nextOffset: number }).nextOffset;
    const second = await read.execute('second', {
      path: '/scenes/1',
      detail: 'source',
      offset: nextOffset,
    } as never);
    expect((second.details as { totalChars: number }).totalChars).toBe(
      (first.details as { totalChars: number }).totalChars,
    );
    const textPage = await read.execute('text-page', {
      path: '/scenes/1',
      detail: 'text',
    } as never);
    expect(textPage.details).toMatchObject({ nextOffset: 12_000 });
    expect(textOf(textPage)).toContain('grep_stage');
    expect((current.get().scenes[0]!.content as SlideContent).canvas.elements[0]).toMatchObject({
      src: `data:image/png;base64,${imageBytes}`,
    });
  });

  it('keeps image asset ids in slide and quiz source for read_material', async () => {
    const doc = course();
    const canvas = (doc.scenes[0]!.content as SlideContent).canvas;
    Object.assign(canvas, {
      background: { type: 'image', image: { src: 'ast_background' } },
      elements: [
        { type: 'image', id: 'figure', src: 'ast_figure' },
        { type: 'shape', id: 'shape', pattern: 'ast_pattern' },
      ],
    });
    (doc.scenes[1]!.content as QuizContent).questions[0]!.question = 'Identify ![figure](ast_quiz)';
    const read = tool(dslTools(state(doc).store), 'read_stage');
    const source = async (order: number) =>
      textOf(await read.execute('read', { path: `/scenes/${order}`, detail: 'source' }));
    const slide = await source(1);
    for (const id of ['ast_figure', 'ast_background', 'ast_pattern']) expect(slide).toContain(id);
    expect(await source(2)).toContain('ast_quiz');
  });

  it('leaves untruncated results free of the pagination hint', async () => {
    const current = state();
    const read = tool(dslTools(current.store), 'read_stage');
    const source = await read.execute('source-small', {
      path: '/scenes/1',
      detail: 'source',
    } as never);
    expect(textOf(source)).not.toContain('Output truncated');
    const text = await read.execute('text-small', {
      path: '/scenes/1',
      detail: 'text',
    } as never);
    expect(textOf(text)).not.toContain('Output truncated');
    const tree = await read.execute('tree-small', {} as never);
    expect(textOf(tree)).not.toContain('Output truncated');
  });
});

describe('patch_stage', () => {
  it('accepts actions but keeps installed project references read-only', async () => {
    const scene = {
      ...slideScene(),
      type: 'pbl',
      actions: [],
      content: {
        type: 'pbl',
        projectV3: {
          id: 'stairs',
          version: '1.0.0',
          assetId: 'ast_blocks',
          checksum: 'a'.repeat(64),
        },
      },
    } as Scene;
    const current = state(course([scene]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    const edit = (path: string, value: unknown) =>
      patch.execute('change', {
        target: '/scenes/' + scene.id,
        intent: 'Update a project page',
        ops: [{ op: 'set', path, value }],
      } as never);
    expect(await edit('/actions', [])).not.toHaveProperty('isError');
    expect(await edit('/content/projectV3/assetId', 'ast_other')).toMatchObject({ isError: true });
    expect(current.get().scenes[0]!.content).toEqual(scene.content);
  });
  it('fills a requested publisher before checking and saving a replacement exactly once', async () => {
    const current = state();
    const checkInteractiveRuntime = vi.fn(async (_scene: Scene) => []);
    const patch = tool(
      buildDslCourseTools({
        store: current.store,
        stageAccess: async () => OWNED,
        onCheckpoint: vi.fn(),
        checkInteractiveRuntime,
      }),
      'patch_stage',
    );
    const params = {
      target: '/scenes/scene_widget',
      intent: 'Replace interactive HTML',
      ops: [
        {
          op: 'set',
          path: '/content/html',
          value:
            '<!doctype html><script>function render(){publishState({summary:"Ready",state:{}})}</script><main id="experiment">Ready</main>',
        },
      ],
    };
    await patch.execute('replace', params);
    const checked = checkInteractiveRuntime.mock.calls[0]![0];
    expect(checked.content).toMatchObject({
      html: expect.stringContaining('function publishState(observation)'),
    });
    expect(current.get().scenes.find((s) => s.id === checked.id)?.content).toEqual(checked.content);
    await patch.execute('repeat', params);
    expect(checkInteractiveRuntime).toHaveBeenCalledTimes(1);
  });

  it('checks candidate HTML and action edits, keeping a timed-out check advisory', async () => {
    const current = state();
    const original = current.get().scenes.find(({ id }) => id === 'scene_widget');
    const html = '<!doctype html><script>missing()</script>';
    const checkInteractiveRuntime = vi
      .fn()
      .mockImplementationOnce(async (scene: Scene) => {
        expect(current.get().scenes.find(({ id }) => id === scene.id)).toBe(original);
        expect(scene.content).toMatchObject({ html });
        return [{ phase: 'load', message: 'ReferenceError: missing is not defined' }];
      })
      .mockRejectedValueOnce(new DOMException('Deadline expired', 'TimeoutError'));
    const patch = tool(
      buildDslCourseTools({
        store: current.store,
        stageAccess: async () => OWNED,
        onCheckpoint: vi.fn(),
        checkInteractiveRuntime,
      }),
      'patch_stage',
    );
    const target = '/scenes/scene_widget';
    const htmlEdit = await patch.execute('html', {
      target,
      intent: 'Edit widget HTML',
      ops: [{ op: 'set', path: '/content/html', value: html }],
    });
    expect(textOf(htmlEdit)).toContain('ReferenceError: missing is not defined');
    expect(htmlEdit).not.toHaveProperty('isError');

    const actions = [{ id: 'intro', type: 'widget_reveal', target: '#part' }];
    const actionEdit = await patch.execute('actions', {
      target,
      intent: 'Set actions',
      ops: [{ op: 'set', path: '/actions', value: actions }],
    });
    expect(textOf(actionEdit)).toContain('runtime was not checked');
    expect(actionEdit).not.toHaveProperty('isError');
    expect(checkInteractiveRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: expect.objectContaining({ html }), actions }),
      expect.objectContaining({ id: 'stage-test' }),
      expect.any(AbortSignal),
    );
    expect(current.get().scenes.find(({ id }) => id === 'scene_widget')?.actions).toEqual(actions);

    await patch.execute('unchanged', {
      target,
      intent: 'Keep the same HTML',
      ops: [{ op: 'set', path: '/content/html', value: html }],
    });
    await patch.execute('non-interactive', {
      target: '/scenes/scene_slide',
      intent: 'Change the slide narration',
      ops: [{ op: 'set', path: '/actions/0/text', value: 'Different narration' }],
    });
    expect(checkInteractiveRuntime).toHaveBeenCalledTimes(2);
  });

  it.each(['scene_widget', 'scene_pbl'] as const)(
    'rejects set /actions to a non-array on %s and never persists (R5-P2-2)',
    async (target) => {
      const current = state();
      const patch = tool(dslTools(current.store), 'patch_stage');
      const result = await patch.execute('bad-actions', {
        target: `/scenes/${target}`,
        intent: 'Set actions to garbage',
        ops: [{ op: 'set', path: '/actions', value: 'not-an-action-array' }],
      } as never);
      expect(result).toMatchObject({ isError: true });
      expect(textOf(result)).toContain('structure validation');
      // The corrupted actions value never reaches the store.
      expect(current.putScene).not.toHaveBeenCalled();
      const scene = current.get().scenes.find((item) => item.id === target);
      expect(scene?.actions).toEqual([]);
    },
  );

  it.each(['scene_widget', 'scene_pbl'] as const)(
    'accepts a valid actions array on %s (R5-P2-2)',
    async (target) => {
      const current = state();
      const patch = tool(dslTools(current.store), 'patch_stage');
      const actions = [{ id: 'a1', type: 'speech', text: '说明' }];
      const result = await patch.execute('good-actions', {
        target: `/scenes/${target}`,
        intent: 'Set narration',
        ops: [{ op: 'set', path: '/actions', value: actions }],
      } as never);
      expect(result).not.toHaveProperty('isError');
      expect(current.putScene).toHaveBeenCalledTimes(1);
      expect(current.get().scenes.find((item) => item.id === target)?.actions).toEqual(actions);
    },
  );

  it('applies set/remove atomically and clears stale speech audio', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('patch', {
      target: '/scenes/scene_slide',
      intent: 'Update title color and narration',
      ops: [
        { op: 'set', path: '/content/canvas/elements/0/defaultColor', value: '#f00' },
        { op: 'set', path: '/actions/0/text', value: 'New narration' },
        { op: 'remove', path: '/content/canvas/elements/0/fill' },
      ],
    } as never);
    expect(result).not.toHaveProperty('isError');
    const scene = current.get().scenes[0]!;
    expect(
      ((scene.content as SlideContent).canvas.elements[0] as PPTTextElement).defaultColor,
    ).toBe('#f00');
    expect((scene.content as SlideContent).canvas.elements[0]).not.toHaveProperty('fill');
    expect(scene.actions?.[0]).toMatchObject({ text: 'New narration' });
    expect(scene.actions?.[0]).not.toHaveProperty('audioId');
    expect(result.details).toMatchObject({
      intent: 'Update title color and narration',
      updated: { ops: 3 },
      tree: { id: 'scene_slide' },
    });
  });

  it('a later patch_stage call keeps an earlier long HTML element change (no sibling loss)', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    // >2KiB HTML, larger than the read-side media-byte-omission cutoff — the
    // value the next call must not drop.
    const longHtml = `<p>${'深'.repeat(2400)}</p>`;

    const first = await patch.execute('patch', {
      target: '/scenes/scene_slide',
      intent: 'Set a long opening line',
      ops: [{ op: 'set', path: '/content/canvas/elements/0/content', value: longHtml }],
    } as never);
    expect(first).not.toHaveProperty('isError');

    // A second, independent call patches a DIFFERENT sibling (the narration).
    const second = await patch.execute('patch', {
      target: '/scenes/1',
      intent: 'Fix the narration',
      ops: [{ op: 'set', path: '/actions/0/text', value: 'New narration' }],
    } as never);
    expect(second).not.toHaveProperty('isError');

    const scene = current.get().scenes[0]!;
    expect((scene.content as SlideContent).canvas.elements[0]).toMatchObject({
      content: longHtml,
    });
    expect(scene.actions?.[0]).toMatchObject({ text: 'New narration' });
  });

  it('emits the resolved course stageId on the patch_stage checkpoint', async () => {
    const current = state();
    const checkpoints: { tool: string; stageId?: string; sceneId?: string }[] = [];
    const tools = buildDslCourseTools({
      store: current.store,
      stageAccess: async () => OWNED,
      onCheckpoint: (info) => checkpoints.push(info),
    });
    const patch = tool(tools, 'patch_stage');
    const result = await patch.execute('patch', {
      target: '/scenes/scene_slide',
      intent: 'Update title color',
      ops: [{ op: 'set', path: '/content/canvas/elements/0/defaultColor', value: '#f00' }],
    } as never);
    expect(result).not.toHaveProperty('isError');
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      tool: 'patch_stage',
      stageId: 'stage-test',
      sceneId: 'scene_slide',
    });
  });

  it('rolls back the entire batch when a middle op fails', async () => {
    const current = state();
    const before = JSON.stringify(current.get());
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('patch', {
      target: '/scenes/1',
      intent: 'Try an atomic batch',
      ops: [
        { op: 'set', path: '/content/canvas/elements/0/defaultColor', value: '#f00' },
        { op: 'remove', path: '/content/canvas/nope' },
        { op: 'set', path: '/content/canvas/elements/0/content', value: '<p>Never</p>' },
      ],
    } as never);
    expect(result).toMatchObject({ isError: true, details: { failedOp: 2 } });
    expect(current.putScene).not.toHaveBeenCalled();
    expect(JSON.stringify(current.get())).toBe(before);
  });

  it('loud-fails unknown fields and rejects media omission placeholders', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const unknown = await patch.execute('unknown', {
      target: '/scenes/1',
      intent: 'Misspell a field',
      ops: [{ op: 'set', path: '/content/canvas/elements/0/defaultColour', value: '#f00' }],
    } as never);
    expect(unknown).toMatchObject({ isError: true });
    expect(textOf(unknown)).toContain('unexpected property "defaultColour"');

    const placeholder =
      '<image bytes omitted: image/png, 5000 bytes; read-only placeholder; to replace it, write a new media src/URL at this path>';
    const rejected = await patch.execute('placeholder', {
      target: '/scenes/1',
      intent: 'Copy a read placeholder',
      ops: [
        {
          op: 'set',
          path: '/content/canvas/elements/0/content',
          value: `<p><img src="${placeholder}"></p>`,
        },
      ],
    } as never);
    expect(rejected).toMatchObject({ isError: true });
    expect(textOf(rejected)).toContain('read-time placeholder');
    expect(current.putScene).not.toHaveBeenCalled();
  });

  it('rejects wrong optional quiz field types at the final validation barrier', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('wrong-quiz-type', {
      target: '/scenes/2',
      intent: 'Try an invalid quiz score',
      ops: [{ op: 'set', path: '/content/questions/0/points', value: 'one' }],
    } as never);
    expect(result).toMatchObject({ isError: true });
    expect(textOf(result)).toContain('/content/questions/0/points: expected number');
    expect(current.putScene).not.toHaveBeenCalled();
  });

  it('keeps add_element/delete_element semantics aligned with edit_slide', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const add = await patch.execute('add', {
      target: '/scenes/1',
      intent: 'Add a supporting label',
      ops: [
        {
          op: 'add_element',
          afterId: 'el-title',
          element: {
            type: 'text',
            left: 20,
            top: 120,
            width: 300,
            height: 60,
            rotate: 0,
            content: '<p>Added</p>',
            defaultFontName: 'Inter',
            defaultColor: '#111',
          },
        },
      ],
    } as never);
    expect(add).not.toHaveProperty('isError');
    const added = (current.get().scenes[0]!.content as SlideContent).canvas.elements[1]!;
    expect(added).toMatchObject({ type: 'text', content: '<p>Added</p>' });
    expect(added.id).toMatch(/^el-/);
    expect(textOf(add)).toContain(
      `Notes: op 1: added text element ${JSON.stringify(added.id)} at index 1 ("Added")`,
    );
    expect(add.details).toMatchObject({
      ops: [
        {
          op: 'add_element',
          assignedElementId: added.id,
          elementType: 'text',
          index: 1,
          preview: 'Added',
        },
      ],
    });

    const remove = await patch.execute('remove', {
      target: '/scenes/1',
      intent: 'Remove the supporting label',
      ops: [{ op: 'delete_element', elementId: added.id }],
    } as never);
    expect(remove).not.toHaveProperty('isError');
    expect((current.get().scenes[0]!.content as SlideContent).canvas.elements).toHaveLength(1);
  });

  it('echoes final indices, stripped text previews, and non-text element ids across multi-op add_element batches', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const batch = await patch.execute('add-batch', {
      target: '/scenes/1',
      intent: 'Add callout, figure, and top badge',
      ops: [
        {
          op: 'add_element',
          afterId: 'el-title',
          element: {
            type: 'text',
            left: 20,
            top: 120,
            width: 500,
            height: 60,
            content:
              '<p><strong>Lesson</strong> &nbsp; overview\nwith extra description past thirty-two characters</p>',
          },
        },
        {
          // Inferred add_element with no visible text preview.
          element: {
            type: 'image',
            left: 540,
            top: 120,
            width: 300,
            height: 200,
            src: 'https://cdn.example.com/figure.png',
          },
        },
        {
          op: 'add_element',
          index: 0,
          element: {
            type: 'shape',
            left: 20,
            top: 4,
            width: 140,
            height: 32,
            text: { content: '<p>Part 1</p>' },
          },
        },
      ],
    } as never);

    expect(batch).not.toHaveProperty('isError');
    const persisted = (current.get().scenes[0]!.content as SlideContent).canvas.elements;
    expect(persisted).toHaveLength(4);
    const [badge, existingTitle, callout, figure] = persisted;
    expect(existingTitle!.id).toBe('el-title');

    const expectedPreview = 'Lesson overview with extra descr…';
    const out = textOf(batch);
    expect(out).toContain(
      `op 1: added text element ${JSON.stringify(callout!.id)} at index 2 (${JSON.stringify(expectedPreview)})`,
    );
    expect(out).toContain('op 2: op inferred as add_element');
    expect(out).toContain(`op 2: added image element ${JSON.stringify(figure!.id)} at index 3`);
    expect(out).not.toContain(`added image element ${JSON.stringify(figure!.id)} at index 3 (`);
    expect(out).toContain(
      `op 3: added shape element ${JSON.stringify(badge!.id)} at index 0 ("Part 1")`,
    );

    expect(batch.details).toMatchObject({
      ops: [
        {
          op: 'add_element',
          assignedElementId: callout!.id,
          elementType: 'text',
          index: 2,
          preview: expectedPreview,
        },
        {
          op: 'add_element',
          assignedElementId: figure!.id,
          elementType: 'image',
          index: 3,
        },
        {
          op: 'add_element',
          assignedElementId: badge!.id,
          elementType: 'shape',
          index: 0,
          preview: 'Part 1',
        },
      ],
    });
    expect((batch.details as { ops: Array<Record<string, unknown>> }).ops[1]).not.toHaveProperty(
      'preview',
    );
  });

  it('patches quiz, widget and PBL through the same scene-root pointers', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    for (const call of [
      {
        target: '/scenes/2',
        intent: 'Update quiz wording',
        ops: [{ op: 'set', path: '/content/questions/0/question', value: 'Updated quiz?' }],
      },
      {
        target: '/scenes/scene_widget',
        intent: 'Update widget guidance',
        ops: [{ op: 'set', path: '/content/widgetConfig/description', value: 'Move the slider' }],
      },
      {
        target: '/scenes/4',
        intent: 'Update project milestone',
        ops: [{ op: 'set', path: '/content/projectV2/milestones/0/title', value: 'Research' }],
      },
    ]) {
      const result = await patch.execute('generic', call as never);
      expect(result).not.toHaveProperty('isError');
    }
    expect((current.get().scenes[1]!.content as QuizContent).questions[0]!.question).toBe(
      'Updated quiz?',
    );
    expect((current.get().scenes[2]!.content as InteractiveContent).widgetConfig).toMatchObject({
      description: 'Move the slider',
    });
    expect((current.get().scenes[3]!.content as PBLContent).projectV2?.milestones[0]!.title).toBe(
      'Research',
    );
  });

  it('adds a quiz question by setting the complete /content/questions array (caller-owned ids)', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('add-question', {
      target: '/scenes/2',
      intent: 'Add a second question',
      ops: [
        {
          op: 'set',
          path: '/content/questions',
          value: [
            {
              id: 'q1',
              type: 'single',
              question: 'Which answer?',
              options: [
                { label: 'Alpha', value: 'A' },
                { label: 'Beta', value: 'B' },
              ],
              answer: ['A'],
              analysis: 'Because Alpha.',
            },
            {
              id: 'q2',
              type: 'single',
              question: 'Which is larger?',
              options: [
                { label: '1', value: 'A' },
                { label: '2', value: 'B' },
              ],
              answer: ['B'],
            },
          ],
        },
      ],
    } as never);
    expect(result).not.toHaveProperty('isError');
    expect(current.putScene).toHaveBeenCalledTimes(1);
    const questions = (current.get().scenes[1]!.content as QuizContent).questions;
    expect(questions).toHaveLength(2);
    expect(questions[0]).toMatchObject({ id: 'q1', answer: ['A'] });
    expect(questions[1]).toMatchObject({
      id: 'q2',
      type: 'single',
      question: 'Which is larger?',
      answer: ['B'],
    });
  });

  it('adds an option by setting /content/questions/0/options and re-points answer atomically', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('add-option', {
      target: '/scenes/2',
      intent: 'Add a third option and make it the correct one',
      ops: [
        {
          op: 'set',
          path: '/content/questions/0/options',
          value: [
            { label: 'Alpha', value: 'A' },
            { label: 'Beta', value: 'B' },
            { label: 'Gamma', value: 'C' },
          ],
        },
        { op: 'set', path: '/content/questions/0/answer', value: ['C'] },
      ],
    } as never);
    expect(result).not.toHaveProperty('isError');
    expect(current.putScene).toHaveBeenCalledTimes(1);
    const question = (current.get().scenes[1]!.content as QuizContent).questions[0]!;
    expect(question.options).toEqual([
      { label: 'Alpha', value: 'A' },
      { label: 'Beta', value: 'B' },
      { label: 'Gamma', value: 'C' },
    ]);
    // value/answer stay coupled: the answer points at a value that exists.
    expect(question.answer).toEqual(['C']);
    expect(question.options?.some((option) => option.value === question.answer?.[0])).toBe(true);
  });

  it('adds a milestone and microtask by setting the complete /content/projectV2/milestones array (caller-owned order)', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('add-milestone', {
      target: '/scenes/4',
      intent: 'Add a test milestone and a second microtask',
      ops: [
        {
          op: 'set',
          path: '/content/projectV2/milestones',
          value: [
            {
              id: 'ms-1',
              title: 'Plan',
              status: 'locked',
              order: 1,
              microtasks: [
                {
                  id: 'mt-1',
                  title: 'Sketch',
                  status: 'todo',
                  assignee: 'user',
                  hints: ['Use triangles'],
                  order: 1,
                },
                {
                  id: 'mt-2',
                  title: 'Prototype',
                  status: 'todo',
                  assignee: 'user',
                  hints: ['Build the model'],
                  order: 2,
                },
              ],
            },
            {
              id: 'ms-2',
              title: 'Test',
              status: 'locked',
              order: 2,
              microtasks: [
                {
                  id: 'mt-3',
                  title: 'Verify',
                  status: 'todo',
                  assignee: 'user',
                  hints: [],
                  order: 1,
                },
              ],
            },
          ],
        },
      ],
    } as never);
    expect(result).not.toHaveProperty('isError');
    expect(current.putScene).toHaveBeenCalledTimes(1);
    const milestones = (current.get().scenes[3]!.content as PBLContent).projectV2!.milestones;
    expect(milestones).toHaveLength(2);
    // Order is caller-managed: exactly what was written is persisted, with no
    // server-side renumbering.
    expect(milestones.map((milestone) => milestone.order)).toEqual([1, 2]);
    expect(milestones[0]!.microtasks.map((microtask) => microtask.order)).toEqual([1, 2]);
    expect(milestones[1]).toMatchObject({ id: 'ms-2', title: 'Test', status: 'locked' });
    expect(milestones[0]!.microtasks[1]).toMatchObject({ id: 'mt-2', title: 'Prototype' });
  });

  it.each(['__PLACEHOLDER__', '__W1__', '<!DOCTYPE html>', '  <!doctype html>\n', ''])(
    'rejects replacing an existing interactive page with incomplete HTML %j',
    async (html) => {
      const current = state(course([interactiveScene()]));
      const before = structuredClone(current.get());
      const patch = tool(dslTools(current.store), 'patch_stage');
      const result = await patch.execute('patch', {
        target: '/scenes/scene_widget',
        intent: 'Rewrite the page',
        ops: [{ op: 'set', path: '/content/html', value: html }],
      });
      expect(result).toMatchObject({ isError: true });
      expect(textOf(result)).toContain('complete replacement');
      expect(current.putScene).not.toHaveBeenCalled();
      expect(current.get()).toEqual(before);
    },
  );

  it('validates only the final HTML when a batch replaces a temporary placeholder', async () => {
    const current = state(course([interactiveScene()]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    const html = '<button onclick="this.textContent=1">Run</button>';
    const result = await patch.execute('patch', {
      target: '/scenes/scene_widget',
      intent: 'Replace the page atomically',
      ops: [
        { op: 'set', path: '/content/html', value: '__W1__' },
        { op: 'str_replace', path: '/content/html', oldText: '__W1__', newText: html },
      ],
    });
    expect(result).not.toHaveProperty('isError');
    expect(current.putScene).toHaveBeenCalledTimes(1);
    expect((current.get().scenes[0]!.content as InteractiveContent).html).toBe(html);
  });

  it('allows switching an HTML page to a URL-backed page', async () => {
    const current = state(course([interactiveScene()]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('patch', {
      target: '/scenes/scene_widget',
      intent: 'Use a hosted widget',
      ops: [
        { op: 'set', path: '/content/html', value: '' },
        { op: 'set', path: '/content/url', value: 'https://example.com/widget' },
      ],
    });
    expect(result).not.toHaveProperty('isError');
    expect(current.putScene).toHaveBeenCalledTimes(1);
  });

  it('str_replace swaps one exact anchor inside a long HTML field and leaves siblings byte-identical', async () => {
    const scene = interactiveScene();
    const head =
      '<!doctype html><html><head><style>/*' +
      'x'.repeat(24_000) +
      '*/</style></head><body><script>';
    const tail = '</script><p>Visible widget words</p></body></html>';
    (scene.content as InteractiveContent).html = head + 'const speed = 0.015 * dt' + tail;
    const current = state(course([scene]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('patch', {
      target: '/scenes/scene_widget',
      intent: 'Slow the gravity simulation',
      ops: [
        {
          op: 'str_replace',
          path: '/content/html',
          oldText: 'const speed = 0.015 * dt',
          newText: 'const speed = 0.006 * dt',
        },
      ],
    } as never);
    expect(result).not.toHaveProperty('isError');
    const html = (current.get().scenes[0]!.content as InteractiveContent).html!;
    expect(html).toBe(head + 'const speed = 0.006 * dt' + tail);
    expect(html).not.toContain('0.015 * dt');
    expect(result.details).toMatchObject({
      ops: [{ op: 'str_replace', path: '/content/html', occurrences: 1 }],
    });
  });

  it('str_replace loud-fails with a 0-occurrence count when the anchor is absent', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('patch', {
      target: '/scenes/scene_widget',
      intent: 'Edit a missing anchor',
      ops: [
        {
          op: 'str_replace',
          path: '/content/html',
          oldText: 'const speed = 0.015 * dt',
          newText: 'const speed = 0.006 * dt',
        },
      ],
    } as never);
    expect(result).toMatchObject({ isError: true, details: { failedOp: 1 } });
    expect(textOf(result)).toContain('anchor text not found in /content/html (0 occurrences)');
    expect(current.putScene).not.toHaveBeenCalled();
  });

  it('str_replace rejects a repeated anchor with its count, then replaceAll swaps every occurrence', async () => {
    const scene = interactiveScene();
    (scene.content as InteractiveContent).html =
      '<script>a(0.015); b(0.015); c(0.015);</script><p>Visible widget words</p>';
    const current = state(course([scene]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    const ambiguous = await patch.execute('ambiguous', {
      target: '/scenes/scene_widget',
      intent: 'Edit a repeated anchor',
      ops: [{ op: 'str_replace', path: '/content/html', oldText: '0.015', newText: '0.006' }],
    } as never);
    expect(ambiguous).toMatchObject({ isError: true, details: { failedOp: 1 } });
    expect(textOf(ambiguous)).toContain(
      'anchor text occurs 3 times; extend the anchor or set replaceAll',
    );
    expect(current.putScene).not.toHaveBeenCalled();

    const all = await patch.execute('all', {
      target: '/scenes/scene_widget',
      intent: 'Replace every occurrence',
      ops: [
        {
          op: 'str_replace',
          path: '/content/html',
          oldText: '0.015',
          newText: '0.006',
          replaceAll: true,
        },
      ],
    } as never);
    expect(all).not.toHaveProperty('isError');
    expect((current.get().scenes[0]!.content as InteractiveContent).html).toBe(
      '<script>a(0.006); b(0.006); c(0.006);</script><p>Visible widget words</p>',
    );
    expect(all.details).toMatchObject({
      ops: [{ op: 'str_replace', path: '/content/html', occurrences: 3 }],
    });
  });

  it('str_replace rejects omitted-bytes placeholder fragments in oldText and newText', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const placeholder =
      '<image bytes omitted: image/png, 5000 bytes; read-only placeholder; to replace it, write a new media src/URL at this path>';
    const anchored = await patch.execute('anchor', {
      target: '/scenes/scene_widget',
      intent: 'Anchor on an omitted region',
      ops: [
        {
          op: 'str_replace',
          path: '/content/html',
          oldText: `src="${placeholder}"`,
          newText: 'src="https://example.com/new.png"',
        },
      ],
    } as never);
    expect(anchored).toMatchObject({ isError: true });
    expect(textOf(anchored)).toContain(
      'anchor contains an omitted-bytes placeholder from read_stage; it does not exist in the stored value',
    );
    expect(current.putScene).not.toHaveBeenCalled();

    const written = await patch.execute('write', {
      target: '/scenes/scene_widget',
      intent: 'Write a placeholder back',
      ops: [
        {
          op: 'str_replace',
          path: '/content/html',
          oldText: 'Visible widget words',
          newText: `<p><img src="${placeholder}"></p>`,
        },
      ],
    } as never);
    expect(written).toMatchObject({ isError: true });
    expect(textOf(written)).toContain('read-time placeholder');
    expect(current.putScene).not.toHaveBeenCalled();
  });

  it('str_replace requires a string field and reports the resolved type', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const number = await patch.execute('number', {
      target: '/scenes/scene_widget',
      intent: 'Replace inside a number field',
      ops: [
        {
          op: 'str_replace',
          path: '/content/widgetConfig/variables/0/max',
          oldText: '10',
          newText: '20',
        },
      ],
    } as never);
    expect(number).toMatchObject({ isError: true });
    expect(textOf(number)).toContain(
      'str_replace requires a string field; /content/widgetConfig/variables/0/max is number',
    );

    const missing = await patch.execute('missing', {
      target: '/scenes/scene_widget',
      intent: 'Replace inside a missing field',
      ops: [{ op: 'str_replace', path: '/content/html/typo', oldText: 'a', newText: 'b' }],
    } as never);
    expect(missing).toMatchObject({ isError: true });
    expect(textOf(missing)).toContain(
      'str_replace requires a string field; /content/html/typo is missing',
    );
    expect(current.putScene).not.toHaveBeenCalled();
  });

  it('rolls back the whole batch when a str_replace op fails mid-way', async () => {
    const current = state();
    const before = JSON.stringify(current.get());
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('patch', {
      target: '/scenes/scene_widget',
      intent: 'Atomic batch with a failing str_replace',
      ops: [
        { op: 'set', path: '/content/widgetConfig/description', value: 'Changed first' },
        { op: 'str_replace', path: '/content/html', oldText: 'nope-nope', newText: 'x' },
      ],
    } as never);
    expect(result).toMatchObject({ isError: true, details: { failedOp: 2 } });
    expect(current.putScene).not.toHaveBeenCalled();
    expect(JSON.stringify(current.get())).toBe(before);
  });

  it('str_replace with an empty newText deletes the anchor', async () => {
    const current = state();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('patch', {
      target: '/scenes/scene_widget',
      intent: 'Drop the unused style block',
      ops: [
        {
          op: 'str_replace',
          path: '/content/html',
          oldText: '<style>.hidden{}</style>',
          newText: '',
        },
      ],
    } as never);
    expect(result).not.toHaveProperty('isError');
    expect((current.get().scenes[2]!.content as InteractiveContent).html).toBe(
      '<html><body>Visible widget words</body></html>',
    );
  });

  it('rejects a full read-only placeholder ASSEMBLED ACROSS str_replace ops (final-state guard)', async () => {
    const scene = slideScene();
    (scene.content as SlideContent).canvas.elements.unshift({
      id: 'image-1',
      type: 'image',
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      rotate: 0,
      fixedRatio: true,
      src: 'https://cdn.example.com/real.png',
    } as unknown as SlideContent['canvas']['elements'][number]);
    const current = state(course([scene]));
    const before = JSON.stringify(current.get());
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('patch', {
      target: '/scenes/1',
      intent: 'Assemble a placeholder across two ops',
      ops: [
        {
          op: 'str_replace',
          path: '/content/canvas/elements/0/src',
          oldText: 'https://cdn.example.com/real.png',
          newText: '<image bytes omitted:',
        },
        {
          op: 'str_replace',
          path: '/content/canvas/elements/0/src',
          oldText: 'omitted:',
          newText:
            'omitted: image/png, 9999 bytes; read-only placeholder; to replace it, write a new media src/URL at this path>',
        },
      ],
    } as never);
    expect(result).toMatchObject({ isError: true, details: { failedOp: 2 } });
    expect(textOf(result)).toContain('read-only media placeholder');
    // Nothing persisted: the real src survives byte-for-byte.
    expect(current.putScene).not.toHaveBeenCalled();
    expect(JSON.stringify(current.get())).toBe(before);
    expect((current.get().scenes[0]!.content as SlideContent).canvas.elements[0]).toMatchObject({
      src: 'https://cdn.example.com/real.png',
    });
  });

  it('requires intent and at least one op at the schema layer', () => {
    expect(Check(PATCH_COURSE_SCHEMA, { target: '/scenes/1', ops: [{ op: 'remove' }] })).toBe(
      false,
    );
    expect(Check(PATCH_COURSE_SCHEMA, { target: '/scenes/1', intent: 'Change', ops: [] })).toBe(
      false,
    );
    expect(Check(READ_COURSE_SCHEMA, { detail: 'source', offset: -1 })).toBe(false);
    expect(
      Check(PATCH_COURSE_SCHEMA, {
        target: '/scenes/1',
        intent: 'Change',
        ops: [{ op: 'str_replace', path: '/content/html', oldText: '', newText: 'y' }],
      }),
    ).toBe(false);
  });
});

/** A slide carrying every text-bearing element kind plus legacy line data. */
function richSlideScene(): Scene {
  const scene = slideScene();
  (scene.content as SlideContent).canvas.elements.push(
    {
      id: 'el-shape',
      type: 'shape',
      left: 0,
      top: 100,
      width: 200,
      height: 100,
      rotate: 0,
      viewBox: [200, 100],
      path: 'M 0 0 L 200 0 L 200 100 L 0 100 Z',
      fixedRatio: false,
      fill: '#eee',
      text: {
        content: '<p>Shape <strong>bold</strong> words</p>',
        defaultFontName: 'Inter',
        defaultColor: '#111',
        align: 'middle',
      },
    },
    // Lines commonly carry `rotate` in stored data even though the DSL line
    // type omits it.
    {
      id: 'el-line',
      type: 'line',
      left: 0,
      top: 300,
      width: 2,
      rotate: 0,
      start: [0, 0],
      end: [100, 0],
      style: 'solid',
      color: '#000',
      points: ['', ''],
    } as never,
    {
      id: 'el-table',
      type: 'table',
      left: 300,
      top: 100,
      width: 300,
      height: 100,
      rotate: 0,
      outline: { width: 1, style: 'solid', color: '#000' },
      colWidths: [0.5, 0.5],
      cellMinHeight: 30,
      data: [
        [
          { id: 'c00', colspan: 1, rowspan: 1, text: 'Mass' },
          { id: 'c01', colspan: 1, rowspan: 1, text: 'Weight' },
        ],
      ],
    },
    {
      id: 'el-latex',
      type: 'latex',
      left: 0,
      top: 400,
      width: 100,
      height: 40,
      rotate: 0,
      latex: 'E = mc^2',
    },
    {
      id: 'el-code',
      type: 'code',
      left: 600,
      top: 300,
      width: 300,
      height: 100,
      rotate: 0,
      language: 'python',
      lines: [
        { id: 'l1', content: 'print("hi")' },
        { id: 'l2', content: 'x = 1' },
      ],
    },
  );
  return scene;
}

function richState() {
  return state(course([richSlideScene()]));
}

function slideElements(current: ReturnType<typeof state>) {
  return (current.get().scenes[0]!.content as SlideContent).canvas.elements;
}

describe('patch_stage robustness', () => {
  it('lets a background patch through when an unrelated element carries legacy fields', async () => {
    const scene = richSlideScene();
    // Legacy data the closed schema would reject on its own.
    Object.assign((scene.content as SlideContent).canvas.elements[0]!, { legacyFlag: true });
    const current = state(course([scene]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('bg', {
      target: '/scenes/1',
      intent: 'Darken the background',
      ops: [
        { op: 'set', path: '/content/canvas/background', value: { type: 'solid', color: '#000' } },
      ],
    } as never);
    expect(result).not.toHaveProperty('isError');
    expect((current.get().scenes[0]!.content as SlideContent).canvas.background).toEqual({
      type: 'solid',
      color: '#000',
    });
  });

  it('still rejects violations the patch introduces, per the element’s own type', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('bad-line', {
      target: '/scenes/1',
      intent: 'Give the line a label',
      ops: [{ op: 'set', path: '/content/canvas/elements/2/label', value: 'x' }],
    } as never);
    expect(result).toMatchObject({ isError: true });
    expect(textOf(result)).toContain('canvas/elements/2 (line): unexpected property "label"');
    expect(textOf(result)).not.toContain('defaultFontName');
    expect(current.putScene).not.toHaveBeenCalled();
    // `rotate` on a stored line is accepted outright.
    expect(validateSlideCanvas((richSlideScene().content as SlideContent).canvas)).toEqual([]);
  });

  it('read_stage text view emits writable field-level pointers', async () => {
    const current = richState();
    const read = tool(dslTools(current.store), 'read_stage');
    const view = JSON.parse(
      textOf(await read.execute('text', { path: '/scenes/1', detail: 'text' } as never)),
    ) as { entries: Array<{ path: string; text: string; html?: boolean }> };
    const byPath = Object.fromEntries(view.entries.map((entry) => [entry.path, entry]));
    expect(byPath['/content/canvas/elements/0/content']).toMatchObject({
      text: 'Hello AI',
      html: true,
    });
    expect(byPath['/content/canvas/elements/1/text/content']?.text).toBe('Shape bold words');
    expect(byPath['/content/canvas/elements/3/data/0/1/text']?.text).toBe('Weight');
    expect(byPath['/content/canvas/elements/4/latex']?.text).toBe('E = mc^2');
    expect(byPath['/content/canvas/elements/5/lines/1/content']?.text).toBe('x = 1');
    expect(byPath['/actions/0/text']?.text).toBe('Welcome');
    expect(view.entries.some((entry) => entry.path.includes('/visible/'))).toBe(false);

    const actions = JSON.parse(
      textOf(await read.execute('actions', { path: '/scenes/1/actions', detail: 'text' } as never)),
    ) as { entries: Array<{ path: string }> };
    expect(actions.entries.map((entry) => entry.path)).toEqual(['/actions/0/text']);

    // Every pointer the view shows is writable as-is.
    const patch = tool(dslTools(current.store), 'patch_stage');
    const written = await patch.execute('cell', {
      target: '/scenes/1',
      intent: 'Rename a column',
      ops: [
        {
          op: 'str_replace',
          path: '/content/canvas/elements/3/data/0/1/text',
          oldText: 'Weight',
          newText: 'Force',
        },
      ],
    } as never);
    expect(written).not.toHaveProperty('isError');
  });

  it('lists the element’s real string fields when str_replace targets a missing field', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('missing-field', {
      target: '/scenes/1',
      intent: 'Edit the shape label',
      ops: [
        {
          op: 'str_replace',
          path: '/content/canvas/elements/1/content',
          oldText: 'Shape',
          newText: 'Box',
        },
      ],
    } as never);
    expect(result).toMatchObject({ isError: true });
    expect(textOf(result)).toContain('/content/canvas/elements/1/content is missing');
    expect(textOf(result)).toContain('String fields under /content/canvas/elements/1');
    expect(textOf(result)).toContain('/content/canvas/elements/1/text/content');
  });

  it('explains a missing anchor with the closest excerpt, markup, and other fields', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const paraphrased = await patch.execute('paraphrase', {
      target: '/scenes/1',
      intent: 'Fix wording',
      ops: [
        {
          op: 'str_replace',
          path: '/content/canvas/elements/1/text/content',
          oldText: 'Shape bold word',
          newText: 'x',
        },
      ],
    } as never);
    expect(textOf(paraphrased)).toContain('anchor text not found');
    expect(textOf(paraphrased)).toContain('HTML markup');
    expect(textOf(paraphrased)).toContain('closest stored text');

    const elsewhere = await patch.execute('elsewhere', {
      target: '/scenes/1',
      intent: 'Fix wording',
      ops: [
        {
          op: 'str_replace',
          path: '/content/canvas/elements/0/content',
          oldText: 'Welcome',
          newText: 'Hi',
        },
      ],
    } as never);
    expect(textOf(elsewhere)).toContain('the anchor occurs verbatim in /actions/0/text');
    expect(current.putScene).not.toHaveBeenCalled();
  });

  it('diagnoses newline escaping in a path-less patch without writing it', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const anchor = 'first line\nsecond line';
    const setup = await patch.execute('setup', {
      target: '/scenes/1',
      intent: 'Set text',
      ops: [{ op: 'set', path: '/actions/0/text', value: anchor }],
    } as never);
    expect(setup).not.toHaveProperty('isError');
    current.putScene.mockClear();
    const failed = await patch.execute('escaped', {
      target: '/scenes/1',
      intent: 'Edit text',
      ops: [{ op: 'str_replace', oldText: anchor.replaceAll('\n', '\\n'), newText: 'updated' }],
    } as never);
    expect(failed).toMatchObject({ isError: true });
    expect(textOf(failed)).toContain('literal backslash+n');
    expect(textOf(failed)).toContain('/actions/0/text');
    expect(current.putScene).not.toHaveBeenCalled();
    const retried = await patch.execute('exact', {
      target: '/scenes/1',
      intent: 'Edit text',
      ops: [{ op: 'str_replace', oldText: anchor, newText: 'updated' }],
    } as never);
    expect(retried).not.toHaveProperty('isError');
  });

  it('resolves str_replace without path to the single field holding the anchor', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('no-path', {
      target: '/scenes/1',
      intent: 'Fix the formula',
      ops: [{ op: 'str_replace', oldText: 'mc^2', newText: 'm c^2' }],
    } as never);
    expect(result).not.toHaveProperty('isError');
    expect(textOf(result)).toContain(
      'op 1: str_replace path resolved to /content/canvas/elements/4/latex',
    );
    expect(slideElements(current)[4]).toMatchObject({ latex: 'E = m c^2' });

    const ambiguous = await patch.execute('ambiguous', {
      target: '/scenes/1',
      intent: 'Rename',
      ops: [{ op: 'str_replace', oldText: 'We', newText: 'Wee' }],
    } as never);
    expect(textOf(ambiguous)).toContain('anchor text occurs in 2 fields');
    expect(textOf(ambiguous)).toContain('/content/canvas/elements/3/data/0/1/text');
    expect(textOf(ambiguous)).toContain('/actions/0/text');

    // Structural strings (ids, fonts, colors) are never path-less targets.
    const structural = await patch.execute('structural', {
      target: '/scenes/1',
      intent: 'Rename',
      ops: [{ op: 'str_replace', oldText: 'el-title', newText: 'el-x' }],
    } as never);
    expect(textOf(structural)).toContain('not found in any string field');

    const none = await patch.execute('none', {
      target: '/scenes/1',
      intent: 'Rename',
      ops: [{ op: 'str_replace', oldText: 'Welcom everyone', newText: 'Hi' }],
    } as never);
    expect(textOf(none)).toContain('not found in any string field');
    expect(textOf(none)).toContain('closest stored text is in /actions/0/text');
  });

  it('appends with set at index == length and explains shifted indices', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const appended = await patch.execute('append', {
      target: '/scenes/1',
      intent: 'Add narration',
      ops: [{ op: 'set', path: '/actions/1', value: { type: 'speech', text: 'More' } }],
    } as never);
    expect(appended).not.toHaveProperty('isError');
    expect(textOf(appended)).toContain('op 1: appended at index 1 (array had 1 items)');
    const actions = current.get().scenes[0]!.actions!;
    expect(actions).toHaveLength(2);
    // Actions are server-identified like elements: a missing id is assigned.
    expect(actions[1]).toMatchObject({ type: 'speech', text: 'More', id: expect.any(String) });

    const shifted = await patch.execute('shifted', {
      target: '/scenes/1',
      intent: 'Remove and recolor',
      ops: [
        { op: 'delete_element', elementId: 'el-shape' },
        { op: 'set', path: '/content/canvas/elements/5/color', value: '#f00' },
      ],
    } as never);
    expect(shifted).toMatchObject({ isError: true, details: { failedOp: 2 } });
    expect(textOf(shifted)).toContain('out of bounds (current length 5)');
    expect(textOf(shifted)).toContain('indices have shifted');
    expect(textOf(shifted)).toContain('0=el-title, 1=el-line');
  });

  it('keeps the server-owned id on a whole-element set and names changed ids', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const replaced = await patch.execute('replace', {
      target: '/scenes/1',
      intent: 'Rewrite the formula element',
      ops: [
        {
          op: 'set',
          path: '/content/canvas/elements/4',
          value: {
            type: 'latex',
            left: 0,
            top: 400,
            width: 120,
            height: 40,
            rotate: 0,
            latex: 'F = ma',
          },
        },
      ],
    } as never);
    expect(replaced).not.toHaveProperty('isError');
    expect(slideElements(current)[4]).toMatchObject({ id: 'el-latex', latex: 'F = ma' });

    const retyped = await patch.execute('retype', {
      target: '/scenes/1',
      intent: 'Swap element kind',
      ops: [
        {
          op: 'set',
          path: '/content/canvas/elements/4',
          value: { id: 'el-new', type: 'text' },
        },
      ],
    } as never);
    expect(textOf(retyped)).toContain('added "el-new"; removed "el-latex"');

    // Carrying another element's id is a reorder/swap attempt: rejected, not
    // silently re-identified (animations and actions target ids).
    const elements = slideElements(current);
    const swapped = await patch.execute('swap', {
      target: '/scenes/1',
      intent: 'Swap two elements',
      ops: [
        { op: 'set', path: '/content/canvas/elements/0', value: elements[1] },
        { op: 'set', path: '/content/canvas/elements/1', value: elements[0] },
      ],
    } as never);
    expect(swapped).toMatchObject({ isError: true, details: { failedOp: 1 } });
    expect(textOf(swapped)).toContain(
      'carries id "el-shape" of the element at index 1; elements cannot be reordered',
    );
    expect(slideElements(current)[0]!.id).toBe('el-title');
  });

  it('fully validates a changed canvas field and names the offending item', async () => {
    const scene = richSlideScene();
    const canvas = (scene.content as SlideContent).canvas;
    const valid = {
      id: 'anim-1',
      elId: 'el-title',
      effect: 'fadeIn',
      type: 'in',
      duration: 500,
      trigger: 'click',
    } as const;
    const legacy = { ...valid, id: 'anim-2', legacyFlag: true };
    canvas.animations = [valid, legacy] as never;
    const current = state(course([scene]));
    const patch = tool(dslTools(current.store), 'patch_stage');

    // Untouched legacy animations do not block an unrelated edit.
    const unrelated = await patch.execute('bg', {
      target: '/scenes/1',
      intent: 'Darken the background',
      ops: [
        { op: 'set', path: '/content/canvas/background', value: { type: 'solid', color: '#000' } },
      ],
    } as never);
    expect(unrelated).not.toHaveProperty('isError');

    // Touching the animations array revalidates all of it, with a precise
    // pointer to the item the model must fix.
    const shifted = await patch.execute('shift', {
      target: '/scenes/1',
      intent: 'Drop the first animation',
      ops: [{ op: 'remove', path: '/content/canvas/animations/0' }],
    } as never);
    expect(shifted).toMatchObject({ isError: true });
    expect(textOf(shifted)).toContain('canvas/animations/0: unexpected property "legacyFlag"');
  });

  it('rejects invalid values moved or duplicated within a changed field', async () => {
    const scene = richSlideScene();
    const canvas = (scene.content as SlideContent).canvas;
    canvas.theme.themeColors = ['#2563eb', 42 as unknown as string];
    const current = state(course([scene]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    const duplicated = await patch.execute('theme-dup', {
      target: '/scenes/1',
      intent: 'Add a theme color',
      ops: [{ op: 'set', path: '/content/canvas/theme/themeColors/2', value: 42 }],
    } as never);
    expect(duplicated).toMatchObject({ isError: true });
    expect(textOf(duplicated)).toContain('canvas/theme/themeColors/1: must be string');
    expect(textOf(duplicated)).toContain('canvas/theme/themeColors/2: must be string');

    const chart = {
      id: 'el-chart',
      type: 'chart',
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      rotate: 0,
      chartType: 'bar',
      themeColors: ['#000'],
      data: { labels: [42], legends: [], series: [] },
    };
    const before = { ...canvas, theme: { ...canvas.theme, themeColors: ['#000'] } };
    const withChart = (data: unknown) =>
      ({ ...before, elements: [{ ...chart, data }] }) as unknown as typeof canvas;
    expect(
      validateSlideCanvas(
        withChart({ labels: [], legends: [42], series: [] }),
        withChart(chart.data),
      ),
    ).toEqual(['canvas/elements/0/data/legends/0 (chart): must be string']);
  });

  it('fully validates a changed table and names the offending cell', async () => {
    const scene = richSlideScene();
    const table = (scene.content as SlideContent).canvas.elements[3] as unknown as {
      data: Array<Array<Record<string, unknown>>>;
    };
    table.data[0]![1]!.legacyFlag = true;
    const current = state(course([scene]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    const removed = await patch.execute('cell-shift', {
      target: '/scenes/1',
      intent: 'Drop the first cell',
      ops: [{ op: 'remove', path: '/content/canvas/elements/3/data/0/0' }],
    } as never);
    expect(removed).toMatchObject({ isError: true });
    expect(textOf(removed)).toContain(
      'canvas/elements/3/data/0/0 (table): unexpected property "legacyFlag"',
    );
  });

  it('runs identity and schema checks on str_replace into slide content', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const retype = await patch.execute('retype', {
      target: '/scenes/1',
      intent: 'Bad edit',
      ops: [
        {
          op: 'str_replace',
          path: '/content/canvas/elements/1/text/align',
          oldText: 'middle',
          newText: 'mid',
        },
      ],
    } as never);
    expect(retype).toMatchObject({ isError: true, details: { failedOp: 1 } });
    expect(textOf(retype)).toContain('canvas/elements/1/text/align (shape)');

    const reid = await patch.execute('reid', {
      target: '/scenes/1',
      intent: 'Bad edit',
      ops: [
        {
          op: 'str_replace',
          path: '/content/canvas/elements/0/id',
          oldText: 'title',
          newText: 'x',
        },
      ],
    } as never);
    expect(textOf(reid)).toContain('cannot add, remove, or change element ids');
    expect(current.putScene).not.toHaveBeenCalled();
  });

  it('keeps the action id on a whole-action set and clears stale audio', async () => {
    const scene = richSlideScene();
    scene.actions = [
      { id: 'act-1', type: 'speech', text: 'Welcome', audioId: 'asset-old' },
      { id: 'act-2', type: 'speech', text: 'Next' },
    ] as never;
    const current = state(course([scene]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    const replaced = await patch.execute('replace-action', {
      target: '/scenes/1',
      intent: 'Rewrite narration',
      ops: [
        {
          op: 'set',
          path: '/actions/0',
          value: { type: 'speech', text: 'Hello again', audioId: 'asset-old' },
        },
      ],
    } as never);
    expect(replaced).not.toHaveProperty('isError');
    const action = current.get().scenes[0]!.actions![0]!;
    expect(action).toMatchObject({ id: 'act-1', text: 'Hello again' });
    expect(action).not.toHaveProperty('audioId');

    const swapped = await patch.execute('swap-action', {
      target: '/scenes/1',
      intent: 'Swap narration',
      ops: [{ op: 'set', path: '/actions/0', value: { id: 'act-2', type: 'speech', text: 'x' } }],
    } as never);
    expect(textOf(swapped)).toContain('carries id "act-2" of the action at index 1');
  });

  it('does not let a patch substitute the audio of a different line', async () => {
    const scene = richSlideScene();
    scene.actions = [
      { id: 'act-1', type: 'speech', text: 'Welcome', audioId: 'asset-first' },
      { id: 'act-2', type: 'speech', text: 'Next', audioId: 'asset-next' },
    ];
    const current = state(course([scene]));
    const result = await tool(dslTools(current.store), 'patch_stage').execute('swap-audio', {
      target: '/scenes/1',
      intent: 'Reuse the second line',
      ops: [{ op: 'set', path: '/actions/0/audioId', value: 'asset-next' }],
    } as never);
    expect(result).not.toHaveProperty('isError');
    const actions = current.get().scenes[0]!.actions!;
    expect(actions[0]).not.toHaveProperty('audioId');
    expect(actions[1]).toMatchObject({ audioId: 'asset-next' });
  });

  it('keeps audio only when the batch-start action with the same id has the same text', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const changed = await patch.execute('reuse-changed', {
      target: '/scenes/1',
      intent: 'Rewrite narration',
      ops: [
        { op: 'remove', path: '/actions/0' },
        {
          op: 'set',
          path: '/actions/0',
          value: { id: 'act-1', type: 'speech', text: 'Different', audioId: 'asset-old' },
        },
      ],
    } as never);
    expect(changed).not.toHaveProperty('isError');
    expect(current.get().scenes[0]!.actions![0]).not.toHaveProperty('audioId');

    const fresh = state(course([richSlideScene()]));
    const freshPatch = tool(dslTools(fresh.store), 'patch_stage');
    const unchanged = await freshPatch.execute('reuse-same', {
      target: '/scenes/1',
      intent: 'Re-add narration',
      ops: [
        { op: 'remove', path: '/actions/0' },
        {
          op: 'set',
          path: '/actions/0',
          value: { id: 'act-1', type: 'speech', text: 'Welcome', audioId: 'asset-old' },
        },
      ],
    } as never);
    expect(unchanged).not.toHaveProperty('isError');
    expect(fresh.get().scenes[0]!.actions![0]).toMatchObject({ audioId: 'asset-old' });
  });

  it('rejects an appended action that reuses an existing id', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    for (const path of ['/actions/1', '/actions/-']) {
      const result = await patch.execute('dup-action', {
        target: '/scenes/1',
        intent: 'Add narration',
        ops: [{ op: 'set', path, value: { id: 'act-1', type: 'speech', text: 'More' } }],
      } as never);
      expect(result).toMatchObject({ isError: true });
      expect(textOf(result)).toContain('duplicate action ids "act-1"');
    }
    expect(current.putScene).not.toHaveBeenCalled();
  });

  it('drops audio on speech actions with a new or missing id after a whole-array set', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('replace-all', {
      target: '/scenes/1',
      intent: 'Rewrite narration',
      ops: [
        {
          op: 'set',
          path: '/actions',
          value: [
            { type: 'speech', text: 'Hello again', audioId: 'asset-old', audioUrl: 'u' },
            { id: 'act-new', type: 'speech', text: 'More', audioId: 'asset-old' },
          ],
        },
      ],
    } as never);
    expect(result).not.toHaveProperty('isError');
    const actions = current.get().scenes[0]!.actions!;
    expect(actions[0]).toMatchObject({ id: expect.any(String), text: 'Hello again' });
    for (const action of actions) {
      expect(action).not.toHaveProperty('audioId');
      expect(action).not.toHaveProperty('audioUrl');
    }
  });

  it('reports a bad action list instead of throwing on null actions', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('null-action', {
      target: '/scenes/1',
      intent: 'Replace narration',
      ops: [{ op: 'set', path: '/actions', value: [null, { type: 'speech', text: 'x' }] }],
    } as never);
    expect(result).toMatchObject({ isError: true });
    expect(current.putScene).not.toHaveBeenCalled();
  });

  it('accepts /content/elements as the canonical /content/canvas/elements and says so', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const result = await patch.execute('alias', {
      target: '/scenes/1',
      intent: 'Recolor title',
      ops: [{ op: 'set', path: '/content/elements/0/defaultColor', value: '#f00' }],
    } as never);
    expect(result).not.toHaveProperty('isError');
    expect(textOf(result)).toContain(
      'path /content/elements/0/defaultColor read as /content/canvas/elements/0/defaultColor',
    );
    expect(slideElements(current)[0]).toMatchObject({ defaultColor: '#f00' });
  });

  it('infers a missing op only when unambiguous and hints remove for valueless set', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const inferred = await patch.execute('infer', {
      target: '/scenes/1',
      intent: 'Mixed edits',
      ops: [
        { path: '/content/canvas/elements/0/defaultColor', value: '#0f0' },
        {
          path: '/content/canvas/elements/4/latex',
          oldText: 'mc^2',
          newText: 'mc^3',
        },
        { elementId: 'el-code' },
      ],
    } as never);
    expect(inferred).not.toHaveProperty('isError');
    expect(textOf(inferred)).toContain('op 1: op inferred as set');
    expect(textOf(inferred)).toContain('op 2: op inferred as str_replace');
    expect(textOf(inferred)).toContain('op 3: op inferred as delete_element');
    expect(slideElements(current).map((element) => element.id)).not.toContain('el-code');

    const ambiguous = await patch.execute('ambiguous', {
      target: '/scenes/1',
      intent: 'Unclear',
      ops: [{ path: '/content/canvas/elements/0/fill' }],
    } as never);
    expect(textOf(ambiguous)).toContain('op is missing and cannot be inferred');

    const valueless = await patch.execute('valueless', {
      target: '/scenes/1',
      intent: 'Clear fill',
      ops: [{ op: 'set', path: '/content/canvas/elements/0/fill' }],
    } as never);
    expect(textOf(valueless)).toContain('to clear a field use op:"remove"');
  });

  it('fills renderer defaults on add_element but never invents text content', async () => {
    const current = richState();
    const patch = tool(dslTools(current.store), 'patch_stage');
    const added = await patch.execute('add', {
      target: '/scenes/1',
      intent: 'Add a caption',
      ops: [
        {
          op: 'add_element',
          element: {
            type: 'text',
            left: 0,
            top: 500,
            width: 300,
            height: 40,
            content: '<p>Caption</p>',
          },
        },
      ],
    } as never);
    expect(added).not.toHaveProperty('isError');
    expect(slideElements(current).at(-1)).toMatchObject({
      content: '<p>Caption</p>',
      rotate: 0,
      defaultFontName: expect.any(String),
      defaultColor: expect.any(String),
    });

    const empty = await patch.execute('add-empty', {
      target: '/scenes/1',
      intent: 'Add a caption',
      ops: [
        {
          op: 'add_element',
          element: { type: 'text', left: 0, top: 500, width: 300, height: 40 },
        },
      ],
    } as never);
    expect(textOf(empty)).toContain('element (text): missing required property "content"');

    // A supplied path keeps its own coordinate space: viewBox is not derived.
    const shape = {
      type: 'shape',
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      path: 'M 0 0 L 1 0 L 1 1 Z',
    };
    const pathOnly = await patch.execute('add-path', {
      target: '/scenes/1',
      intent: 'Add a triangle',
      ops: [{ op: 'add_element', element: shape }],
    } as never);
    expect(textOf(pathOnly)).toContain('element (shape): missing required property "viewBox"');
    const { path: _path, ...box } = shape;
    const boxOnly = await patch.execute('add-box', {
      target: '/scenes/1',
      intent: 'Add a box',
      ops: [{ op: 'add_element', element: box }],
    } as never);
    expect(boxOnly).not.toHaveProperty('isError');
    expect(slideElements(current).at(-1)).toMatchObject({ viewBox: [200, 100] });
  });
});

describe('grep_stage', () => {
  it('matches case-insensitively and maps NFKC-expanded matches to original offsets', async () => {
    const scene = slideScene();
    scene.title = 'prefix ＡＩ suffix';
    const current = state(course([scene]));
    const grep = tool(dslTools(current.store), 'grep_stage');
    const result = await grep.execute('grep', { query: 'ai', scope: 'text' } as never);
    const details = result.details as {
      hits: Array<{ start: number; end: number; snippet: string }>;
    };
    expect(details.hits.length).toBeGreaterThanOrEqual(2);
    const fullWidth = details.hits.find((hit) => hit.snippet.includes('ＡＩ'))!;
    const source = 'prefix ＡＩ suffix\nHello AI\nWelcome';
    expect(source.slice(fullWidth.start, fullWidth.end)).toBe('ＡＩ');
  });

  it('folds per grapheme cluster: a decomposed e+combining-acute matches a precomposed é query', async () => {
    const scene = slideScene();
    ((scene.content as SlideContent).canvas.elements[0] as PPTTextElement).content =
      '<p>cafe\u0301</p>';
    const current = state(course([scene]));
    const grep = tool(dslTools(current.store), 'grep_stage');
    const result = await grep.execute('grep', { query: 'é', scope: 'text' } as never);
    const details = result.details as {
      hits: Array<{ start: number; end: number; snippet: string }>;
    };
    expect(details.hits.length).toBeGreaterThanOrEqual(1);
    // The scene's combined visible text: title, the slide element, the action.
    const source = 'ＡＩ 开场\ncafe\u0301\nWelcome';
    const hit = details.hits.find((h) => h.snippet.includes('cafe'))!;
    // The hit's span covers the whole original cluster (e + combining accent).
    expect(source.slice(hit.start, hit.end)).toBe('e\u0301');
  });

  it('foldNfkcCaseWithOffsets composes combining sequences and keeps cluster-boundary spans', () => {
    // Direct probe of the exported fold: decomposed and precomposed forms fold
    // to the same value, and every folded code unit maps to the WHOLE original
    // cluster (so a match always slices valid original text).
    const decomposed = foldNfkcCaseWithOffsets('cafe\u0301');
    expect(decomposed.value).toBe('café');
    expect('cafe\u0301'.normalize('NFKC')).toBe('café');
    expect(decomposed.value.indexOf('é')).toBe(3);
    expect('cafe\u0301'.slice(decomposed.originalStarts[3]!, decomposed.originalEnds[3]!)).toBe(
      'e\u0301',
    );

    // A cluster that EXPANDS under NFKC maps both folded units to the same
    // original cluster span (ligature ﬁ → fi: 'o'+'ﬁ'+'ce' folds to 'ofice').
    const ligature = foldNfkcCaseWithOffsets('oﬁce');
    expect(ligature.value).toBe('ofice');
    expect(ligature.originalStarts[1]).toBe(1);
    expect(ligature.originalStarts[2]).toBe(1);
    expect(ligature.originalEnds[1]).toBe(2);
    expect(ligature.originalEnds[2]).toBe(2);
  });

  it('foldNfkcCaseWithOffsets folds Greek Σ/ς/σ to the same σ (R2-P2-2)', () => {
    // Unicode case folding: an uppercase ΟΣ, a word-final ς and a medial σ
    // must all search as σ, regardless of the word context a per-grapheme
    // lowercase can never see.
    expect(foldNfkcCaseWithOffsets('ΟΣ').value).toBe('οσ');
    expect(foldNfkcCaseWithOffsets('ος').value).toBe('οσ');
    expect(foldNfkcCaseWithOffsets('λόγος').value).toBe('λόγοσ');
    expect(foldNfkcCaseWithOffsets('σ').value).toBe('σ');
  });

  it('matches an uppercase Greek ΟΣ against a lowercase ος query with correct offsets (R2-P2-2)', async () => {
    const scene = slideScene();
    scene.title = 'ΟΣ 开场';
    const current = state(course([scene]));
    const grep = tool(dslTools(current.store), 'grep_stage');
    const result = await grep.execute('grep', { query: 'ος', scope: 'text' } as never);
    const details = result.details as {
      hits: Array<{ start: number; end: number; snippet: string }>;
    };
    expect(details.hits.length).toBeGreaterThanOrEqual(1);
    const source = 'ΟΣ 开场\nHello AI\nWelcome';
    const hit = details.hits.find((h) => h.snippet.includes('ΟΣ'))!;
    expect(source.slice(hit.start, hit.end)).toBe('ΟΣ');
  });

  it('matches a word-final ς source against a medial σ query (R2-P2-2)', async () => {
    const scene = slideScene();
    scene.title = 'λόγος 开场';
    const current = state(course([scene]));
    const grep = tool(dslTools(current.store), 'grep_stage');
    const result = await grep.execute('grep', { query: 'σ', scope: 'text' } as never);
    const details = result.details as {
      hits: Array<{ start: number; end: number; snippet: string }>;
    };
    expect(details.hits.length).toBeGreaterThanOrEqual(1);
    const source = 'λόγος 开场\nHello AI\nWelcome';
    const hit = details.hits.find((h) => h.snippet.includes('ς'))!;
    expect(source.slice(hit.start, hit.end)).toBe('ς');
  });

  it('returns a cursor on truncation and continuation concatenates to the full scan', async () => {
    const scenes = Array.from({ length: 35 }, (_, index) => {
      const scene = slideScene(index + 1, `scene_${index + 1}`);
      scene.title = `needle page ${index + 1}`;
      ((scene.content as SlideContent).canvas.elements[0] as PPTTextElement).content =
        '<p>plain</p>';
      scene.actions = [];
      return scene;
    });
    const current = state(course(scenes));
    const grep = tool(dslTools(current.store), 'grep_stage');
    const first = await grep.execute('first', { query: 'needle' } as never);
    expect(first.details).toMatchObject({ truncated: true, cursor: expect.any(String) });
    const firstDetails = first.details as { hits: unknown[]; cursor: string };
    expect(firstDetails.hits).toHaveLength(30);
    const second = await grep.execute('second', {
      query: 'needle',
      cursor: firstDetails.cursor,
    } as never);
    const secondDetails = second.details as { hits: unknown[]; truncated: boolean };
    expect(secondDetails.hits).toHaveLength(5);
    expect(secondDetails.truncated).toBe(false);
    expect([...firstDetails.hits, ...secondDetails.hits]).toHaveLength(35);
  });

  it('declares query bounds and rejects a cursor used with another query', async () => {
    expect(Check(GREP_COURSE_SCHEMA, { query: '' })).toBe(false);
    expect(Check(GREP_COURSE_SCHEMA, { query: 'x'.repeat(201) })).toBe(false);
    const current = state(
      course(Array.from({ length: 35 }, (_, i) => slideScene(i + 1, `scene_${i}`))),
    );
    const grep = tool(dslTools(current.store), 'grep_stage');
    const first = await grep.execute('first', { query: 'hello' } as never);
    const cursor = (first.details as { cursor: string }).cursor;
    const mismatch = await grep.execute('mismatch', { query: 'other', cursor } as never);
    expect(mismatch).toMatchObject({ isError: true });
  });
});

describe('DSL course-tool wiring', () => {
  const deps = (store: CourseStore) => ({
    store,
    stageAccess: async () => OWNED,
    onCheckpoint: () => undefined,
  });

  it('registers generation and DSL tools while excluding legacy editors', () => {
    const current = state();
    const tools = buildDslCourseToolset(deps(current.store));
    const names = tools.map((item) => item.name);
    for (const name of ['read_stage', 'patch_stage', 'grep_stage']) {
      expect(names).toContain(name);
      expect(buildCourseAllowlist()).toContain(name);
    }
    // The stage-level CRUD is a separate curriculum toolset the runner
    // registers beside the DSL tools; both feed the one allowlist.
    for (const name of ['create_stage', 'read_stage_outline']) {
      expect(buildCourseAllowlist()).toContain(name);
    }
    for (const name of [
      'generate_scene',
      'list_scenes',
      'generate_actions',
      'duplicate_scene',
      'import_pptx',
      'generate_image',
      'generate_tts',
      'edit_deck',
    ]) {
      expect(names).toContain(name);
      expect(buildCourseAllowlist()).toContain(name);
    }
    for (const name of [
      'read_scene',
      'edit_slide',
      'edit_quiz',
      'edit_widget',
      'edit_actions',
      'edit_pbl',
      'set_roster',
    ]) {
      expect(names).not.toContain(name);
      expect(buildCourseAllowlist()).not.toContain(name);
    }
    expect(tool(tools, 'patch_stage')).toMatchObject({ executionMode: 'sequential' });
    expect(tool(tools, 'read_stage')).not.toHaveProperty('executionMode');
    expect(tool(tools, 'grep_stage')).not.toHaveProperty('executionMode');
    expect(tool(tools, 'list_course_issues')).not.toHaveProperty('executionMode');
    expect(new Set(names)).toEqual(
      new Set([
        'generate_scene',
        'list_scenes',
        'generate_actions',
        'duplicate_scene',
        'import_pptx',
        'generate_image',
        'generate_tts',
        'edit_deck',
        'read_stage',
        'patch_stage',
        'grep_stage',
        'list_course_issues',
      ]),
    );
  });

  it('injects generic DSL compatibility guidance into every runner prompt', () => {
    expect(buildRunnerCoursePrompt({}).includes(DSL_TOOLS_PROMPT)).toBe(true);
    expect(DSL_TOOLS_PROMPT).toContain('stage-dsl');
    expect(DSL_TOOLS_PROMPT).toContain('/scenes/<1-based order|sceneId>');
    expect(DSL_TOOLS_PROMPT).toContain('Start with detail:"tree" to see structure');
    expect(DSL_TOOLS_PROMPT).toContain('prefer grep_stage over paging with offset');
  });

  it('points a new course without a chosen skill at stage-design before planning', () => {
    const prompt = buildRunnerCoursePrompt({});
    expect(prompt).toContain(
      'When the user asks for a new course and has not chosen a skill, read the `stage-design` skill before planning; topic skills build on it.',
    );
  });
});

describe('grep_stage source scope searches the bounded projection (R6-P2-6)', () => {
  it('large inline media bytes never enter the searched source', async () => {
    const bigBytes = `UNIQUE-MEDIA-NEEDLE-${'A'.repeat(120_000)}`;
    const scene = slideScene();
    (
      scene.content as unknown as {
        canvas: { elements: { type: string; id: string; src?: string }[] };
      }
    ).canvas.elements.push({
      type: 'image',
      id: 'img-big',
      src: `data:image/png;base64,${bigBytes}`,
    });
    const s = state(course([scene]));
    const grep = tool(dslTools(s.store), 'grep_stage');

    // A needle that only exists inside the omitted media bytes: unreachable,
    // because the projection replaced those bytes before serialization.
    const insideMedia = (await grep.execute('c1', {
      stageId: 'stage-test',
      query: 'UNIQUE-MEDIA-NEEDLE',
      scope: 'source',
    } as never)) as { details: { hits: unknown[] } };
    expect(insideMedia.details.hits).toHaveLength(0);

    // The placeholder marker IS findable — proof the projection (the same
    // source read_stage serves) is what got searched.
    const placeholder = (await grep.execute('c2', {
      stageId: 'stage-test',
      query: 'bytes omitted',
      scope: 'source',
    } as never)) as { details: { hits: unknown[] } };
    expect(placeholder.details.hits.length).toBeGreaterThan(0);

    // Non-media source content stays searchable.
    const normal = (await grep.execute('c3', {
      stageId: 'stage-test',
      query: 'canvas-1',
      scope: 'source',
    } as never)) as { details: { hits: unknown[] } };
    expect(normal.details.hits.length).toBeGreaterThan(0);
  });
});

describe('list_course_issues', () => {
  type Listed = {
    isError?: boolean;
    details: {
      total: number;
      truncated: boolean;
      issues: Array<Record<string, unknown>>;
    };
  };
  const unvoiced = {
    ...slideScene(2, 'scene_unvoiced'),
    title: 'Unvoiced',
    actions: [{ id: 'act-2', type: 'speech', text: 'No voice yet' }],
  } as Scene;
  const dangling = {
    ...slideScene(3, 'scene_cue'),
    title: 'Cue',
    actions: [
      { id: 'act-3', type: 'speech', text: 'Look here', audioId: 'asset-3' },
      { id: 'cue-3', type: 'spotlight', elementId: 'el-gone' },
    ],
  } as Scene;
  // Out of page order on purpose: the list follows the pages, not the array.
  const issuesCourse = () => course([dangling, slideScene(1, 'scene_ok'), unvoiced]);
  const listIssues = async (
    store: CourseStore,
    params: Record<string, unknown> = {},
    capabilities?: { isAvailable: (capability: string) => boolean },
  ) =>
    (await tool(
      buildDslCourseTools({
        store,
        stageAccess: async () => OWNED,
        onCheckpoint: () => undefined,
        ...(capabilities ? { capabilities: capabilities as never } : {}),
      }),
      'list_course_issues',
    ).execute('issues', params)) as Listed;

  it('lists the current issues page by page and drops one once its cause is fixed', async () => {
    const current = state(issuesCourse());
    const first = await listIssues(current.store);
    expect(first.isError).toBeUndefined();
    expect(first.details).toMatchObject({ total: 2, truncated: false });
    expect(first.details.issues).toEqual([
      {
        kind: 'speech-without-audio',
        severity: 'warning',
        scenePath: '/scenes/scene_unvoiced',
        page: 2,
        order: 2,
        title: 'Unvoiced',
        actionId: 'act-2',
        // The server cannot see a browser's device cache: said, not guessed.
        note: 'possibly local audio',
      },
      {
        kind: 'dangling-cue',
        severity: 'warning',
        scenePath: '/scenes/scene_cue',
        page: 3,
        order: 3,
        title: 'Cue',
        actionId: 'cue-3',
        elementId: 'el-gone',
      },
    ]);

    await current.putScene('stage-test', {
      ...unvoiced,
      actions: [{ id: 'act-2', type: 'speech', text: 'No voice yet', audioId: 'asset-2' }],
    } as Scene);
    const after = await listIssues(current.store);
    expect(after.details.issues.map((issue) => issue.kind)).toEqual(['dangling-cue']);
  });

  it('labels only legacy-eligible narration as possibly local audio', async () => {
    const invalidated = {
      ...unvoiced,
      actions: [{ id: 'act-2', type: 'speech', text: 'Edited', audioInvalidated: true }],
    } as Scene;
    const listed = await listIssues(state(course([invalidated])).store);
    expect(listed.details.issues).toEqual([
      expect.not.objectContaining({ note: expect.anything() }),
    ]);
  });

  it('does not report missing narration when the run cannot synthesize speech', async () => {
    const withoutTts = await listIssues(
      state(issuesCourse()).store,
      {},
      {
        isAvailable: (capability) => capability !== 'tts',
      },
    );
    expect(withoutTts.details.issues.map((issue) => issue.kind)).toEqual(['dangling-cue']);
    const withTts = await listIssues(
      state(issuesCourse()).store,
      {},
      {
        isAvailable: () => true,
      },
    );
    expect(withTts.details.issues.map((issue) => issue.kind)).toEqual([
      'speech-without-audio',
      'dangling-cue',
    ]);
  });

  it('narrows to one page and refuses a page that is not there', async () => {
    const current = state(issuesCourse());
    const one = await listIssues(current.store, { sceneId: 'scene_cue' });
    expect(one.details.issues).toEqual([expect.objectContaining({ kind: 'dangling-cue' })]);
    const clean = await listIssues(current.store, { sceneId: 'scene_ok' });
    expect(clean.details).toMatchObject({ total: 0, issues: [] });
    const missing = await listIssues(current.store, { sceneId: 'scene_nowhere' });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain('scene_nowhere');
  });

  it('bounds the list and says how many there are', async () => {
    const crowded = {
      ...slideScene(1, 'scene_crowded'),
      actions: Array.from({ length: 60 }, (_, index) => ({
        id: `empty-${index}`,
        type: 'speech',
        text: ' ',
      })),
    } as Scene;
    const listed = await listIssues(state(course([crowded])).store);
    expect(listed.details).toMatchObject({ total: 60, truncated: true });
    expect(listed.details.issues).toHaveLength(50);
  });
});

/**
 * Cross-owner isolation through the run's OWNER-BOUND store and the
 * three-state owner probe.
 *
 * These tests drive the reference's tool-layer contract over PGlite through
 * the actual tool entry points: every stageId-bearing course/DSL tool is
 * owner-gated by `withOwnerStageAuthorization` before it touches the store, so
 * a FOREIGN stage is refused with the not-yours message on read, patch, AND
 * grep — the reference treats the whole open-domain course toolset as
 * owner-scoped, and only the owner's own tools read it.
 */
describe('cross-owner isolation (owner-scoped store)', () => {
  let db: PGlite;

  class PGlitePool {
    constructor(readonly database: PGlite) {}

    query(text: string, params?: unknown[]) {
      return this.database.query(text, params);
    }

    async connect() {
      return {
        query: (text: string, params?: unknown[]) => this.database.query(text, params),
        release() {},
      };
    }
  }

  function ownerStore(ownerId: string): CourseStore {
    // The same seam the runner uses: the owner-bound document store claims
    // `stage_meta` inside its create transaction, so a stage minted through
    // `create_stage` is immediately visible to `probeStageAccess`.
    return withPlainJsonDocumentWrites(
      createOwnerBoundDocumentStore({
        pool: new PGlitePool(db),
        ownerId,
        validateScene: validateAppScene,
        validateStage: validateAppStage,
      }),
    ) as unknown as CourseStore;
  }

  function toolsFor(ownerId: string, sessionId: string) {
    const store = ownerStore(ownerId);
    const stageAccess = (stageId: string) => probeStageAccess(ownerId, stageId, db);
    const dsl = buildDslCourseToolset({
      store,
      stageAccess,
      onCheckpoint: () => undefined,
      sessionId,
    });
    const curriculum = buildCurriculumTools({
      store,
      ownerId,
      sessionId,
      stageAccess,
    });
    const run = (toolList: AgentTool<never, never>[], name: string) => {
      const found = toolList.find((item) => item.name === name);
      if (!found) throw new Error(`missing tool ${name}`);
      return found;
    };
    return {
      store,
      readStage: run(dsl, 'read_stage'),
      patchStage: run(dsl, 'patch_stage'),
      grepStage: run(dsl, 'grep_stage'),
      listIssues: run(dsl, 'list_course_issues'),
      createStage: run(curriculum, 'create_stage'),
      renameStage: run(curriculum, 'rename_stage'),
      generateScene: run(dsl, 'generate_scene'),
    };
  }

  beforeEach(async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureDocumentSchema(db);
    await ensureStageMetaSchema(db);
    // The server ensures the asset schema alongside the document schema and
    // builds every document store as a reference writer, so a harness that
    // stands in for the server has to provision both halves.
    await ensureAssetSchema(db);
  });

  afterEach(async () => {
    await db.close();
  });

  it('stops directing the agent to create a course after its owner deletes it between writes', async () => {
    await ensurePBLProjectSchema(db);
    const alice = toolsFor('anon:alice', 'session-alice');
    const create = () => alice.createStage.execute('create', { title: 'Tides' } as never);
    const { stageId } = (await create()).details as { stageId: string };
    const rename = () =>
      alice.renameStage.execute('rename', { stageId, name: 'Ocean tides' } as never);
    expect(await rename()).not.toHaveProperty('isError', true);
    await alice.store.deleteDocument(stageId);

    const refusal = {
      isError: true,
      content: [
        {
          type: 'text',
          text: expect.stringMatching(/user deleted.*Stop working.*Do not recreate/),
        },
      ],
    };
    expect(
      await alice.generateScene.execute('generate', {
        stageId,
        order: 1,
        title: 'Tides',
        type: 'slide',
        brief: 'Explain tides.',
      } as never),
    ).toMatchObject(refusal);
    expect(await rename()).toMatchObject(refusal);
    expect(await alice.readStage.execute('read', { stageId } as never)).toMatchObject(refusal);
    expect(await create()).toMatchObject(refusal);
    expect(await alice.store.listDocuments()).toEqual([]);
    expect(await probeStageAccess('anon:alice', stageId, db)).toEqual({ kind: 'tombstoned' });

    const bob = toolsFor('anon:bob', 'session-bob');
    expect(textOf(await bob.readStage.execute('foreign', { stageId } as never))).toContain(
      'was not found',
    );
  });

  it('refuses a foreign stage on read, patch, and grep; the owner still reads it', async () => {
    const alice = toolsFor('anon:alice', 'session-alice');
    const bob = toolsFor('anon:bob', 'session-bob');

    const created = (await alice.createStage.execute('call-1', {
      title: 'Alice stage',
      brief: 'mine',
    } as never)) as { details: { stageId: string }; isError?: boolean };
    expect(created.isError).toBeUndefined();
    const stageId = created.details.stageId;

    // Holding the id does NOT grant tool access: every course/DSL tool is
    // owner-gated, so Bob's read of Alice's stage is refused with the single
    // not-yours message the reference uses, and the store is never touched.
    const refusalShape = {
      isError: true,
      details: { refused: true, stageId },
      content: [
        {
          type: 'text',
          text: 'The stage was not found, or does not belong to this session user. Use list_folder_stages to see the stages you can work on.',
        },
      ],
    };
    const foreignRead = (await bob.readStage.execute('read-1', { stageId } as never)) as {
      isError?: boolean;
      content: { type: string; text: string }[];
      details?: Record<string, unknown>;
    };
    expect(foreignRead).toMatchObject(refusalShape);

    const foreignPatch = (await bob.patchStage.execute('patch-1', {
      stageId,
      target: '/scenes/1',
      intent: 'Tamper with a foreign stage',
      ops: [{ op: 'set', path: '/actions', value: [] }],
    } as never)) as { isError?: boolean };
    expect(foreignPatch).toMatchObject(refusalShape);

    const foreignGrep = (await bob.grepStage.execute('grep-1', {
      stageId,
      query: 'Alice',
    } as never)) as { isError?: boolean };
    expect(foreignGrep).toMatchObject(refusalShape);

    const foreignIssues = (await bob.listIssues.execute('issues-1', { stageId } as never)) as {
      isError?: boolean;
    };
    expect(foreignIssues).toMatchObject(refusalShape);

    // The document is untouched — the refusal happened before any IO.
    await expect(alice.store.loadDocument(stageId)).resolves.toMatchObject({
      stage: { id: stageId, name: 'Alice stage' },
    });

    // Alice's own tools read the stage through the same probe.
    const ownRead = (await alice.readStage.execute('read-2', { stageId } as never)) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(ownRead.isError).toBeUndefined();
    expect(JSON.parse(ownRead.content[0]!.text)).toMatchObject({
      stage: { id: stageId, name: 'Alice stage' },
    });
    const ownIssues = (await alice.listIssues.execute('issues-2', { stageId } as never)) as {
      isError?: boolean;
      details: { stageId: string };
    };
    expect(ownIssues.isError).toBeUndefined();
    expect(ownIssues.details.stageId).toBe(stageId);
  });

  it('each owner list contains only that owner’s stage', async () => {
    const alice = toolsFor('anon:alice', 'session-alice');
    const bob = toolsFor('anon:bob', 'session-bob');

    const created = (await alice.createStage.execute('call-1', {
      title: 'Shared? No.',
    } as never)) as { details: { stageId: string } };
    const stageId = created.details.stageId;

    // Bob mints his OWN stage with the same tool; ids derive from
    // (sessionId, callId), so a different session never collides.
    const bobCreated = (await bob.createStage.execute('call-1', {
      title: 'Bob stage',
    } as never)) as { details: { stageId: string }; isError?: boolean };
    expect(bobCreated.isError).toBeUndefined();
    expect(bobCreated.details.stageId).not.toBe(stageId);

    // Direct reads resolve by id; library listings remain owner-filtered.
    const bobList = await bob.store.loadDocument(bobCreated.details.stageId);
    expect(bobList?.stage.name).toBe('Bob stage');
    expect(bobList?.stage.id).not.toBe(stageId);
    const aliceList = await alice.store.loadDocument(stageId);
    expect(aliceList?.stage.name).toBe('Shared? No.');
    expect(await bob.store.listDocuments()).toHaveLength(1);
    expect(await alice.store.listDocuments()).toHaveLength(1);
  });
});

it('allows unrelated text edits on a slide with imported chart formatting', async () => {
  const initial = course();
  const canvas = (initial.scenes[0].content as SlideContent).canvas;
  canvas.elements.push({
    type: 'chart',
    id: 'imported-chart',
    left: 10,
    top: 100,
    width: 400,
    height: 200,
    rotate: 0,
    chartType: 'bar',
    themeColors: ['#ff0000'],
    data: { labels: ['A'], legends: ['B'], series: [[40]] },
    options: { stack: true, percentStack: true },
    importedStyle: {
      series: [
        {
          fill: '#ff0000',
          pointFills: {
            '0': {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: '#ff0000' },
                { offset: 1, color: '#ffffff' },
              ],
            },
          },
          pointImages: { '0': 'data:image/png;base64,AA==' },
          showValue: false,
        },
      ],
      categoryAxis: { show: true, gridlines: false },
      valueAxis: { min: 0, max: 1, numberFormat: '0%' },
      gapWidth: 100,
      plotArea: { x: 0, y: 0, w: 1, h: 1 },
    },
  });
  const current = state(initial);
  const patch = tool(dslTools(current.store), 'patch_stage');
  const result = await patch.execute('edit-chart-slide', {
    target: '/scenes/scene_slide',
    intent: 'Edit unrelated text',
    ops: [{ op: 'set', path: '/content/canvas/elements/0/defaultColor', value: '#f00' }],
  } as never);
  expect(result).not.toHaveProperty('isError');
  expect(current.putScene).toHaveBeenCalledTimes(1);
});

// ── resolveCoursePath accepts any exact scene id ──────────────────────────

it('list_course_issues and read_stage / patch_stage work with a plain nanoid scene', async () => {
  // Simulate a scene whose id was assigned by the editor (not scene-/scene_).
  const nanoidSceneId = 'V7q4bPxK2m'; // plausible nanoid, no scene-/scene_ prefix
  const nanoidScene: Scene = {
    id: nanoidSceneId,
    stageId: 'stage-test',
    type: 'slide',
    title: 'Nano scene',
    order: 1,
    content: {
      type: 'slide',
      canvas: {
        id: 'c-nano',
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: { backgroundColor: '#fff', themeColors: [], fontColor: '#333', fontName: 'Arial' },
        elements: [],
      },
    },
    actions: [], // empty-actions issue
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Scene;
  const initial = course([nanoidScene]);
  const current = state(initial);
  const list = tool(dslTools(current.store), 'list_course_issues');
  const listResult = await list.execute('list-nano', {});
  expect(listResult).not.toHaveProperty('isError');
  const listed = JSON.parse((listResult as { content: Array<{ text: string }> }).content[0]!.text);
  expect(listed.issues).toHaveLength(1);
  expect(listed.issues[0].kind).toBe('empty-actions');
  const scenePath = listed.issues[0].scenePath as string;
  expect(scenePath).toBe(`/scenes/${nanoidSceneId}`);

  // read_stage with the returned scenePath must succeed.
  const read = tool(dslTools(current.store), 'read_stage');
  const readResult = await read.execute('read-nano', { path: scenePath });
  expect(readResult).not.toHaveProperty('isError');

  // patch_stage with the same path must succeed.
  const patch = tool(dslTools(current.store), 'patch_stage');
  const patchResult = await patch.execute('patch-nano', {
    target: scenePath,
    intent: 'add speech action',
    ops: [
      {
        op: 'set',
        path: '/actions/0',
        value: { id: 'speech-new', type: 'speech', text: 'Hi', audioId: 'x' },
      },
    ],
  });
  expect(patchResult).not.toHaveProperty('isError');
  expect(current.putScene).toHaveBeenCalledTimes(1);
});

// ── list_course_issues marks generating media ─────────────────────────────

it('list_course_issues marks media-not-generated as generating while a job is running', async () => {
  const ref = 'gen_vid_test123';
  const elemId = 'el-video';
  const videoScene: Scene = {
    id: 'scene_vid',
    stageId: 'stage-test',
    type: 'slide',
    title: 'Video page',
    order: 1,
    content: {
      type: 'slide',
      canvas: {
        id: 'c-vid',
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: { backgroundColor: '#fff', themeColors: [], fontColor: '#333', fontName: 'Arial' },
        elements: [
          {
            id: elemId,
            type: 'video',
            left: 0,
            top: 0,
            width: 100,
            height: 100,
            rotate: 0,
            src: ref,
            fixedRatio: true,
          },
        ],
      },
    },
    actions: [{ id: 's1', type: 'speech', text: 'Hi', audioId: 'x' }],
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Scene;
  const current = state(course([videoScene]));
  const list = tool(
    buildDslCourseTools({
      store: current.store,
      stageAccess: async () => OWNED,
      onCheckpoint: () => undefined,
      readVideos: async () => new Map([[ref, 'generating' as const]]),
    }),
    'list_course_issues',
  );
  const result = await list.execute('list-vid', {});
  expect(result).not.toHaveProperty('isError');
  const listed = JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text);
  expect(listed.issues).toHaveLength(1);
  expect(listed.issues[0].kind).toBe('media-not-generated');
  expect(listed.issues[0].note).toBe('generating');
});

describe('patch_stage sizing authority', () => {
  const base = '/content/canvas/elements/0';
  const overflow = { key: 'v1:' + 'a'.repeat(64), left: 0, right: 0, top: 0, bottom: 0 };
  function fixture() {
    const scene = slideScene();
    const canvas = (scene.content as SlideContent).canvas;
    const original = { ...canvas.elements[0]!, height: 182 };
    Object.assign(canvas.elements[0]!, { height: 182, autoHeight: true, textOverflow: overflow });
    const current = state(course([scene]));
    const patch = tool(dslTools(current.store), 'patch_stage');
    return {
      original,
      canvas,
      read: () => (current.get().scenes[0]!.content as SlideContent).canvas.elements[0],
      run: (...ops: unknown[]) =>
        patch.execute('change', {
          target: '/scenes/' + scene.id,
          intent: 'Adjust title',
          ops,
        } as never),
    };
  }
  it.each(['autoHeight', 'textOverflow', 'element', 'canvas', 'height', 'key'])(
    'atomically rejects %s override',
    async (key) => {
      const { run, read, original, canvas } = fixture();
      const before = structuredClone(read());
      const op =
        key === 'element'
          ? { op: 'set', path: base, value: original }
          : key === 'canvas'
            ? { op: 'set', path: '/content/canvas', value: { ...canvas, elements: [original] } }
            : key === 'height'
              ? { op: 'set', path: base + '/height', value: 400 }
              : key === 'key'
                ? { op: 'set', path: base + '/textOverflow/key', value: 'v1:' + 'b'.repeat(64) }
                : { op: 'remove', path: base + '/' + key };
      expect(await run({ op: 'set', path: base + '/top', value: 42 }, op)).toMatchObject({
        isError: true,
      });
      expect(read()).toEqual(before);
    },
  );
  it.each([
    ['content', '<p>New</p>'],
    ['width', 200],
    ['defaultFontName', 'Arial'],
    ['left', 95],
    ['defaultColor', '#f00'],
  ] as const)('handles changes to %s', async (key, value) => {
    const { run, read } = fixture();
    expect(await run({ op: 'set', path: base + '/' + key, value })).not.toHaveProperty('isError');
    expect(read()).toMatchObject({ [key]: value, autoHeight: true, height: 182 });
    if (key === 'left' || key === 'defaultColor')
      expect(read()).toHaveProperty('textOverflow', overflow);
    else expect(read()).not.toHaveProperty('textOverflow');
  });
});
