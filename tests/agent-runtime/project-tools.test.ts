import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Value } from 'typebox/value';
import {
  buildDslCourseToolset,
  projectToolsAfterRead,
  DOCUMENT_WRITING_TOOLS,
  type CourseStore,
  type CourseToolDeps,
} from '@/lib/server/agent-runtime/course-tools';
import { PROJECT_TOOL_NAMES } from '@/lib/server/agent-runtime/project-tools';
import {
  configureProjectModelProvider,
  resetProjectModelProviderForTests,
} from '@/lib/server/project-model';
import { DraftConflict, type DraftRecord } from '@/lib/server/pbl-v3/generation/draft-store';
import type { Scene } from '@/lib/types/stage';
import { pythonDraft, authorSource, guideRead } from '../pbl/v3/author-fixture';

const mocks = vi.hoisted(() => ({
  pending: vi.fn(),
  read: vi.fn(),
  save: vi.fn(),
  mark: vi.fn(),
  bind: vi.fn(),
  check: vi.fn(),
  install: vi.fn(),
  model: vi.fn(),
}));
vi.mock('@/lib/server/pbl-v3/generation/draft-store', async (load) => ({
  ...(await load<typeof import('@/lib/server/pbl-v3/generation/draft-store')>()),
  hasPendingDraft: mocks.pending,
  readDraft: mocks.read,
  saveDraft: mocks.save,
  markVerified: mocks.mark,
  bindDraft: mocks.bind,
}));
vi.mock('@/lib/server/pbl-v3/generation/verify', () => ({
  runnableProjectsAvailable: async () => true,
  verifyProject: mocks.check,
  InvalidCandidate: class extends Error {},
  ProjectVerificationUnavailable: class extends Error {},
}));
vi.mock('@/lib/server/pbl-v3/project-resolver', () => ({
  installProjectPackage: mocks.install,
}));
vi.mock('@/lib/server/agent-runtime/generation-ai-call', () => ({
  createGenerationAiCallFactory: () => () => mocks.model,
  sceneContentStage: () => 'scene-content:pbl',
}));

const target = { stageId: 'course', order: 3 };
const page = { type: 'pbl', title: 'Stairs', brief: 'Compute a block count.' };
const publicTitle = { title: page.title };
const ref = {
  id: 'stairs',
  version: '1.0.0',
  assetId: 'ast_checked',
  checksum: 'sha256-' + 'a'.repeat(64),
};
const existing = {
  ...target,
  id: 'existing',
  outlineId: 'kept',
  createdAt: 123,
  whiteboards: [],
  title: page.title,
  type: 'pbl',
  content: { type: 'pbl', projectV3: ref },
  actions: [],
} as Scene;
const { starter, reference, negative, check, decision: oldDecision } = pythonDraft();
const parts = authorSource();
const { lesson } = parts;
function workbench(
  initial?: Scene,
  supportsVision = false,
  context: Pick<CourseToolDeps, 'directPageAuthoring' | 'currentOwner'> = {},
) {
  let current = initial ?? null;
  const tx = { query: vi.fn() };
  const loadDocument = vi.fn(async () => ({
    stage: {
      name: 'Sums',
      languageDirective: 'English',
      generatedAgentConfigs: [{ name: 'private-person' }],
    },
    scenes: current ? [current] : [],
  }));
  const mutateScene = vi.fn<NonNullable<CourseStore['mutateScene']>>(
    async (_stage, _id, mutate, after) => {
      const next = mutate(current);
      await after?.(tx, !!next);
      if (next) current = next;
      return !!next;
    },
  );
  const store = {
    loadDocument,
    mutateScene,
    putScene: vi.fn(),
    saveDocument: vi.fn(),
  } as unknown as CourseStore;
  const projectFence = vi.fn(async () => undefined);
  const onCheckpoint = vi.fn();
  const deps: CourseToolDeps = {
    ...context,
    supportsVision,
    store,
    projectAuthoring: () => true,
    sessionId: 'session',
    ownerId: 'owner',
    projectFence,
    onCheckpoint,
    stageAccess: async (id) => ({ kind: id === target.stageId ? 'owned' : 'foreign' }),
  };
  const tools = [...buildDslCourseToolset(deps), ...projectToolsAfterRead(deps)([guideRead])];
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  const run = (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
    tool(name).execute('call', { ...target, ...args } as never, signal);
  const readKey = async () => {
    const read = await run('read_project');
    const { projectKey } = read.details as { projectKey: string };
    expect(projectKey).toBeTruthy();
    return projectKey;
  };
  return {
    run,
    readKey,
    tool,
    tools,
    store,
    projectFence,
    tx,
    onCheckpoint,
    scene: () => current,
    change: (next: Scene) => {
      current = next;
    },
  };
}

let draft: DraftRecord;
beforeEach(() => {
  vi.resetAllMocks();
  draft = { revision: 0, source: {}, verified: false };
  mocks.pending.mockImplementation(
    async (scope) =>
      scope.ownerId === 'owner' &&
      scope.stageId === target.stageId &&
      scope.order === target.order &&
      draft.revision > 0,
  );
  mocks.read.mockImplementation(async () => draft);
  mocks.save.mockImplementation(async (_, revision, source) => {
    draft = { source, revision: revision + 1, verified: false };
    return draft;
  });
  mocks.mark.mockImplementation(async (_, revision, verified = true) => {
    expect(revision).toBe(draft.revision);
    draft = { ...draft, verified };
  });
  mocks.install.mockResolvedValue(ref);
});

describe('coding project workbench', () => {
  it('loads once from a successful guide receipt on the current branch, even after compaction', () => {
    const load = projectToolsAfterRead({} as CourseToolDeps);
    expect(
      load([
        { ...guideRead, isError: true },
        { ...guideRead, toolName: 'read_stage' },
        { ...guideRead, details: { ...guideRead.details, lines: 0 } },
        { ...guideRead, details: { path: '/skills/stage-dsl/references/pbl.md', lines: 12 } },
        { role: 'user', content: guideRead.details.path, timestamp: 2 },
      ]),
    ).toEqual([]);
    expect(load([guideRead]).map((t) => t.name)).toEqual(PROJECT_TOOL_NAMES);
    expect(load([guideRead])).toEqual([]);
  });
  it('owner-gates every sequential draft tool without taking over the editor or accepting caller identity', async () => {
    const { run, tool, store } = workbench();
    for (const name of PROJECT_TOOL_NAMES) {
      expect(tool(name).executionMode).toBe('sequential');
      expect(DOCUMENT_WRITING_TOOLS.has(name)).toBe(name === 'publish_project');
      expect(await run(name, { stageId: 'foreign' })).toMatchObject({
        isError: true,
        details: { refused: true },
      });
      expect(await run(name, { stageId: ' ' })).toMatchObject({ isError: true });
    }
    expect(store.loadDocument).not.toHaveBeenCalled();
    expect(
      Value.Check(tool('read_project').parameters, {
        ...target,
        ownerId: 'other',
        assetId: 'other',
      }),
    ).toBe(false);
    expect(
      Value.Check(tool('write_project').parameters, {
        ...target,
        part: 'design',
        instruction: 'Write it.',
      }),
    ).toBe(false);
    expect(
      Value.Check(tool('check_project').parameters, { ...target, revision: 0, scope: 'all' }),
    ).toBe(false);
    expect(
      Value.Check(tool('check_project').parameters, {
        ...target,
        projectKey: 'observed',
        revision: 0,
        scope: 'all',
      }),
    ).toBe(true);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('accepts an explicit guided project in place of an unfinished draft', async () => {
    const { run, store } = workbench(undefined, false, { directPageAuthoring: true });
    mocks.pending.mockResolvedValue(true);
    const insert = { op: 'insert', atOrder: 1, type: 'pbl' };
    expect(await run('edit_deck', insert)).toMatchObject({
      isError: true,
      details: { error: 'project-draft-required', order: 1 },
    });
    const projectV2 = {
      title: 'Interview plan',
      description: 'Plan one interview',
      learningObjective: 'Write open questions',
      status: 'active',
      roles: [{ id: 'r1', type: 'instructor', name: 'Coach', systemPrompt: 'Give feedback.' }],
      milestones: [
        {
          id: 'm1',
          title: 'Choose a participant',
          status: 'active',
          order: 0,
          briefing: 'Start with your goal.',
          completionCriteria: 'State your choice.',
          debrief: 'Review your reasoning.',
          microtasks: [
            {
              id: 't1',
              title: 'Pick a participant',
              description: 'Name one person and why.',
              status: 'todo',
              assignee: 'user',
              hints: [],
              order: 0,
            },
          ],
        },
      ],
    };
    expect(await run('edit_deck', { ...insert, content: { projectV2 } })).not.toMatchObject({
      isError: true,
    });
    expect(store.saveDocument).toHaveBeenCalledOnce();
    expect(mocks.model).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it.each([
    { revision: 1, source: { design: parts.design }, verified: false },
    { revision: 5, source: parts, verified: false },
    { revision: 5, source: parts, verified: true },
  ])(
    'discovers a pending project without chat history (revision $revision, verified $verified)',
    async (saved) => {
      draft = saved;
      const { run, store } = workbench();
      await run('list_scenes');
      expect(await run('generate_scene', page)).toMatchObject({
        isError: true,
        details: { error: 'project-draft-required' },
      });
      expect(mocks.model).not.toHaveBeenCalled();
      expect(store.putScene).not.toHaveBeenCalled();
      expect(mocks.read).not.toHaveBeenCalled();
      expect(await run('read_project')).toMatchObject({
        details: {
          projectKey: expect.any(String),
          revision: saved.revision,
          verified: saved.verified,
        },
      });
      mocks.model.mockRejectedValueOnce(new Error('ordinary planner'));
      expect(await run('generate_scene', { ...page, order: 1 })).toMatchObject({
        details: { error: 'pbl-planner-failed' },
      });
      expect(mocks.model).toHaveBeenCalledOnce();
    },
  );

  it('does not clamp a later page into the vacant order of a paused project', async () => {
    const { run, store } = workbench({ ...existing, order: 1 }, false, {
      directPageAuthoring: true,
    });
    draft = { revision: 1, source: { design: parts.design }, verified: false };
    mocks.pending.mockImplementation(async ({ order }) => order === 2);
    const insert = { op: 'insert', atOrder: 3, type: 'slide' };
    expect(await run('edit_deck', insert)).toMatchObject({
      isError: true,
      details: { error: 'project-draft-required', order: 2 },
    });
    expect(store.saveDocument).not.toHaveBeenCalled();
    expect(await run('read_project', { order: 2 })).toMatchObject({ details: { revision: 1 } });
    mocks.pending.mockResolvedValue(false);
    expect(await run('edit_deck', insert)).not.toMatchObject({ isError: true });
    expect(store.saveDocument).toHaveBeenCalledOnce();
  });

  it('leaves the slot untouched if its pending project cannot be checked', async () => {
    const { run, store } = workbench();
    mocks.pending.mockRejectedValueOnce(new Error('private diagnostic'));
    const result = await run('generate_scene', page);
    expect(result).toMatchObject({ isError: true, details: { error: 'project-operation-failed' } });
    expect(JSON.stringify(result)).not.toContain('private diagnostic');
    expect(mocks.model).not.toHaveBeenCalled();
    expect(store.putScene).not.toHaveBeenCalled();
  });

  it('publishes only a verified revision in direct mode without using a page generator', async () => {
    const { run, readKey, tool, scene, onCheckpoint } = workbench(existing, false, {
      directPageAuthoring: true,
    });
    expect(tool('generate_scene')).toBeUndefined();
    expect(tool('publish_project').executionMode).toBe('sequential');
    const projectKey = await readKey();
    const args = { title: page.title, projectKey, revision: 5 };
    expect(Value.Check(tool('publish_project').parameters, { ...target, ...args })).toBe(true);
    draft = { source: parts, revision: 5, verified: false };
    expect(await run('publish_project', args)).toMatchObject({ isError: true });
    expect(mocks.install).not.toHaveBeenCalled();
    draft.verified = true;
    expect(await run('publish_project', args)).not.toMatchObject({ isError: true });
    expect(scene()).toMatchObject({ id: existing.id, content: { projectV3: ref } });
    expect(onCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'publish_project', sceneId: existing.id }),
    );
    expect(mocks.model).not.toHaveBeenCalled();
  });

  it('follows the author through a claim and rechecks access at publication', async () => {
    let author = 'owner';
    const { run, readKey } = workbench(undefined, false, { currentOwner: async () => author });
    const design = { ...parts.design, model: true as const };
    let allowed = true;
    resetProjectModelProviderForTests();
    vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', 'project-template');
    configureProjectModelProvider({
      baseUrl: () => 'https://models.example.org/v1',
      access: (ownerId) =>
        allowed && ownerId === 'claimed-account' ? 'available' : 'sign-in-required',
      issue: vi.fn(),
      verify: vi.fn(),
    });
    try {
      const projectKey = await readKey();
      const args = { projectKey, revision: 0, part: 'design', value: design };
      const refused = { isError: true, details: { error: 'PROJECT_UNAVAILABLE' } };
      expect(await run('read_project')).toMatchObject({ details: { modelAvailable: false } });
      expect(await run('write_project', args)).toMatchObject(refused);
      expect(mocks.save).not.toHaveBeenCalled();

      author = 'claimed-account';
      const read = await run('read_project');
      expect(read).toMatchObject({ details: { modelAvailable: true, projectKey } });
      expect(JSON.stringify(read)).not.toContain(author);
      expect(await run('write_project', args)).not.toMatchObject({ isError: true });
      expect(mocks.save.mock.calls[0]![0].ownerId).toBe(author);
      draft = { source: { ...parts, design }, revision: 5, verified: true };
      allowed = false;
      expect(
        await run('publish_project', { ...publicTitle, projectKey, revision: 5 }),
      ).toMatchObject(refused);
      expect(mocks.install).not.toHaveBeenCalled();
      await run('write_project', { ...args, revision: 5, value: parts.design });
      expect(draft.source.design).toStrictEqual(parts.design);
    } finally {
      resetProjectModelProviderForTests();
      vi.unstubAllEnvs();
    }
  });

  it('reports host capabilities and keeps the model choice scoped to the authored design', async () => {
    const { run, readKey } = workbench();
    const projectKey = await readKey();
    const design = {
      projectKey,
      revision: 0,
      part: 'design',
      value: { ...parts.design, model: true as const },
    };
    try {
      vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', undefined);
      expect(await run('read_project')).toMatchObject({ details: { modelAvailable: false } });
      expect(await run('write_project', design)).toMatchObject({
        isError: true,
        details: { error: 'PROJECT_UNAVAILABLE' },
      });
      expect(mocks.save).not.toHaveBeenCalled();

      vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', 'project-template');
      expect(await run('read_project')).toMatchObject({ details: { modelAvailable: true } });
      expect(await run('write_project', design)).not.toMatchObject({ isError: true });
      expect(draft.source.design).toStrictEqual(design.value);
      expect(
        await run('write_project', { ...design, revision: 1, value: parts.design }),
      ).not.toMatchObject({ isError: true });
      expect(draft.source.design).toStrictEqual(parts.design);

      vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', undefined);
      draft = { source: { ...parts, design: design.value }, revision: 5, verified: true };
      expect(
        await run('publish_project', { ...publicTitle, projectKey, revision: 5 }),
      ).toMatchObject({
        isError: true,
        details: { error: 'PROJECT_UNAVAILABLE' },
      });
      expect(mocks.install).not.toHaveBeenCalled();
      expect(mocks.model).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('resumes a partial draft, verifies it, and attaches only its reference in the page transaction', async () => {
    const first = workbench();
    const projectKey = await first.readKey();
    const write = first.tool('write_project').parameters;
    expect(
      Value.Check(write, {
        ...target,
        projectKey,
        revision: 0,
        part: 'design',
        instruction: 'Write',
      }),
    ).toBe(false);
    expect(
      Value.Check(write, {
        ...target,
        projectKey,
        revision: 0,
        part: 'design',
        value: parts.design,
      }),
    ).toBe(true);
    expect(JSON.stringify(write)).not.toContain('"additionalProperties":true');
    expect(
      Value.Check(write, {
        ...target,
        projectKey,
        revision: 1,
        part: 'quiz',
        value: lesson.milestones[0]!.quiz,
      }),
    ).toBe(true);
    const invalid = await first.run('write_project', {
      projectKey,
      revision: 0,
      part: 'design',
      value: { profile: 'do-not-echo' },
    });
    expect(invalid).toMatchObject({
      isError: true,
      details: { error: 'project-invalid', part: 'design' },
    });
    expect(JSON.stringify(invalid)).not.toContain('do-not-echo');
    expect(mocks.save).not.toHaveBeenCalled();
    expect(
      await first.run('write_project', {
        projectKey,
        revision: 0,
        part: 'design',
        value: parts.design,
      }),
    ).toMatchObject({
      details: {
        projectKey,
        revision: 1,
        verified: false,
        missing: ['lesson', 'application', 'assessment', 'preview'],
      },
    });
    expect(mocks.read).toHaveBeenCalledWith({
      ...target,
      ownerId: 'owner',
      fence: first.projectFence,
    });
    expect(mocks.model).not.toHaveBeenCalled();
    const { run, scene, onCheckpoint, store, tx, projectFence } = workbench();
    expect(await run('read_project')).toMatchObject({ details: { projectKey, revision: 1 } });
    for (const part of ['lesson', 'application', 'assessment', 'preview'] as const) {
      expect(
        await run('write_project', {
          projectKey,
          revision: draft.revision,
          part,
          value: parts[part],
        }),
      ).not.toMatchObject({ isError: true });
    }
    expect(scene()).toBeNull();
    expect(await run('check_project', { projectKey, revision: 5, scope: 'tests' })).toMatchObject({
      details: { verified: false },
    });
    expect(await run('publish_project', { ...publicTitle, projectKey, revision: 5 })).toMatchObject(
      {
        isError: true,
      },
    );
    expect(mocks.install).not.toHaveBeenCalled();
    expect(await run('check_project', { projectKey, revision: 5, scope: 'all' })).toMatchObject({
      details: { verified: true },
    });
    expect(
      await run('publish_project', {
        title: 'Staircase calculator',
        projectKey,
        revision: 5,
      }),
    ).not.toMatchObject({
      isError: true,
    });
    expect(mocks.model).not.toHaveBeenCalled();
    expect(draft.source).toEqual(parts);
    const sceneId = scene()!.id;
    expect(mocks.bind).toHaveBeenCalledWith(
      tx,
      { ...target, ownerId: 'owner', fence: projectFence },
      5,
      sceneId,
      ref.assetId,
    );
    expect(store.putScene).not.toHaveBeenCalled();
    expect(scene()).toMatchObject({
      id: sceneId,
      title: 'Staircase calculator',
      content: { type: 'pbl', projectV3: ref },
      actions: [],
    });
    expect(onCheckpoint).toHaveBeenCalledTimes(1);
    expect(onCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({ ...target, sceneId, tool: 'publish_project' }),
    );
  });

  it('edits one part or starter file on an existing source, invalidating proof and keeping the page identity', async () => {
    draft = { source: parts, revision: 5, verified: true };
    const { run, projectFence, scene, readKey } = workbench(existing);
    const projectKey = await readKey();
    const reads = await Promise.all(
      Object.keys(parts).map((part) => run('read_project', { part })),
    );
    for (const hidden of [
      '"stdin"',
      '"answer"',
      '"explain"',
      reference['blocks.py']!,
      negative['blocks.py']!,
      check,
    ]) {
      expect(JSON.stringify(reads.map((r) => r.details))).not.toContain(hidden);
    }
    expect(mocks.read).toHaveBeenCalledWith({
      ...target,
      ownerId: 'owner',
      sceneId: 'existing',
      assetId: ref.assetId,
      fence: projectFence,
    });
    const decision = {
      ...oldDecision,
      id: 'method',
      prompt: 'Which approach would you take, and why?',
    };

    expect(
      await run('write_project', {
        projectKey,
        part: 'decision',
        revision: 5,
        value: decision,
      }),
    ).toMatchObject({ details: { revision: 6, verified: false } });
    expect(mocks.model).not.toHaveBeenCalled();
    expect(draft.source).toEqual({
      ...parts,
      lesson: { ...lesson, milestones: [{ ...lesson.milestones[0], decisions: [decision] }] },
    });
    expect(await run('publish_project', { ...publicTitle, projectKey, revision: 5 })).toMatchObject(
      {
        isError: true,
      },
    );
    expect(await run('read_project', { path: 'blocks.py' })).toMatchObject({
      details: { text: starter['blocks.py'] },
    });
    expect(
      await run('edit_project_file', {
        projectKey,
        path: 'blocks.py',
        text: 'def count(n): return -2',
        revision: 6,
      }),
    ).toMatchObject({ details: { revision: 7, verified: false } });
    expect(await run('check_project', { projectKey, scope: 'all', revision: 7 })).toMatchObject({
      details: { verified: true },
    });
    expect(
      await run('publish_project', { ...publicTitle, projectKey, revision: 7 }),
    ).not.toMatchObject({
      isError: true,
    });
    expect(scene()).toMatchObject({
      id: 'existing',
      outlineId: 'kept',
      createdAt: 123,
      whiteboards: [],
    });
  });

  it('sends requested private parts and images as author tool content, with lightweight details', async () => {
    draft = { source: parts, revision: 5, verified: false };
    const { run, readKey } = workbench(existing, true);
    const projectKey = await readKey();
    const read = await run('read_project', { part: 'assessment', includePrivate: true });
    expect(read.content).toHaveLength(2);
    expect(JSON.stringify(read.content[1])).toContain('Closed form');
    expect(JSON.stringify(read.details)).not.toContain('Closed form');
    const image = { type: 'image', data: 'private-image', mimeType: 'image/jpeg' };
    mocks.check.mockResolvedValueOnce([image, image]);
    const args = { projectKey, revision: 5, scope: 'preview', screenshots: true };
    const result = await run('check_project', args);
    expect(mocks.check.mock.calls[0]?.[4]).toBe(true);
    expect(result.content.slice(1)).toEqual([image, image]);
    expect(result.details).toMatchObject({ verified: false, screenshotCount: 2 });
    expect(JSON.stringify(result.details)).not.toContain('private-image');
    expect(await workbench(existing).run('check_project', args)).toMatchObject({
      details: { screenshotCount: 0 },
    });
    expect(mocks.check.mock.calls[1]?.[4]).toBe(false);
    expect(await run('check_project', { ...args, scope: 'tests' })).toMatchObject({
      isError: true,
    });
    expect(mocks.check).toHaveBeenCalledTimes(2);
    expect(mocks.model).not.toHaveBeenCalled();
  });

  it('rejects a different page at the same order and revision before model, sandbox or installation work', async () => {
    draft = { source: parts, revision: 5, verified: true };
    const { run, readKey, change, onCheckpoint } = workbench(existing);
    const projectKey = await readKey();
    // A reordered copy may even reference the same immutable package.
    change({ ...existing, id: 'other-page' });
    const replacementKey = await readKey();
    expect(replacementKey).not.toBe(projectKey);
    for (const [name, args] of [
      ['write_project', { revision: 5, part: 'decision', value: oldDecision }],
      ['edit_project_file', { revision: 5, path: 'blocks.py', text: 'def count(n): return -2' }],
      ['check_project', { revision: 5, scope: 'all' }],
      ['publish_project', { ...publicTitle, revision: 5 }],
    ] as const) {
      expect(await run(name, { ...args, projectKey })).toMatchObject({
        isError: true,
        details: { error: 'project-conflict' },
      });
      expect(await run(name, args)).toMatchObject({
        isError: true,
        details: { error: 'project-conflict' },
      });
    }
    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(mocks.model).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.check).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
    expect(onCheckpoint).not.toHaveBeenCalled();
    change(existing);
    expect(await readKey()).toBe(projectKey);
  });

  it('rejects an empty slot key after another project fills that order', async () => {
    const { run, readKey, change } = workbench();
    const projectKey = await readKey();
    change(existing);
    draft = { source: parts, revision: 5, verified: true };
    expect(await run('publish_project', { ...publicTitle, projectKey, revision: 5 })).toMatchObject(
      {
        isError: true,
        details: { error: 'project-conflict' },
      },
    );
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it('leaves the ordinary scene schema unchanged and publishes separately', () => {
    const { tool } = workbench();
    const generate = tool('generate_scene');
    expect(generate.executionMode).toBe('sequential');
    expect(Object.keys((generate.parameters as { properties: object }).properties)).toEqual([
      'stageId',
      'order',
      'title',
      'type',
      'widgetType',
      'widgetOutline',
      'brief',
      'instruction',
      'materialFacts',
      'design',
      'media',
    ]);
    const params = tool('publish_project').parameters;
    const input = { ...target, ...publicTitle, projectKey: 'key', revision: 1 };
    expect(Value.Check(params, input)).toBe(true);
    expect(Value.Check(params, { ...input, assetId: 'ast_unverified' })).toBe(false);
    expect(Value.Check(params, { ...input, revision: 0 })).toBe(false);
  });

  it('never replaces an existing coding project through the ordinary page planner', async () => {
    const { run, store } = workbench(existing);
    expect(await run('generate_scene', page)).toMatchObject({
      isError: true,
      details: { error: 'project-draft-required' },
    });
    expect(mocks.model).not.toHaveBeenCalled();
    expect(store.putScene).not.toHaveBeenCalled();
    expect(store.mutateScene).not.toHaveBeenCalled();
  });

  it('keeps the ordinary planner failure and instruction diagnostics', async () => {
    const { run, store } = workbench();
    expect(await run('generate_scene', { ...page, instruction: 'Make a change.' })).toMatchObject({
      isError: true,
      details: { blocked: 'pbl-instruction-not-supported' },
      content: [{ type: 'text', text: expect.stringContaining('Use patch_stage') }],
    });
    expect(mocks.model).not.toHaveBeenCalled();
    mocks.model.mockRejectedValueOnce(
      Object.assign(new Error('provider busy'), { statusCode: 429 }),
    );
    expect(await run('generate_scene', page)).toMatchObject({
      isError: true,
      details: { error: 'pbl-planner-failed', statusCode: 429 },
    });
    expect(mocks.model).toHaveBeenCalledOnce();
    expect(store.putScene).not.toHaveBeenCalled();
  });

  it('keeps ordinary, role-play and existing practice pages on the standard planner without a classification call', async () => {
    const plannerResponse = JSON.stringify({
      projectInfo: {
        title: 'Estimate supplies',
        description: 'Plan a staircase.',
        learningObjective: 'Explain a numerical estimate.',
        gains: ['Read a plan', 'Estimate supplies', 'Justify a decision'],
        proficiency: 'beginner',
      },
      instructorRole: { name: 'Coach' },
      milestones: [
        {
          title: 'Make a proposal',
          briefing: 'Review the steps.',
          completionCriteria: 'State an estimate.',
          debrief: 'Check the reasoning.',
          microtasks: [{ title: 'Explain the estimate' }],
        },
      ],
    });
    const practice = { ...existing, content: { type: 'pbl', projectV2: {} } } as Scene;
    const scenario = {
      ...existing,
      content: { type: 'pbl', projectV2: { scenario: { setting: 'A buyer meeting' } } },
    } as Scene;
    let ordinaryPrompts: unknown[][] | undefined;
    for (const initial of [undefined, practice, scenario]) {
      const { run, store, tool } = workbench(initial);
      await run('list_scenes');
      mocks.model.mockClear();
      mocks.model.mockResolvedValueOnce(plannerResponse).mockResolvedValueOnce('[]');
      expect(await run('generate_scene', page)).not.toMatchObject({
        isError: true,
      });
      expect(mocks.model).toHaveBeenCalledTimes(2);
      const prompts = mocks.model.mock.calls.map(([system, user]) => [system, user]);
      ordinaryPrompts ??= prompts;
      expect(prompts).toEqual(ordinaryPrompts);
      expect(JSON.stringify(mocks.model.mock.calls)).not.toMatch(
        /project-draft-required|write_project/,
      );
      // A page that exists is replaced in one step with the check that nobody changed it.
      const written = initial
        ? (await store.loadDocument(target.stageId))!.scenes[0]
        : vi.mocked(store.putScene).mock.calls[0]![1];
      expect(written).toMatchObject({
        content: { type: 'pbl', projectV2: { title: 'Estimate supplies' } },
        id: initial?.id ?? expect.stringMatching(/^scene-pbl-/),
      });
      if (!initial) {
        // The slot is vacant again. A replay is the same project, a new
        // request at the same page number must not inherit its study.
        for (const callId of ['call', 'another']) {
          mocks.model.mockResolvedValueOnce(plannerResponse).mockResolvedValueOnce('[]');
          await tool('generate_scene').execute(callId, { ...target, ...page } as never);
        }
        const ids = vi.mocked(store.putScene).mock.calls.map(([, scene]) => scene.id);
        expect(ids).toEqual([written.id, written.id, expect.any(String)]);
        expect(ids[2]).not.toBe(written.id);
      }
    }
    // Only the implicit project on a vacant page probes for a pending draft.
    expect(mocks.pending).toHaveBeenCalledTimes(3);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it('leaves practice, built-in and imported projects without matching source untouched', async () => {
    for (const content of [
      { type: 'pbl', projectV2: {} },
      { type: 'pbl', projectV3: { ...ref, assetId: undefined } },
    ]) {
      const { run, store } = workbench({ ...existing, content } as Scene);
      expect(await run('read_project')).toMatchObject({ isError: true });
      expect(
        await run('publish_project', { ...publicTitle, projectKey: 'invalid', revision: 1 }),
      ).toMatchObject({
        isError: true,
      });
      expect(store.mutateScene).not.toHaveBeenCalled();
    }
    expect(mocks.read).not.toHaveBeenCalled();
    const { run, readKey } = workbench(existing);
    const projectKey = await readKey();
    mocks.read.mockRejectedValueOnce(new DraftConflict('missing-source'));
    expect(await run('read_project')).toMatchObject({
      isError: true,
      details: { error: 'project-source-unavailable' },
    });
    mocks.read.mockRejectedValue(new DraftConflict());
    expect(await run('read_project')).toMatchObject({
      isError: true,
      details: { error: 'project-conflict' },
    });
    expect(await run('publish_project', { ...publicTitle, projectKey, revision: 1 })).toMatchObject(
      {
        isError: true,
      },
    );
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it('propagates stale writes, rejected checks and cancellation without publishing private errors', async () => {
    draft = { source: parts, revision: 5, verified: false };
    const { run, onCheckpoint, readKey } = workbench();
    const projectKey = await readKey();
    expect(
      await run('write_project', {
        projectKey,
        revision: 4,
        part: 'quiz',
        value: [],
      }),
    ).toMatchObject({ isError: true, details: { error: 'project-conflict' } });
    expect(mocks.model).not.toHaveBeenCalled();
    mocks.check.mockRejectedValueOnce(new Error('private-output'));
    const failure = await run('check_project', { projectKey, scope: 'all', revision: 5 });
    expect(failure).toMatchObject({ isError: true });
    expect(JSON.stringify(failure)).not.toContain('private-output');
    expect(await run('generate_scene', page)).toMatchObject({
      isError: true,
      details: { error: 'project-draft-required' },
    });
    expect(mocks.model).not.toHaveBeenCalled();
    const controller = new AbortController();
    mocks.check.mockImplementationOnce(async () => controller.abort());
    await expect(
      run('check_project', { projectKey, scope: 'all', revision: 5 }, controller.signal),
    ).rejects.toThrow();
    expect(mocks.mark).not.toHaveBeenCalled();
    expect(onCheckpoint).not.toHaveBeenCalled();
  });

  it('refuses concurrent edits and rolls back a failed source binding without checkpointing', async () => {
    draft = { source: parts, revision: 5, verified: true };
    const { run, change, scene, onCheckpoint, readKey } = workbench(existing);
    const projectKey = await readKey();
    const edited = { ...existing, title: 'User edit' };
    mocks.install.mockImplementationOnce(async () => {
      change(edited);
      return ref;
    });
    expect(await run('publish_project', { ...publicTitle, projectKey, revision: 5 })).toMatchObject(
      {
        isError: true,
      },
    );
    expect(mocks.bind).not.toHaveBeenCalled();
    mocks.bind.mockRejectedValueOnce(new DraftConflict());
    expect(await run('publish_project', { ...publicTitle, projectKey, revision: 5 })).toMatchObject(
      {
        isError: true,
      },
    );
    expect(scene()).toEqual(edited);
    expect(onCheckpoint).not.toHaveBeenCalled();
  });
});
