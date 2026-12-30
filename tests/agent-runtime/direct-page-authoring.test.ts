import { describe, expect, it, vi } from 'vitest';
import {
  buildCourseAllowlist,
  buildDslCourseToolset,
} from '@/lib/server/agent-runtime/course-tools';
import type { CourseDocument, CourseStore } from '@/lib/server/agent-runtime/course-tools';
import { generateImagePromptBlock } from '@/lib/server/agent-runtime/generate-image';
import { materialsPromptBlock } from '@/lib/server/agent-runtime/material-prompt';
import { buildRunnerCoursePrompt } from '@/lib/server/agent-runtime/runner-contract';
import { isDirectPageAuthoringEnabled } from '@/lib/config/feature-flags';

const GENERATORS = ['generate_scene', 'generate_actions'];

function setup(extra: Record<string, unknown> = {}) {
  let doc = {
    stage: { id: 'stage-test', name: 'Course', createdAt: 1, updatedAt: 1 },
    scenes: [],
  } as unknown as CourseDocument;
  const store = {
    loadDocument: async () => doc,
    saveDocument: async (next: CourseDocument) => {
      doc = structuredClone(next);
    },
    putScene: async (_stageId: string, scene: CourseDocument['scenes'][number]) => {
      doc = {
        ...doc,
        scenes: doc.scenes.map((item) => (item.id === scene.id ? structuredClone(scene) : item)),
      };
    },
  } as unknown as CourseStore;
  const onCheckpoint = vi.fn();
  const tools = buildDslCourseToolset({
    store,
    stageAccess: async () => ({ kind: 'owned' as const }),
    onCheckpoint,
    ...extra,
  });
  const edit = tools.find((tool) => tool.name === 'edit_deck')!;
  const patch = tools.find((tool) => tool.name === 'patch_stage')!;
  const insert = (params: Record<string, unknown>) =>
    edit.execute('call', { stageId: 'stage-test', op: 'insert', ...params } as never) as Promise<{
      isError?: boolean;
      content: { text: string }[];
      details: Record<string, unknown>;
    }>;
  const patchScene = (params: Record<string, unknown>) =>
    patch.execute('call', { stageId: 'stage-test', ...params } as never) as Promise<{
      isError?: boolean;
      content: { text: string }[];
      details: Record<string, unknown>;
    }>;
  return { tools, insert, patchScene, onCheckpoint, get: () => doc };
}

const quiz = (answer: string[]) => ({
  questions: [
    {
      id: 'q1',
      type: 'single',
      question: 'Which is prime?',
      options: [
        { label: '4', value: 'A' },
        { label: '5', value: 'B' },
      ],
      answer,
    },
  ],
});

const project = () => ({
  title: 'Interview plan',
  description: 'Plan one interview',
  learningObjective: 'Write open questions',
  status: 'active',
  roles: [{ id: 'r1', type: 'instructor', name: 'Interview coach', systemPrompt: 'Be warm.' }],
  milestones: [
    {
      id: 'm1',
      title: 'Choose whom to ask',
      status: 'active',
      order: 0,
      briefing: 'b',
      completionCriteria: 'c',
      debrief: 'd',
      microtasks: [
        {
          id: 't1',
          title: 'Pick one person',
          description: 'Name one person and why.',
          status: 'todo',
          assignee: 'user',
          hints: [],
          order: 0,
        },
      ],
    },
  ],
});

describe('direct page authoring', () => {
  it('is on by default unless the deployment opts out with false or 0', () => {
    vi.stubEnv('OPENMAIC_AGENT_DIRECT_PAGE_AUTHORING', undefined as unknown as string);
    expect(isDirectPageAuthoringEnabled()).toBe(true);
    for (const value of ['', '   ', 'true', '1', 'yes']) {
      vi.stubEnv('OPENMAIC_AGENT_DIRECT_PAGE_AUTHORING', value);
      expect(isDirectPageAuthoringEnabled()).toBe(true);
    }
    for (const value of ['false', 'FALSE', '  False  ', '0', ' 0 ']) {
      vi.stubEnv('OPENMAIC_AGENT_DIRECT_PAGE_AUTHORING', value);
      expect(isDirectPageAuthoringEnabled()).toBe(false);
    }
    vi.unstubAllEnvs();
  });

  it('registers no page generator, and keeps every other tool', () => {
    const names = (direct: boolean) =>
      setup({ directPageAuthoring: direct }).tools.map((tool) => tool.name);
    expect(names(false)).toEqual(expect.arrayContaining(GENERATORS));
    expect(names(true)).toEqual(names(false).filter((name) => !GENERATORS.includes(name)));
    for (const directPageAuthoring of [false, true]) {
      expect(names(directPageAuthoring)).not.toContain('publish_project');
      expect(buildCourseAllowlist({ directPageAuthoring })).not.toContain('publish_project');
    }
    for (const name of GENERATORS) {
      expect(buildCourseAllowlist({ directPageAuthoring: true })).not.toContain(name);
      expect(buildCourseAllowlist()).toContain(name);
    }
  });

  it('reads a call with content and no op as an insert, and guesses nothing else', () => {
    const edit = setup().tools.find((tool) => tool.name === 'edit_deck')!;
    const prepare = (args: unknown) => edit.prepareArguments!(args) as unknown;
    const page = { stageId: 'stage-test', type: 'quiz', content: quiz(['B']) };
    expect(prepare(page)).toEqual({ ...page, op: 'insert' });
    for (const args of [
      { stageId: 'stage-test', sceneId: 's1' },
      { ...page, op: 'delete' },
    ]) {
      expect(prepare(args)).toEqual(args);
    }
  });

  it('gives each run exactly one way to write a page', () => {
    const generated = buildRunnerCoursePrompt({});
    const direct = buildRunnerCoursePrompt({}, { directPageAuthoring: true });
    for (const prompt of [generated, direct]) {
      expect(prompt.split('## Writing pages')).toHaveLength(2);
      expect(prompt).not.toContain('stage-dsl/references/coding-project.md');
      expect(prompt).not.toContain('publish_project');
    }
    expect(generated).toContain('one `generate_scene` call per page');
    expect(direct).toContain('There is no page generator in this session');
    // The generators are named once, to translate steps in user-written skills.
    for (const name of GENERATORS) expect(direct.split(name)).toHaveLength(2);
  });

  it('keeps media guidance free of the tool that writes the page', () => {
    for (const block of [generateImagePromptBlock(), materialsPromptBlock([])]) {
      for (const name of GENERATORS) expect(block).not.toContain(name);
    }
  });

  it('keeps list_course_issues free of page generator names in direct mode', () => {
    const directIssues = setup({ directPageAuthoring: true }).tools.find(
      (tool) => tool.name === 'list_course_issues',
    )!;
    for (const name of GENERATORS) expect(directIssues.description).not.toContain(name);
    expect(directIssues.description).toContain('write /actions with patch_stage');
    expect(directIssues.description).toContain('edit_deck and patch_stage');

    const legacyIssues = setup({ directPageAuthoring: false }).tools.find(
      (tool) => tool.name === 'list_course_issues',
    )!;
    expect(legacyIssues.description).toContain('generate_actions');
    expect(legacyIssues.description).toContain('generate_scene');
  });

  it('rejects interactive HTML with inline JavaScript syntax errors on insert and patch', async () => {
    const { insert, patchScene, get } = setup({ directPageAuthoring: true });

    const broken = await insert({
      type: 'interactive',
      title: 'Broken Widget',
      content: {
        html: '<!DOCTYPE html><html><body><div id="app"></div><script>const x = (;</script></body></html>',
        widgetType: 'simulation',
      },
    });
    expect(broken).toMatchObject({ isError: true, details: { error: 'invalid-insert-payload' } });
    expect(broken.content[0].text).toContain('script> #1');
    expect(broken.content[0].text).toContain('Fix the script syntax');
    expect(get().scenes).toHaveLength(0);

    const valid = await insert({
      type: 'interactive',
      title: 'Working Widget',
      content: {
        html: '<!DOCTYPE html><html><body><div id="app"></div><script type="application/json">{"ok":true}</script><script>const x = 1 + 2; document.getElementById("app").textContent = String(x);</script></body></html>',
        widgetType: 'simulation',
      },
    });
    expect(valid.isError).toBeUndefined();
    expect(get().scenes).toHaveLength(1);

    const sceneId = get().scenes[0]!.id;
    const originalHtml = (get().scenes[0]!.content as { html?: string }).html;
    const brokenPatch = await patchScene({
      target: `/scenes/${sceneId}`,
      intent: 'Introduce broken JS',
      ops: [
        {
          op: 'str_replace',
          path: '/content/html',
          oldText: 'const x = 1 + 2;',
          newText: 'const x = (;',
        },
      ],
    });
    expect(brokenPatch.isError).toBe(true);
    expect(brokenPatch.content[0].text).toContain('script> #2');
    expect(brokenPatch.content[0].text).toContain('Fix the script syntax');
    expect((get().scenes[0]!.content as { html?: string }).html).toBe(originalHtml);

    const validPatch = await patchScene({
      target: `/scenes/${sceneId}`,
      intent: 'Update calculation',
      ops: [
        {
          op: 'str_replace',
          path: '/content/html',
          oldText: 'const x = 1 + 2;',
          newText: 'const x = 2 + 3;',
        },
      ],
    });
    expect(validPatch.isError).toBeUndefined();
    expect((get().scenes[0]!.content as { html?: string }).html).toContain('const x = 2 + 3;');
  });

  it('returns what a quiz or a project lacks and writes nothing', async () => {
    const { insert, get } = setup({ directPageAuthoring: true });
    const badQuiz = await insert({ type: 'quiz', title: 'Check', content: quiz(['C']) });
    expect(badQuiz).toMatchObject({ isError: true, details: { error: 'incomplete-page' } });
    expect(badQuiz.content[0].text).toContain('not an option value');

    const broken = project();
    broken.milestones[0].microtasks = [];
    const badProject = await insert({
      type: 'pbl',
      title: 'Project',
      content: { projectV2: broken },
    });
    expect(badProject.details.gaps).toEqual(['milestone 1 needs at least one microtask']);
    expect(get().scenes).toHaveLength(0);
  });

  it('saves a complete quiz and a complete project', async () => {
    const { insert, get } = setup({ directPageAuthoring: true });
    expect((await insert({ type: 'quiz', title: 'Check', content: quiz(['B']) })).isError).toBe(
      undefined,
    );
    const saved = await insert({
      type: 'pbl',
      title: 'Project',
      content: { projectV2: project() },
    });
    expect(saved.content[0].text).toContain('Inserted page "Project" at order 2');
    expect(get().scenes[1].content).toMatchObject({
      projectV2: { threads: [{ agentId: 'r1', messages: [] }], submissions: [] },
    });
  });

  it('leaves inserts as they were while the generators are in use', async () => {
    const { insert, get } = setup();
    expect(
      (await insert({ type: 'quiz', title: 'Check', content: quiz(['C']) })).isError,
    ).toBeUndefined();
    expect(get().scenes).toHaveLength(1);
  });

  it('checks the active skill after a page lands, not after a blank page', async () => {
    const { insert, onCheckpoint } = setup({
      directPageAuthoring: true,
      getActiveSkill: () => ({ id: 'workshop-style', constraints: { sceneCount: { min: 3 } } }),
    });
    const blank = await insert({ type: 'slide', title: 'Blank' });
    expect(blank.content[0].text).not.toContain('SKILL CONSTRAINT CHECK');
    const written = await insert({ type: 'quiz', title: 'Check', content: quiz(['B']) });
    expect(written.content[0].text).toContain('SKILL CONSTRAINT CHECK against "workshop-style"');
    expect(onCheckpoint).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tool: 'edit_deck',
        title: 'Check',
        sceneType: 'quiz',
        skill: 'workshop-style',
        skillViolations: ['2 scenes, the skill requires at least 3'],
      }),
    );
  });

  it('checks the pages in course order when a page goes in before others', async () => {
    const { insert } = setup({
      directPageAuthoring: true,
      getActiveSkill: () => ({ id: 'opens-with-quiz', constraints: { firstSceneType: 'quiz' } }),
    });
    await insert({ type: 'slide', title: 'Blank' });
    const first = await insert({
      type: 'quiz',
      title: 'Check',
      atOrder: 1,
      content: quiz(['B']),
    });
    expect(first.content[0].text).not.toContain('SKILL CONSTRAINT CHECK');
  });
});
