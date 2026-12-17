import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCompleteScene,
  generateSceneActions,
  generateSceneContent,
  type AICallFn,
} from '@openmaic/generation';
import { createLogger } from '@/lib/logger';
import { validateAppScene } from '@/lib/document-store/validators';
import { generateSceneContent as classic } from '@/lib/server/generation/steps/scene-content';
import { codingProjectGenerator } from '@/lib/server/pbl-v3/generation/generate';
import { type DraftRecord } from '@/lib/server/pbl-v3/generation/draft-store';
import { projectOperation, publishProject } from '@/lib/server/pbl-v3/generation/operations';
import {
  compileSource,
  readStoredSource,
  putPart,
  partOrder,
  type ProjectSource,
} from '@/lib/server/pbl-v3/generation/source';
import {
  InvalidCandidate,
  ProjectVerificationUnavailable,
} from '@/lib/server/pbl-v3/generation/verify';
import { validateProjectPackage } from '@/lib/server/pbl-v3/project-package';
import { withRouteRetry } from '@/lib/server/generation/run/retry';
import type { SceneOutline } from '@/lib/types/generation';
import { pythonDraft, javaDraft, alternative, authorSource } from './author-fixture';

const mocks = vi.hoisted(() => ({
  available: vi.fn(),
  verify: vi.fn(),
  build: vi.fn(),
  install: vi.fn(),
  model: vi.fn(),
}));
let record: DraftRecord;
vi.mock('@/lib/server/pbl-v3/generation/draft-store', () => ({
  DraftConflict: class extends Error {},
  readDraft: async () => record,
  saveDraft: async (_: unknown, revision: number, source: ProjectSource) => {
    expect(record.revision).toBe(revision);
    record = { revision: revision + 1, verified: false, source };
    return record;
  },
  markVerified: async (_: unknown, revision: number, verified = true) => {
    expect(record.revision).toBe(revision);
    record = { ...record, verified };
  },
}));
vi.mock('@/lib/server/pbl-v3/generation/verify', () => ({
  runnableProjectsAvailable: mocks.available,
  verifyStarter: mocks.build,
  verifyProject: mocks.verify,
  ProjectVerificationUnavailable: class extends Error {},
  InvalidCandidate: class extends Error {
    constructor(
      readonly part: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('@/lib/server/pbl-v3/project-resolver', () => ({
  installGeneratedProjectPackage: mocks.install,
}));
vi.mock('@/lib/ai/llm', () => ({ callLLM: mocks.model }));

const outline: SceneOutline = {
  id: 'activity',
  order: 3,
  type: 'pbl',
  title: 'Build a staircase estimator',
  description: 'Implement the block count and display the total.',
  keyPoints: ['Series'],
  pblConfig: {
    projectTopic: 'Stairs',
    projectDescription: 'Count blocks',
    targetSkills: ['Sums'],
    recommendedMode: 'coding',
  },
};
const scope = { ownerId: 'teacher', stageId: 'course', order: 3 };
const { profile, starter, reference, negative, check, preview, quiz } = pythonDraft();
const source = authorSource();
const { lesson } = source;
const unit = lesson.milestones[0]!;
const responses = { ...source, design: { mode: 'coding', ...source.design } };
const answer = (prompt: string) =>
  JSON.stringify(responses[JSON.parse(prompt).part as keyof typeof responses]);
const author = () => vi.fn<AICallFn>(async (_, prompt) => answer(prompt));
const generator = codingProjectGenerator(scope, { language: 'English' }, undefined, vi.fn());

beforeEach(() => {
  record = { source: {}, revision: 0, verified: false };
  vi.resetAllMocks();
  mocks.available.mockResolvedValue(true);
  mocks.install.mockImplementation(async (_, input) => {
    const {
      bundle: { entry },
    } = validateProjectPackage(input);
    return {
      id: entry.id,
      version: entry.version,
      assetId: 'ast_estimator',
      checksum: entry.checksum,
    };
  });
});

describe('runnable project generation', () => {
  it('writes separate parts with the final page context and only checkpoints a verified reference and revision', async () => {
    mocks.model.mockImplementation(async ({ prompt }) => ({ text: answer(prompt) }));
    const { content, projectRevision } = await classic(
      {
        ownerId: 'teacher',
        outline,
        projectDraft: { stageId: 'course', runId: 'run' },
        projectContext: {
          course: 'Arithmetic',
          pages: ['Sequences', 'Sums', outline.title],
          request: 'Use the masonry handout',
          materials: 'Each row adds one block',
        },
        model: { model: {}, modelInfo: {}, modelString: 'test', serverManaged: true } as never,
      },
      { log: createLogger('test'), resolveVisionImages: async () => [] },
    );
    expect(mocks.model.mock.calls.map(([input]) => JSON.parse(input.prompt).part)).toEqual(
      partOrder,
    );
    expect(mocks.model.mock.calls[1][0].system).toContain('"behaviorIds":["count"]');
    for (const index of [3, 4]) {
      expect(mocks.model.mock.calls[index][0].system).toContain('behaviorId:"count"');
    }
    expect(mocks.model.mock.calls[0][0].prompt).toContain('Use the masonry handout');
    expect(mocks.model.mock.calls[0][0].prompt).toContain('Each row adds one block');
    expect(mocks.model.mock.calls[1][0].prompt).toContain('Enter steps and display total blocks');
    expect(mocks.model.mock.calls[1][0].prompt).not.toContain('"stdin"');
    expect(mocks.model.mock.calls[4][0].prompt).not.toContain(reference['blocks.py']);
    expect(mocks.verify).toHaveBeenCalledWith(
      expect.objectContaining({ reference, alternatives: [alternative(profile)], failsCase: 1 }),
      'teacher',
      undefined,
      'all',
      false,
    );
    expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.install.mock.invocationCallOrder[0]!,
    );
    expect(projectRevision).toBe(5);
    expect(mocks.install.mock.calls[0][1].files['docs/brief.md']).toContain(
      'Enter steps and display total blocks',
    );
    expect(JSON.stringify(mocks.install.mock.calls[0])).not.toContain(reference['blocks.py']);
    const actions = await generateSceneActions(outline, content, vi.fn());
    expect(actions).toEqual([]);
    const scene = buildCompleteScene(outline, content, actions, 'course')!;
    expect(scene.content).toEqual({
      type: 'pbl',
      projectV3: expect.objectContaining({ assetId: 'ast_estimator' }),
    });
    expect(validateAppScene(scene)).toEqual({ valid: true });
  });

  it('keeps practice, role play and legacy edits off the author path', async () => {
    const coding = vi.fn();
    for (const config of [
      { recommendedMode: undefined },
      { recommendedMode: undefined, projectMode: 'coding' as const },
      { projectMode: 'practice' as const },
      { recommendedMode: 'practice' as const, projectMode: 'coding' as const },
      { scenarioRoleplay: true },
    ]) {
      await generateSceneContent(
        { ...outline, pblConfig: { ...outline.pblConfig!, ...config } },
        vi.fn().mockRejectedValue(new Error('legacy planner')),
        { generateCodingProject: coding },
      ).catch(() => null);
    }
    expect(coding).not.toHaveBeenCalled();
    const ai = vi.fn();
    mocks.available.mockResolvedValue(false);
    await expect(generator(outline, ai)).rejects.toThrow(/configured sandbox/);
    expect(ai).not.toHaveBeenCalled();
  });
  it('never silently downgrades a coding commitment', async () => {
    await expect(
      generator(outline, vi.fn().mockResolvedValue('{"mode":"unsupported"}')),
    ).rejects.toThrow(/testable/);
    expect(record.revision).toBe(0);
    expect(mocks.verify).not.toHaveBeenCalled();
  });
  it('binds the requested AI action to verified, protected code even when the author omits the flag', async () => {
    vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', 'model-template');
    try {
      const ai = author();
      await codingProjectGenerator(
        scope,
        { request: 'Build a calculator with AI feedback' },
        undefined,
        vi.fn(),
      )(outline, ai);
      expect(record.source.design?.model).toBe(true);
      expect(ai.mock.calls[2]![0]).toContain('/api/assist');
      const { project } = compileSource(record.source);
      expect(project.coursePackage?.descriptor.runtime.model).toBe(true);
      expect(project.coursePackage?.descriptor.runtime.offline).toBeUndefined();
      expect(project.definition.protectedPaths).toContain('openmaic_model.py');
      expect(project.files['openmaic_model.py']).toContain('chat/completions');
      expect(() =>
        putPart(record.source, 'application', {
          ...source.application,
          starter: { ...starter, 'openmaic_model.py': 'overwrite' },
        }),
      ).toThrow(/host-provided/);
      vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', undefined);
      await expect(publishProject(scope, record.revision)).rejects.toMatchObject({
        code: 'PROJECT_UNAVAILABLE',
      });
      expect(mocks.install).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('cannot use an old ordinary revision to satisfy a new model request', async () => {
    await generator(outline, author());
    expect(record.source.design?.model).toBeUndefined();
    expect(compileSource(record.source).project.files).not.toHaveProperty('openmaic_model.py');
    await expect(publishProject(scope, record.revision, undefined, true)).rejects.toThrow(
      /model:true/,
    );
  });

  it('revokes verification for a failed recheck of the same revision, preserving it on infrastructure errors', async () => {
    await generator(outline, author());
    const op = { action: 'check', scope: 'all', revision: record.revision } as const;
    mocks.verify.mockRejectedValueOnce(new ProjectVerificationUnavailable('no capacity'));
    expect(await projectOperation(scope, op)).toMatchObject({ error: 'project-unavailable' });
    expect(record.verified).toBe(true);
    mocks.verify.mockRejectedValueOnce(new InvalidCandidate('application', 'broken'));
    expect(await projectOperation(scope, op)).toMatchObject({ error: 'project-invalid' });
    expect(record.verified).toBe(false);
    await expect(publishProject(scope, record.revision)).rejects.toThrow(/checks/);
  });

  it.each([pythonDraft(), javaDraft()])(
    'checks the $profile application before asking for any assessment',
    async (draft) => {
      const candidate = authorSource(draft);
      const replies = { ...candidate, design: { ...candidate.design, mode: 'coding' } };
      const ai = vi.fn<AICallFn>(async (_, prompt) =>
        JSON.stringify(replies[JSON.parse(prompt).part as keyof typeof replies]),
      );
      await generator(outline, ai);
      expect(ai.mock.calls.map(([, prompt]) => JSON.parse(prompt).part)).toEqual(partOrder);
      for (const path of Object.keys(draft.starter)) {
        const broken = { ...draft.starter };
        delete broken[path];
        expect(() =>
          putPart(candidate, 'application', { ...candidate.application, starter: broken }),
        ).toThrow(expect.objectContaining({ part: 'application' }));
      }
    },
  );

  it.each([false, true])(
    'repairs a missing learner file before assessment (resumed: %s)',
    async (resume) => {
      const broken = structuredClone(source.application);
      delete broken.starter['blocks.py'];
      broken.starter['serve.py'] = starter['serve.py']!.replace(
        'from blocks import count',
        starter['blocks.py']!,
      );
      if (resume)
        record = {
          source: { formatVersion: 1, design: source.design, lesson, application: broken },
          revision: 3,
          verified: false,
        };
      let invalid = !resume;
      const ai = vi.fn<AICallFn>(async (_, prompt) => {
        if (invalid && JSON.parse(prompt).part === 'application') {
          invalid = false;
          return JSON.stringify(broken);
        }
        return answer(prompt);
      });
      await generator(outline, ai);
      expect(ai.mock.calls.map(([, prompt]) => JSON.parse(prompt).part)).toEqual([
        ...(resume ? [] : ['design', 'lesson', 'application']),
        'application',
        'assessment',
        'preview',
      ]);
      expect(record.source).toEqual(source);
      expect(mocks.verify).toHaveBeenCalledOnce();
      expect(mocks.install).toHaveBeenCalledOnce();
    },
  );

  it('repairs only the failed part without relaxing tests', async () => {
    const ai = author();
    mocks.verify.mockRejectedValueOnce(new InvalidCandidate('preview', 'UI result missing'));
    await generator(outline, ai);
    expect(ai.mock.calls.map((c) => JSON.parse(c[1]).part)).toEqual([...partOrder, 'preview']);
    expect(ai.mock.calls.at(-1)![1]).toContain('UI result missing');
    expect(record.source.design).toEqual(source.design);
    expect(mocks.verify).toHaveBeenCalledTimes(2);
    expect(mocks.install).toHaveBeenCalledTimes(1);
  });
  it('refreshes the browser demo after application repair while preserving the assessment', async () => {
    const ai = author();
    mocks.verify.mockRejectedValueOnce(new InvalidCandidate('application', 'inconsistent request'));
    await codingProjectGenerator({ ...scope, runId: 'run' }, {}, undefined, vi.fn())(outline, ai);
    expect(ai.mock.calls.map((c) => JSON.parse(c[1]).part)).toEqual([
      ...partOrder,
      'application',
      'preview',
    ]);
    expect(record.source.assessment).toEqual(source.assessment);
    expect(record.verified).toBe(true);
  });

  it('keeps the last draft if an application repair would invalidate the assessment', async () => {
    record = { source, revision: 5, verified: false };
    const changed = structuredClone(source.application);
    changed.starter['renamed.py'] = starter['blocks.py']!;
    delete changed.starter['blocks.py'];
    const ai = author().mockResolvedValueOnce(JSON.stringify(changed));
    mocks.verify.mockRejectedValueOnce(new InvalidCandidate('application', 'no request'));
    const resume = codingProjectGenerator({ ...scope, runId: 'run' }, {}, undefined, vi.fn());
    await expect(resume(outline, ai)).rejects.toThrow(/verification \(application\)/);
    expect(record).toEqual({ source, revision: 5, verified: false });
    expect(mocks.install).not.toHaveBeenCalled();
    expect(ai).toHaveBeenCalledOnce();
  });

  it('resumes partial work after an interrupted model call', async () => {
    const ai = author()
      .mockImplementationOnce(async () => JSON.stringify(responses.design))
      .mockRejectedValueOnce(new Error('Offline'));
    await expect(generator(outline, ai)).rejects.toThrow('Offline');
    expect(record.source).toEqual({ formatVersion: 1, design: source.design });
    await generator(outline, ai);
    expect(ai.mock.calls.map((c) => JSON.parse(c[1]).part)).toEqual([
      'design',
      'lesson',
      ...partOrder.slice(1),
    ]);
  });
  it('does not retry the entire scene or downgrade after the one repair', async () => {
    mocks.verify.mockRejectedValue(new InvalidCandidate('assessment', 'wrong output'));
    const ai = author();
    await expect(
      withRouteRetry(() => generator(outline, ai), {
        maxRetries: 5,
        label: 'coding',
        refusalStatus: 500,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/did not pass verification/);
    expect(ai).toHaveBeenCalledTimes(6);
    expect(mocks.install).not.toHaveBeenCalled();
    mocks.verify.mockResolvedValue(undefined);
    await generator(outline, ai);
    expect(ai).toHaveBeenCalledTimes(6);
  });
  it('neither pays for another rewrite on a sandbox outage nor installs a cancelled check', async () => {
    const ai = author();
    mocks.verify.mockRejectedValueOnce(new ProjectVerificationUnavailable('No sandbox'));
    await expect(generator(outline, ai)).rejects.toThrow('No sandbox');
    const abort = new AbortController();
    mocks.verify.mockImplementationOnce(async () => abort.abort());
    await expect(
      codingProjectGenerator(scope, {}, abort.signal, vi.fn())(outline, ai),
    ).rejects.toThrow();
    expect(ai).toHaveBeenCalledTimes(5);
    expect(record.verified).toBe(false);
    expect(mocks.install).not.toHaveBeenCalled();
  });
});

describe('author revisions', () => {
  it('replaces just a decision, invalidates the old proof and requires a fresh full check', async () => {
    record = { revision: 7, verified: true, source };
    const before = compileSource(record.source);
    const decision = {
      id: 'method',
      prompt: 'Which approach would you use for large inputs and why?',
      tradeoff: 'Time versus simplicity.',
    };
    const changed = await projectOperation(scope, {
      action: 'write',
      part: 'decision',
      value: decision,
      revision: 7,
    });
    expect(changed).toMatchObject({ revision: 8, verified: false, missing: [] });
    expect(record.source).toEqual({
      ...source,
      lesson: { ...lesson, milestones: [{ ...unit, decisions: [decision] }] },
    });
    const after = compileSource(record.source);
    expect(after.project.files).toEqual(before.project.files);
    expect(after.project.evaluations).toEqual(before.project.evaluations);
    expect(after.bundle.entry.checksum).not.toBe(before.bundle.entry.checksum);
    await expect(publishProject(scope, 7)).rejects.toThrow(/current/);
    await projectOperation(scope, { action: 'check', revision: 8, scope: 'tests' });
    await expect(publishProject(scope, 8)).rejects.toThrow(/all checks/);
    expect(mocks.install).not.toHaveBeenCalled();
    await projectOperation(scope, { action: 'check', revision: 8, scope: 'all' });
    await expect(publishProject(scope, 8)).resolves.toMatchObject({
      checksum: after.bundle.entry.checksum,
    });
  });
  it('can build a partial draft and only replace an existing starter path', async () => {
    record = {
      revision: 3,
      verified: false,
      source: { formatVersion: 1, design: source.design, lesson, application: source.application },
    };
    expect(
      await projectOperation(scope, { action: 'check', scope: 'build', revision: 3 }),
    ).toMatchObject({ verified: false, passed: 'build' });
    expect(mocks.build).toHaveBeenCalledTimes(1);
    for (const path of ['../x', 'constructor', '__proto__', 'missing.py']) {
      expect(
        await projectOperation(scope, { action: 'file', revision: 3, path, text: 'bad' }),
      ).toHaveProperty('error');
    }
    expect(
      await projectOperation(scope, {
        action: 'file',
        revision: 3,
        path: 'blocks.py',
        text: 'def count(n):return -2',
      }),
    ).toMatchObject({ revision: 4 });
    expect(
      await projectOperation(scope, { action: 'check', scope: 'all', revision: 3 }),
    ).toHaveProperty('error', 'project-conflict');
    expect(mocks.verify).not.toHaveBeenCalled();
  });
  it('omits private files, quiz solutions and checks from default workbench reads', async () => {
    record = { revision: 4, source, verified: false };
    for (const part of partOrder) {
      const result = JSON.stringify(await projectOperation(scope, { action: 'read', part }));
      for (const privateDatum of [
        reference['blocks.py'],
        negative['blocks.py'],
        check,
        preview.visible,
        quiz[0]!.explain,
        '"stdin"',
        '"answer"',
      ])
        expect(result).not.toContain(privateDatum);
    }
    expect(await projectOperation(scope, { action: 'read', path: 'blocks.py' })).toMatchObject({
      text: starter['blocks.py'],
    });
  });
  it('keeps profile changes editable without counting a host helper as a learner file', () => {
    const next = putPart(source, 'design', { ...source.design, profile: 'java', model: true });
    const draft = javaDraft();
    delete draft.starter['src/Clock.java'];
    expect(() =>
      putPart(next, 'application', { starter: draft.starter, application: draft.application }),
    ).toThrow(/learner stub/);
    expect(() => putPart(next, 'application', authorSource(javaDraft()).application)).not.toThrow();
  });

  it('checks every declared method and counterexample against the actual learner paths', () => {
    const assessment = source.assessment.checks[0]!;
    expect(() =>
      putPart(source, 'assessment', { checks: [{ ...assessment, failsCase: 9 }] }),
    ).toThrow(/failure case/);
    expect(() =>
      putPart(source, 'assessment', {
        checks: [
          {
            ...assessment,
            references: [
              assessment.references[0],
              { ...alternative(profile), files: { 'serve.py': 'x' } },
            ],
          },
        ],
      }),
    ).toThrow(/paths/);
    expect(() => putPart(source, 'quiz', [{ ...quiz[0], answer: 8 }])).toThrow(/zero-based/);
  });
  it('distinguishes multiple preview checks from multiple actions in one demo', () => {
    const demo = source.preview.checks[0]!;
    expect(() => putPart(source, 'preview', { checks: [demo, demo] })).toThrow(
      /preview\.checks.*one.*actions/,
    );
    const actions = Array.from({ length: 9 }, () => ({ selector: 'button' }));
    expect(() => putPart(source, 'preview', { checks: [{ ...demo, actions }] })).toThrow(
      /preview\.checks\.0\.actions \(too_big\)/,
    );
  });
  it('binds real author IDs and rejects unsupported cardinalities and dangling links before publication', () => {
    const { project, bundle } = compileSource(source);
    expect(project.definition.milestones[0]).toMatchObject({ id: 'steps', decisions: ['method'] });
    expect(project.coursePackage!.descriptor.runtime.evaluations).toEqual({
      steps: 'tests/steps.json',
    });
    expect(Object.keys(bundle.files)).toContain('tests/steps.json');
    for (const milestones of [
      [unit, unit],
      [{ ...unit, decisions: [...unit.decisions, ...unit.decisions] }],
      [{ ...unit, behaviorIds: ['wrong'] }],
    ]) {
      expect(() => putPart(source, 'lesson', { ...lesson, milestones })).toThrow();
      expect(() => compileSource({ ...source, lesson: { ...lesson, milestones } })).toThrow();
    }
    expect(() => putPart(source, 'decision', { ...unit.decisions[0], id: 'new' })).toThrow(
      /existing decision/,
    );
    for (const part of ['assessment', 'preview'] as const) {
      expect(() =>
        putPart(source, part, { checks: [{ ...source[part].checks[0], behaviorId: 'unknown' }] }),
      ).toThrow(/behavior ID/);
    }
    const updated = structuredClone(source);
    updated.assessment.checks[0]!.references[0]!.method = 'Changed private note';
    expect(compileSource(updated).bundle.entry.id).not.toBe(bundle.entry.id);
    expect(JSON.stringify(compileSource(updated).bundle)).not.toContain('Changed private note');
    expect(() => readStoredSource({ ...source, formatVersion: 2 })).toThrow();
  });
  it('rejects stored drafts without an explicit format version', () => {
    expect(() => readStoredSource({ design: source.design })).toThrow();
  });
});
