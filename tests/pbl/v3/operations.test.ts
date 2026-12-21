import { beforeEach, describe, expect, it, vi } from 'vitest';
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
import { pythonDraft, javaDraft, alternative, authorSource } from './author-fixture';

const mocks = vi.hoisted(() => ({
  available: vi.fn(),
  verify: vi.fn(),
  build: vi.fn(),
  install: vi.fn(),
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

const scope = { ownerId: 'teacher', stageId: 'course', order: 3 };
const { profile, starter, reference, negative, check, preview, quiz } = pythonDraft();
const source = authorSource();
const { lesson } = source;
const unit = lesson.milestones[0]!;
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

describe('author revisions', () => {
  it('revokes verification for a failed recheck of the same revision, preserving it on infrastructure errors', async () => {
    record = { revision: 5, verified: true, source };
    const op = { action: 'check', scope: 'all', revision: record.revision } as const;
    mocks.verify.mockRejectedValueOnce(new ProjectVerificationUnavailable('no capacity'));
    expect(await projectOperation(scope, op)).toMatchObject({ error: 'project-unavailable' });
    expect(record.verified).toBe(true);
    mocks.verify.mockRejectedValueOnce(new InvalidCandidate('application', 'broken'));
    expect(await projectOperation(scope, op)).toMatchObject({ error: 'project-invalid' });
    expect(record.verified).toBe(false);
    await expect(publishProject(scope, record.revision)).rejects.toThrow(/checks/);
  });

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
