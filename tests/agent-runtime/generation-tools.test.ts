import { describe, expect, it, vi } from 'vitest';
import { Value } from 'typebox/value';
import type { AgentTool } from '@earendil-works/pi-agent-core';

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
import type { Scene, SlideContent } from '@/lib/types/stage';
import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';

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

  it('declares design as an optional look brief for slide and interactive pages, apart from the content fields', () => {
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
    expect(design).toContain('course-wide visual style the agent fixed, restated per page');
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

  it('rejects design on quiz and pbl pages without writing anything', async () => {
    const current = state(document([]));
    const aiCall = vi.fn();
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    for (const type of ['quiz', 'pbl'] as const) {
      const response = await generate.execute('call', {
        stageId: 'stage-test',
        order: 1,
        title: 'Check',
        type,
        brief: 'Check understanding',
        design: 'Two columns',
      } as never);
      expect(response).toMatchObject({
        isError: true,
        details: { error: 'design-requires-slide-or-interactive' },
      });
      expect(aiCall).not.toHaveBeenCalled();
      expect(current.get()?.scenes).toHaveLength(0);
    }
  });

  it('threads design into the content prompt for interactive pages', async () => {
    const current = state(document([]));
    const users: string[] = [];
    let calls = 0;
    const aiCall = vi.fn(async (_system: string, user: string) => {
      calls += 1;
      users.push(user);
      return calls === 1
        ? '<!DOCTYPE html><html><head></head><body><div>Simulation</div></body></html>'
        : '[]';
    });
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    const response = await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Simulation',
      type: 'interactive',
      widgetType: 'simulation',
      brief: 'Interactive simulation',
      design: 'Dark charcoal background #121212 with emerald accent #10b981',
    } as never);
    expect(response).not.toMatchObject({ isError: true });
    expect(users[0]).toContain('## Course Visual Style');
    expect(users[0]).toContain('Dark charcoal background #121212 with emerald accent #10b981');
    expect(users[0]).toContain(
      'Follow this style for page background, panels, text and accent colours:',
    );
  });

  it('generates an interactive page without the visual style section when no design is given', async () => {
    const current = state(document([]));
    const users: string[] = [];
    let calls = 0;
    const aiCall = vi.fn(async (_system: string, user: string) => {
      calls += 1;
      users.push(user);
      return calls === 1
        ? '<!DOCTYPE html><html><head></head><body><div>Simulation</div></body></html>'
        : '[]';
    });
    const generate = find(buildGenerationTools(deps(current.store, { aiCall })), 'generate_scene');
    await generate.execute('call', {
      stageId: 'stage-test',
      order: 1,
      title: 'Simulation',
      type: 'interactive',
      widgetType: 'simulation',
      brief: 'Interactive simulation',
    } as never);
    expect(users[0]).toBeDefined();
    expect(users[0]).not.toContain('Course Visual Style');
  });

  it('tells the agent to keep one course-wide design style across slide designs', () => {
    const guidance = DSL_TOOLS_PROMPT;
    expect(guidance).toContain('It holds how the page looks: the course style restated in full');
    expect(guidance).toContain('settle one design style for the whole course');
    for (const part of ['palette', 'type scale', 'title placement', 'layout grammar']) {
      expect(guidance).toContain(part);
    }
    expect(guidance).toContain('keep that same style on every slide');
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

  it('duplicates the project design with a new scene ID and no learner history', async () => {
    const source = { ...legacyPBLSceneFixture, stageId: 'stage-test', order: 1 };
    const current = state(document([source]));
    const duplicate = find(buildGenerationTools(deps(current.store)), 'duplicate_scene');
    await duplicate.execute('duplicate-project', {
      stageId: 'stage-test',
      templateSceneId: source.id,
      targetOrder: 2,
    } as never);
    const [original, copy] = current.get()!.scenes;
    expect(original.content).toEqual(legacyPBLSceneFixture.content);
    expect(copy.id).not.toBe(source.id);
    expect(copy.content).not.toHaveProperty('projectConfig');
    expect(copy.content).toMatchObject({
      projectV2: {
        title: source.title,
        uiPhase: 'hero',
        threads: [{ messages: [] }],
        milestones: [{ status: 'active', microtasks: [{ status: 'todo' }] }, { status: 'locked' }],
      },
    });
  });

  it('makes duplicate_scene idempotent for a replayed call id', async () => {
    const source = slide('source', 1);
    if (source.content.type !== 'slide') throw Error();
    const { createDefaultTextElement } = await import('@/lib/edit/slide-edit-elements');
    const frame = { ...createDefaultTextElement('x'), height: 182 };
    source.content.canvas.elements = [
      {
        ...frame,
        autoHeight: true,
        textOverflow: { key: 'v1:' + 'a'.repeat(64), left: 0, right: 0, top: 0, bottom: 0 },
      },
    ];
    const current = state(document([source]));
    const duplicate = find(buildGenerationTools(deps(current.store)), 'duplicate_scene');
    const params = { stageId: 'stage-test', templateSceneId: 'source', targetOrder: 2 };
    await duplicate.execute('same-call', params as never);
    const replay = await duplicate.execute('same-call', params as never);
    expect(current.get()?.scenes).toHaveLength(2);
    expect(replay.details).toMatchObject({ replay: true });
    expect(current.get()?.scenes[1]?.content).toMatchObject({ canvas: { elements: [frame] } });
    const copy = current.get()?.scenes[1]?.content;
    if (copy?.type !== 'slide') throw Error();
    expect(copy.canvas.elements).toEqual([frame]);
    expect(current.get()?.scenes[0]?.content).toEqual(source.content);
  });

  it('copies the actions with duplicate_scene only when asked, without the narration audio', async () => {
    const source = slide('source', 1);
    source.actions = [
      {
        id: 's1',
        type: 'speech',
        text: 'Look here.',
        audioId: 'ast_1',
        audioUrl: 'ast_1',
      } as never,
      { id: 'f1', type: 'spotlight', elementId: 'title' },
    ];
    const current = state(document([source]));
    const duplicate = find(buildGenerationTools(deps(current.store)), 'duplicate_scene');
    const params = { stageId: 'stage-test', templateSceneId: 'source' };
    await duplicate.execute('plain', { ...params, targetOrder: 2 } as never);
    const answer = await duplicate.execute('full', {
      ...params,
      targetOrder: 3,
      includeActions: true,
    } as never);

    const [first, plain, full] = current.get()!.scenes;
    expect(first!.actions).toEqual(source.actions);
    expect(plain!.actions).toEqual([]);
    expect(full!.actions).toEqual([
      { id: expect.any(String), type: 'speech', text: 'Look here.' },
      { id: expect.any(String), type: 'spotlight', elementId: 'title' },
    ]);
    const ids = full!.actions!.map((action) => action.id);
    expect(new Set([...ids, 's1', 'f1']).size).toBe(4);
    expect(answer.details).toMatchObject({ actions: 2 });
    expect(answer.content[0]).toMatchObject({ text: expect.stringContaining('generate_tts') });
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

  it('does not restore older page content when generate_tts writes narration after a concurrent edit', async () => {
    const page = slide('a', 1, 'Intro');
    page.actions = [{ id: 'speech-1', type: 'speech', text: 'Hello there' }];
    page.content = {
      type: 'slide',
      canvas: {
        ...(page.content as SlideContent).canvas,
        elements: [{ id: 'el-1', type: 'text', content: 'original body' }],
      },
    } as Scene['content'];
    const current = state(document([page]));
    const synthesizeTts = vi.fn(async (input: { scene: Scene }) => {
      const live = current.get()!;
      const previous = live.scenes[0]!;
      live.scenes = [
        {
          ...previous,
          title: 'User title',
          content: {
            ...previous.content,
            canvas: {
              ...(previous.content as SlideContent).canvas,
              elements: [{ id: 'el-1', type: 'text', content: 'user body' }],
            },
          },
        } as Scene,
      ];
      const speech = input.scene.actions?.[0] as { audioId?: string; audioUrl?: string };
      speech.audioId = '/api/classroom-media/stage-test/media/tts-new.mp3';
      speech.audioUrl = speech.audioId;
      return { available: true, changed: true, generated: 1, skipped: 0, failed: [] };
    });
    const tools = buildDslCourseToolset(deps(current.store, { synthesizeTts }));
    await find(tools, 'generate_tts').execute('tts', {
      stageId: 'stage-test',
      order: 1,
    } as never);

    const persisted = current.get()!.scenes[0]!;
    expect(persisted.title).toBe('User title');
    expect((persisted.content as SlideContent).canvas.elements[0]).toMatchObject({
      content: 'user body',
    });
    expect(persisted.actions?.[0]).toMatchObject({
      id: 'speech-1',
      text: 'Hello there',
      audioId: '/api/classroom-media/stage-test/media/tts-new.mp3',
    });
  });

  it('includes the target stageId with persisted sceneActions on generate_tts success', async () => {
    const page = slide('scene-p1', 1, 'Intro');
    page.actions = [{ id: 'speech-1', type: 'speech', text: 'Hello there' }];
    const current = state(document([page]));
    const synthesizeTts = vi.fn(async (input: { scene: Scene }) => {
      const speech = input.scene.actions?.[0] as { audioId?: string; audioUrl?: string };
      speech.audioId = 'tts-new';
      speech.audioUrl = '/api/classroom-media/stage-test/audio/tts-new.mp3';
      return { available: true, changed: true, generated: 1, skipped: 0, failed: [] };
    });
    const response = await find(
      buildDslCourseToolset(deps(current.store, { synthesizeTts })),
      'generate_tts',
    ).execute('tts', { stageId: 'stage-test', order: 1 } as never);

    expect(response.details).toMatchObject({
      stageId: 'stage-test',
      sceneId: 'scene-p1',
    });
    expect((response.details as { sceneActions?: unknown }).sceneActions).toEqual([
      expect.objectContaining({
        id: 'speech-1',
        text: 'Hello there',
        audioId: 'tts-new',
      }),
    ]);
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
