import { describe, expect, it, vi } from 'vitest';
import { Check, Convert } from 'typebox/value';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { PPTTextElement, PPTVideoElement } from '@openmaic/dsl';
import {
  buildDslCourseToolset,
  type CourseDocument,
  type CourseStore,
} from '@/lib/server/agent-runtime/course-tools';
import { buildCourseAudioAndDeckTools } from '@/lib/server/agent-runtime/course-edit/tools';
import type { StageAccess } from '@/lib/server/agent-runtime/curriculum-tools';
import type {
  InteractiveContent,
  PBLContent,
  QuizContent,
  Scene,
  SlideContent,
} from '@/lib/types/stage';

const OWNED: StageAccess = { kind: 'owned', stage: { stageId: 'stage-test', name: 'Test course' } };

function existingSlide(id = 'scene-1', order = 1, title = 'Opening'): Scene {
  return {
    id,
    outlineId: `outline-${id}`,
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
          backgroundColor: '#ffffff',
          themeColors: ['#2563eb'],
          fontColor: '#111827',
          fontName: 'Inter',
        },
        elements: [],
      },
    },
    actions: [],
  } as Scene;
}

function makeCourse(scenes: Scene[] = [existingSlide()]): CourseDocument {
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
        id: scene.outlineId ?? `outline-${scene.id}`,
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

function makeState(initial = makeCourse()) {
  let doc = structuredClone(initial);
  const saveDocument = vi.fn(async (next: CourseDocument) => {
    doc = structuredClone(next);
  });
  const putScene = vi.fn(async (_stageId: string, scene: Scene) => {
    doc = {
      ...doc,
      scenes: doc.scenes.map((item) => (item.id === scene.id ? structuredClone(scene) : item)),
    };
  });
  const loadDocument = vi.fn(async (stageId: string) =>
    stageId === doc.stage.id ? structuredClone(doc) : null,
  );
  return {
    store: { loadDocument, saveDocument, putScene } as unknown as CourseStore,
    get: () => doc,
    saveDocument,
    putScene,
    loadDocument,
  };
}

function getEditDeck(
  store: CourseStore,
  extra: Partial<Parameters<typeof buildDslCourseToolset>[0]> = {},
) {
  const checkpoints: Array<Record<string, unknown>> = [];
  const tools = buildCourseAudioAndDeckTools({
    store,
    stageAccess: async () => OWNED,
    onCheckpoint: (info) => checkpoints.push(info as unknown as Record<string, unknown>),
    ...extra,
  });
  const found = tools.find((tool) => tool.name === 'edit_deck') as AgentTool;
  if (!found) throw new Error('missing edit_deck');
  return {
    tool: found,
    checkpoints,
    execute(params: Record<string, unknown>, signal?: AbortSignal) {
      return found.execute('call-edit-deck', { stageId: 'stage-test', ...params } as never, signal);
    },
  };
}

function textOf(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content[0]!.text;
}

describe('edit_deck op="insert" with initial content and actions', () => {
  it('does not restore an earlier page when inserting the next page after a concurrent edit', async () => {
    const current = makeState(makeCourse([existingSlide('s1', 1, 'First')]));
    const originalLoad = current.loadDocument.getMockImplementation()!;
    let loaded = false;
    current.loadDocument.mockImplementation(async (stageId: string) => {
      const snapshot = await originalLoad(stageId);
      if (!loaded) {
        loaded = true;
        const live = current.get().scenes[0]!;
        current.get().scenes[0] = {
          ...live,
          title: 'User edited first page',
          content: {
            ...live.content,
            canvas: {
              ...(live.content as SlideContent).canvas,
              elements: [{ id: 'el-user', type: 'text', content: 'user body' } as never],
            },
          },
        } as Scene;
      }
      return snapshot;
    });
    const { execute } = getEditDeck(current.store);

    const inserted = await execute({
      op: 'insert',
      atOrder: 2,
      title: 'Second',
      type: 'slide',
    });
    expect(inserted).not.toHaveProperty('isError');

    const first = current.get().scenes.find((scene) => scene.id === 's1');
    expect(first?.title).toBe('User edited first page');
    expect((first?.content as SlideContent).canvas.elements[0]).toMatchObject({
      content: 'user body',
    });
    expect(current.get().scenes.some((scene) => scene.title === 'Second')).toBe(true);
  });

  it('preserves backward-compatible blank stub insertion when content and actions are omitted', async () => {
    const current = makeState(makeCourse([existingSlide('s1', 1, 'First')]));
    const { execute, checkpoints } = getEditDeck(current.store);

    const inserted = await execute({
      op: 'insert',
      atOrder: 1,
      title: 'Blank Cover',
      type: 'slide',
    });
    expect(inserted).not.toHaveProperty('isError');
    expect(textOf(inserted)).toBe('Inserted page "Blank Cover" at order 1.');
    expect(inserted.details).toEqual({
      sceneId: expect.stringMatching(/^scene-/),
      order: 1,
    });
    expect(checkpoints).toHaveLength(1);
    const scenes = current.get().scenes;
    expect(scenes.map((scene) => [scene.order, scene.title])).toEqual([
      [1, 'Blank Cover'],
      [2, 'First'],
    ]);
    expect((scenes[0]!.content as SlideContent).canvas.elements).toEqual([]);
    expect(scenes[0]!.actions).toEqual([]);
  });

  it('exposes open object/array schemas for content and actions that preserve nested keys', () => {
    const current = makeState();
    const { tool } = getEditDeck(current.store);
    const payload = {
      stageId: 'stage-test',
      op: 'insert',
      type: 'slide',
      title: 'Overview',
      content: {
        elements: [
          {
            type: 'text',
            left: 40,
            top: 40,
            width: 600,
            height: 80,
            content: '<p>Lesson overview</p>',
          },
        ],
      },
      actions: [{ type: 'speech', text: 'Welcome to the overview.' }],
    };
    expect(Check(tool.parameters, payload)).toBe(true);
    expect(Convert(tool.parameters, structuredClone(payload))).toEqual(payload);
    expect(
      Check(tool.parameters, {
        stageId: 'stage-test',
        op: 'insert',
        content: '{"elements":[]}',
      }),
    ).toBe(false);
    expect(
      Check(tool.parameters, {
        stageId: 'stage-test',
        op: 'insert',
        actions: 'not-an-array',
      }),
    ).toBe(false);
  });

  it.each(['retitle', 'delete', 'reorder'] as const)(
    'rejects content and actions when op is %s without mutating the document',
    async (op) => {
      const current = makeState(makeCourse([existingSlide('s1', 1, 'First')]));
      const before = current.get();
      const { execute, checkpoints } = getEditDeck(current.store);

      const withContent = await execute({
        op,
        sceneId: 's1',
        title: 'Renamed',
        orderedIds: ['s1'],
        content: { elements: [] },
      });
      expect(withContent).toMatchObject({
        isError: true,
        details: { error: 'content-requires-insert', op },
      });

      const withActions = await execute({
        op,
        sceneId: 's1',
        title: 'Renamed',
        orderedIds: ['s1'],
        actions: [{ type: 'speech', text: 'Nope' }],
      });
      expect(withActions).toMatchObject({
        isError: true,
        details: { error: 'content-requires-insert', op },
      });

      expect(current.saveDocument).not.toHaveBeenCalled();
      expect(checkpoints).toHaveLength(0);
      expect(current.get()).toEqual(before);
    },
  );

  it('inserts a slide with full SlideContent, normalizes elements, assigns/preserves IDs, and echoes them', async () => {
    const current = makeState(makeCourse([existingSlide('s1', 1, 'Existing')]));
    const { execute, checkpoints } = getEditDeck(current.store);

    const response = await execute({
      op: 'insert',
      atOrder: 1,
      type: 'slide',
      title: 'Newton Laws',
      content: {
        type: 'slide',
        canvas: {
          background: { type: 'solid', color: '#f8fafc' },
          elements: [
            {
              id: 'el-hero-title',
              type: 'text',
              left: 60,
              top: 50,
              width: 880,
              height: 80,
              content: '<h1>First Law: <strong>Inertia</strong></h1>',
            },
            {
              type: 'shape',
              left: 60,
              top: 160,
              width: 400,
              height: 180,
              text: { content: '<p>Objects at rest stay at rest</p>' },
            },
            {
              type: 'latex',
              left: 520,
              top: 200,
              width: 300,
              height: 80,
              latex: '\\sum F = 0',
            },
          ],
        },
      },
      actions: [
        { type: 'spotlight', elementId: 'el-hero-title' },
        { type: 'speech', text: 'Let us begin with inertia.', audioId: 'forged-audio' },
      ],
    });

    expect(response).not.toHaveProperty('isError');
    expect(current.saveDocument).toHaveBeenCalledTimes(1);
    expect(checkpoints).toHaveLength(1);

    const inserted = current.get().scenes[0]!;
    expect(inserted.order).toBe(1);
    expect(inserted.title).toBe('Newton Laws');
    expect(current.get().scenes[1]!.order).toBe(2);

    const canvas = (inserted.content as SlideContent).canvas;
    expect(canvas.id).toMatch(/^slide-/);
    expect(canvas.background).toEqual({ type: 'solid', color: '#f8fafc' });
    expect(canvas.elements).toHaveLength(3);

    const [hero, card, formula] = canvas.elements;
    expect(hero).toMatchObject({
      id: 'el-hero-title',
      type: 'text',
      rotate: 0,
      defaultFontName: expect.any(String),
      defaultColor: expect.any(String),
    });
    expect(card?.id).toMatch(/^el-/);
    expect(card).toMatchObject({
      type: 'shape',
      viewBox: [400, 180],
      rotate: 0,
    });
    expect(formula?.id).toMatch(/^el-/);
    expect(formula).toMatchObject({
      type: 'latex',
      latex: '\\sum F = 0',
      html: expect.stringContaining('katex'),
    });

    const output = textOf(response);
    expect(output).toContain('Inserted page "Newton Laws" at order 1.');
    expect(output).toContain(
      'added text element "el-hero-title" at index 0 ("First Law: Inertia")',
    );
    expect(output).toContain(
      `added shape element ${JSON.stringify(card!.id)} at index 1 ("Objects at rest stay at rest")`,
    );
    expect(output).toContain(
      `added latex element ${JSON.stringify(formula!.id)} at index 2 ("\\\\sum F = 0")`,
    );
    expect(response.details).toMatchObject({
      sceneId: inserted.id,
      order: 1,
      elements: [
        { id: 'el-hero-title', type: 'text', index: 0, preview: 'First Law: Inertia' },
        {
          id: card!.id,
          type: 'shape',
          index: 1,
          preview: 'Objects at rest stay at rest',
        },
        { id: formula!.id, type: 'latex', index: 2, preview: '\\sum F = 0' },
      ],
    });

    expect(inserted.actions).toHaveLength(2);
    expect(inserted.actions?.[0]).toMatchObject({
      id: expect.stringMatching(/^action-/),
      type: 'spotlight',
      elementId: 'el-hero-title',
    });
    expect(inserted.actions?.[1]).toMatchObject({
      id: expect.stringMatching(/^action-/),
      type: 'speech',
      text: 'Let us begin with inertia.',
    });
    expect(inserted.actions?.[1]).not.toHaveProperty('audioId');
  });

  it('accepts shorthand slide canvas fields and reconciles already-settled video placeholders', async () => {
    const current = makeState(makeCourse([]));
    const { execute } = getEditDeck(current.store, {
      readVideos: async () =>
        new Map<string, 'generating' | { src: string; poster: string }>([
          ['gen_vid_settled', { src: 'ast_video_ready', poster: 'ast_poster_ready' }],
          ['gen_vid_inflight', 'generating' as const],
        ] as const),
    });
    const response = await execute({
      op: 'insert',
      title: 'Video Demo',
      content: {
        theme: { backgroundColor: '#0f172a', fontColor: '#f8fafc' },
        elements: [
          {
            type: 'video',
            left: 100,
            top: 80,
            width: 800,
            height: 450,
            mediaRef: 'gen_vid_settled',
          },
          {
            type: 'video',
            left: 100,
            top: 80,
            width: 800,
            height: 450,
            mediaRef: 'gen_vid_inflight',
          },
        ],
      },
    });

    expect(response).not.toHaveProperty('isError');
    const canvas = (current.get().scenes[0]!.content as SlideContent).canvas;
    expect(canvas.theme).toMatchObject({
      backgroundColor: '#0f172a',
      fontColor: '#f8fafc',
      fontName: 'Inter',
    });
    const [settledVideo, inflightVideo] = canvas.elements as PPTVideoElement[];
    expect(settledVideo).toMatchObject({
      type: 'video',
      autoplay: false,
      src: 'ast_video_ready',
      mediaRef: 'ast_video_ready',
      poster: 'ast_poster_ready',
    });
    expect(inflightVideo).toMatchObject({
      type: 'video',
      autoplay: false,
      mediaRef: 'gen_vid_inflight',
    });
  });

  it('inserts quiz, interactive (with runtime check feedback), and pbl pages in one turn', async () => {
    const current = makeState(makeCourse([]));
    const checkInteractiveRuntime = vi.fn(async (scene: Scene) => {
      // Called before saveDocument commits the interactive scene.
      expect(current.get().scenes.find((item) => item.id === scene.id)).toBeUndefined();
      return [{ phase: 'load' as const, message: 'ReferenceError: initSim is not defined' }];
    });
    const { execute } = getEditDeck(current.store, { checkInteractiveRuntime });

    const quizRes = await execute({
      op: 'insert',
      type: 'quiz',
      title: 'Concept Check',
      content: {
        questions: [
          {
            id: 'q1',
            type: 'single',
            question: 'What stays constant without net force?',
            options: [
              { label: 'Velocity', value: 'A' },
              { label: 'Acceleration', value: 'B' },
            ],
            answer: ['A'],
          },
        ],
      },
      actions: [{ type: 'speech', text: 'Try this question.' }],
    });
    expect(quizRes).not.toHaveProperty('isError');
    expect((current.get().scenes[0]!.content as QuizContent).questions).toHaveLength(1);

    const interactiveRes = await execute({
      op: 'insert',
      type: 'interactive',
      title: 'Force Lab',
      content: {
        html: '<!DOCTYPE html><html><script>function render(){publishState({summary:"Ready",state:{}})}</script><body><div id="lab"></div><script>initSim()</script></body></html>',
        widgetType: 'simulation',
        widgetConfig: { type: 'simulation', concept: 'force' },
      },
      actions: [{ type: 'widget_reveal', target: '#lab' }],
    });
    expect(interactiveRes).not.toHaveProperty('isError');
    expect(checkInteractiveRuntime).toHaveBeenCalledTimes(1);
    const html = (current.get().scenes[1]!.content as InteractiveContent).html;
    expect(html).toContain('function publishState(observation)');
    expect(checkInteractiveRuntime.mock.calls[0]![0].content).toMatchObject({ html });
    expect(textOf(interactiveRes)).toContain('ReferenceError: initSim is not defined');
    expect((current.get().scenes[1]!.content as InteractiveContent).widgetType).toBe('simulation');

    const pblRes = await execute({
      op: 'insert',
      type: 'pbl',
      title: 'Bridge Project',
      content: {
        projectV2: {
          title: 'Design a Truss Bridge',
          description: 'Model load distribution',
          submissions: [{ id: 'private-work' }],
          evaluations: [{ id: 'private-grade' }],
          roles: [{ id: 'role-coach', type: 'instructor', name: 'Engineering Coach' }],
          milestones: [
            {
              id: 'ms-1',
              title: 'Draft blueprint',
              order: 1,
              status: 'active',
              microtasks: [
                {
                  id: 'mt-1',
                  title: 'Calculate span ratio',
                  order: 1,
                  status: 'todo',
                  assignee: 'user',
                  hints: ['Start with dead load'],
                },
              ],
            },
          ],
        },
      },
    });
    expect(pblRes).not.toHaveProperty('isError');
    const pbl = (current.get().scenes[2]!.content as PBLContent).projectV2!;
    expect(pbl.title).toBe('Design a Truss Bridge');
    expect(pbl.threads).toEqual([{ agentId: 'role-coach', messages: [] }]);
    expect(pbl.submissions).toEqual([]);
    expect(pbl.evaluations).toEqual([]);
  });

  it('rejects invalid content or actions atomically before saveDocument', async () => {
    const current = makeState(makeCourse([existingSlide('s1', 1, 'Untouched')]));
    const snapshot = current.get();
    const { execute, checkpoints } = getEditDeck(current.store);
    const placeholder =
      '<image bytes omitted: image/png, 5000 bytes; read-only placeholder; to replace it, write a new media src/URL at this path>';

    const invalidCalls: Array<Record<string, unknown>> = [
      // Mismatched content.type on slide
      { op: 'insert', type: 'slide', content: { type: 'quiz', questions: [] } },
      // Missing required text content on slide element
      {
        op: 'insert',
        type: 'slide',
        content: { elements: [{ type: 'text', left: 0, top: 0, width: 100, height: 40 }] },
      },
      // Empty element id
      {
        op: 'insert',
        type: 'slide',
        content: {
          elements: [
            {
              id: '  ',
              type: 'text',
              left: 0,
              top: 0,
              width: 100,
              height: 40,
              content: '<p>x</p>',
            },
          ],
        },
      },
      // Duplicate element ids
      {
        op: 'insert',
        type: 'slide',
        content: {
          elements: [
            {
              id: 'dup',
              type: 'text',
              left: 0,
              top: 0,
              width: 100,
              height: 40,
              content: '<p>1</p>',
            },
            {
              id: 'dup',
              type: 'text',
              left: 0,
              top: 50,
              width: 100,
              height: 40,
              content: '<p>2</p>',
            },
          ],
        },
      },
      // Unknown slide canvas property
      { op: 'insert', type: 'slide', content: { bogusField: true } },
      // Read-time media placeholder in content
      {
        op: 'insert',
        type: 'slide',
        content: {
          elements: [{ type: 'image', left: 0, top: 0, width: 100, height: 100, src: placeholder }],
        },
      },
      // Invalid quiz field
      {
        op: 'insert',
        type: 'quiz',
        content: { questions: [{ id: 'q1', type: 'invalid_kind', question: 'Bad?' }] },
      },
      // Incomplete interactive HTML
      { op: 'insert', type: 'interactive', content: { html: '<!DOCTYPE html>' } },
      { op: 'insert', type: 'interactive', content: { html: '__PLACEHOLDER__' } },
      // Interactive HTML with broken inline JavaScript syntax
      {
        op: 'insert',
        type: 'interactive',
        content: {
          html: '<!DOCTYPE html><html><body><script>function broken( {</script></body></html>',
        },
      },
      // Empty PBL content
      { op: 'insert', type: 'pbl', content: {} },
      { op: 'insert', type: 'pbl', content: { projectConfig: { title: 'legacy' } } },
      { op: 'insert', type: 'pbl', content: { projectV2: { roles: [], milestones: [] } } },
      // Duplicate action ids
      {
        op: 'insert',
        type: 'slide',
        actions: [
          { id: 'act-1', type: 'speech', text: 'One' },
          { id: 'act-1', type: 'speech', text: 'Two' },
        ],
      },
      // Malformed speech action missing text
      {
        op: 'insert',
        type: 'slide',
        actions: [{ type: 'speech' }],
      },
    ];

    for (const call of invalidCalls) {
      const res = await execute(call);
      expect(res).toMatchObject({ isError: true });
    }

    expect(current.saveDocument).not.toHaveBeenCalled();
    expect(checkpoints).toHaveLength(0);
    expect(current.get()).toEqual(snapshot);
    expect((current.get().scenes[0]!.content as SlideContent).canvas.elements).toEqual(
      [] as PPTTextElement[],
    );
  });
});
