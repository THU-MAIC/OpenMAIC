import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));

const mocks = vi.hoisted(() => ({ isBuilt: vi.fn() }));
vi.mock('@/lib/server/pbl-v3/compilation', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/server/pbl-v3/compilation')>()),
  isBuilt: mocks.isBuilt,
}));

import { installedProject, type InstalledProject } from '@/lib/server/pbl-v3/catalog';
import { digest, filesFingerprint } from '@/lib/server/pbl-v3/runtime';
import {
  planBaseline,
  stageArtifactOnDisk,
  type ProduceStage,
} from '@/lib/server/pbl-v3/stage-artifact';
import { assertArtifactExit } from '@/lib/server/pbl-v3/stage-exit';
import type { LearningStore, Study } from '@/lib/server/pbl-v3/store';
import { startOrchestration } from '@/lib/pbl/v3/domain/orchestration/transition';
import { fourStageStudyProject } from '@/lib/server/pbl-v3/project-package';

const PLAN = 2;
const CODE = 3;

// One milestone; the plan is written afresh and code needs no build before review.
const simple = installedProject({ id: 'greeting-python', version: '1.0.0' });
// Two milestones; each plan appends to the accepted one and code is built before review.
const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });

const query = vi.fn(async () => ({ rows: [] as unknown[] }));
const store = { pool: { query } } as unknown as LearningStore;

function study(project: InstalledProject, stageIndex: number, milestoneIndex = 0): Study {
  const state = startOrchestration(project.definition).state;
  const milestone = project.definition.milestones[milestoneIndex]!;
  state.position = { milestoneIndex, milestoneId: milestone.id, stageIndex };
  return {
    id: 'study',
    project_id: project.ref.id,
    project_version: project.ref.version,
    project,
    state,
    evaluation: null,
  } as Study;
}

function produce(row: Study): ProduceStage {
  const stage =
    row.project!.definition.milestones[row.state.position.milestoneIndex]!.stages[
      row.state.position.stageIndex
    ]!;
  if (stage.kind !== 'produce') throw new Error('not a plan or code step');
  return stage;
}

/** The plan the host recorded when the learner accepted it. */
function acceptPlan(row: Study, milestoneId: string, text: string, fingerprint = 'at-plan') {
  row.state.collected[milestoneId]!.plan = {
    id: `plan-${milestoneId}`,
    kind: 'plan',
    milestoneId,
    revision: 0,
    contentHash: digest(text),
    contentLength: text.length,
    workspaceRevisionId: fingerprint,
  };
}

const exit = (row: Study, files: Record<string, string>, fingerprint = 'current') =>
  assertArtifactExit(store, row, row.project!, produce(row), { files, fingerprint });
/**
 * Whether the host counts these saved files as the work of the step the learner is in. It is
 * judged from the session state alone; nothing else about the study is consulted.
 */
const onDisk = (row: Study, files: Record<string, string>, fingerprint = 'current') =>
  stageArtifactOnDisk(row.project!, row.state, produce(row), { files, fingerprint });

beforeEach(() => {
  query.mockClear();
  mocks.isBuilt.mockReset().mockResolvedValue(true);
});

describe('accepting the saved plan', () => {
  it.each([
    ['is missing', {}],
    ['is empty', { 'PLAN.md': '' }],
    ['holds only whitespace', { 'PLAN.md': ' \n\t\n' }],
  ])('refuses when PLAN.md %s', async (_case, files: Record<string, string>) => {
    await expect(
      exit(study(simple, PLAN), { ...files, 'greeting.py': 'print(1)\n' }),
    ).rejects.toMatchObject({
      message: 'PLAN.md must contain the learner’s plan.',
      status: 409,
      // With a reason code the browser shows translated copy instead of this server text.
      reason: 'PBL_EXIT_ARTIFACT_UNCHANGED',
    });
  });

  it('refuses the template plan the project started with', async () => {
    const template = '# Plan\n\nDescribe your steps here.\n';
    const project = { ...simple, files: { ...simple.files, 'PLAN.md': template } };
    await expect(exit(study(project, PLAN), { 'PLAN.md': template })).rejects.toMatchObject({
      message: 'PLAN.md has no plan for this stage yet.',
      reason: 'PBL_EXIT_ARTIFACT_UNCHANGED',
      status: 409,
    });
    await expect(
      exit(study(project, PLAN), { 'PLAN.md': template + '\n1. Return a greeting.\n' }),
    ).resolves.toBeUndefined();
  });

  it('refuses a plan identical to the one accepted for the previous milestone', async () => {
    const earlier = '## Greeting\n\nReturn a formatted greeting.\n';
    const row = study(lab, PLAN, 1);
    acceptPlan(row, 'greeting', earlier);
    await expect(exit(row, { 'PLAN.md': earlier })).rejects.toMatchObject({
      message: 'PLAN.md has no plan for this stage yet.',
      reason: 'PBL_EXIT_ARTIFACT_UNCHANGED',
    });
  });

  it('compares a later milestone with the template when no earlier plan was accepted', async () => {
    const template = '# Plan\n';
    const project = { ...simple, definition: lab.definition, files: { 'PLAN.md': template } };
    const row = study(project, PLAN, 1);
    expect(row.state.collected.greeting!.plan).toBeNull();
    await expect(exit(row, { 'PLAN.md': template })).rejects.toMatchObject({
      reason: 'PBL_EXIT_ARTIFACT_UNCHANGED',
    });
  });

  it.each([
    ['rewrites the accepted section', '## Greeting\n\nReturn something else.\n\n## Normalize\n'],
    ['drops the accepted section', '## Normalize\n\nTrim the name first.\n'],
    ['adds nothing but whitespace', '## Greeting\n\nReturn a formatted greeting.\n\n \n'],
  ])('refuses an incremental plan that %s', async (_case, text) => {
    const row = study(lab, PLAN, 1);
    acceptPlan(row, 'greeting', '## Greeting\n\nReturn a formatted greeting.\n');
    await expect(exit(row, { 'PLAN.md': text })).rejects.toMatchObject({
      message: 'Preserve the approved earlier plan and append the current milestone section.',
      status: 409,
      reason: 'PBL_PLAN_EARLIER_CHANGED',
    });
  });

  it('accepts an incremental plan that keeps the accepted section and appends its own', async () => {
    const earlier = '## Greeting\n\nReturn a formatted greeting.\n';
    const row = study(lab, PLAN, 1);
    acceptPlan(row, 'greeting', earlier);
    await expect(
      exit(row, { 'PLAN.md': earlier + '\n## Normalize\n\nTrim the name first.\n' }),
    ).resolves.toBeUndefined();
    // The accepted length is on record, so no stored plan text has to be read back.
    expect(query).not.toHaveBeenCalled();
  });

  it('accepts the first plan of a project and never asks whether code was built', async () => {
    for (const project of [simple, lab]) {
      await expect(
        exit(study(project, PLAN), { 'PLAN.md': '1. Return a greeting.\n' }, 'any'),
      ).resolves.toBeUndefined();
    }
    expect(mocks.isBuilt).not.toHaveBeenCalled();
  });

  it('accepts a plan whatever the code looks like', async () => {
    mocks.isBuilt.mockResolvedValue(false);
    const row = study(lab, PLAN);
    // No source file, and a fingerprint equal to nothing on record: neither is a plan concern.
    await expect(exit(row, { 'PLAN.md': '1. Return a greeting.\n' })).resolves.toBeUndefined();
  });
});

describe('accepting the saved code', () => {
  const plan = '1. Return a greeting.\n';
  const code = 'def greet(name):\n    return f"Hello, {name}!"\n';
  it('accepts a restored version that passed this milestone, and rejects a different artifact with the same bytes', async () => {
    const row = study(fourStageStudyProject(lab), 2);
    const files = { 'PLAN.md': plan, 'src/greeting.py': code };
    const fingerprint = filesFingerprint(files);
    acceptPlan(row, 'greeting', plan, fingerprint);
    const work = row.state.collected.greeting!;
    work.code = {
      kind: 'code',
      id: 'restored',
      milestoneId: 'greeting',
      revision: 1,
      workspaceRevisionId: fingerprint,
      value: 'Restored code',
    };
    work.tests = {
      id: 'evaluation',
      status: 'passed',
      stageIndex: 2,
      milestoneId: 'greeting',
      evaluator: 'sandbox',
      codeArtifactId: 'restored',
      revision: { id: fingerprint, provider: 'sandbox', createdAt: '2026-01-01' },
      decisionRecordIds: [],
      startedAt: '2026-01-01',
      completedAt: '2026-01-01',
    };
    await expect(exit(row, files, fingerprint)).resolves.toBeUndefined();
    expect(mocks.isBuilt).not.toHaveBeenCalled();
    work.tests.codeArtifactId = 'a different submission';
    await expect(exit(row, files, fingerprint)).rejects.toMatchObject({
      reason: 'PBL_EXIT_TESTS_STALE',
    });
  });
  function coding(project = lab) {
    const row = study(project, CODE);
    acceptPlan(row, 'greeting', plan);
    return row;
  }

  it.each([
    ['there is only the plan', { 'PLAN.md': plan }],
    ['every source file is empty', { 'PLAN.md': plan, 'src/greeting.py': '', 'src/util.py': '\n' }],
    ['there are no files at all', {}],
  ])('refuses when %s', async (_case, files: Record<string, string>) => {
    await expect(exit(coding(), files)).rejects.toMatchObject({
      message: 'No code artifact exists.',
      status: 409,
      reason: 'PBL_EXIT_ARTIFACT_UNCHANGED',
    });
    expect(mocks.isBuilt).not.toHaveBeenCalled();
  });

  it.each([
    ['was edited', plan + '2. Also shout.\n'],
    ['was emptied', ''],
  ])('refuses when the accepted PLAN.md %s', async (_case, current) => {
    await expect(
      exit(coding(), { 'PLAN.md': current, 'src/greeting.py': code }),
    ).rejects.toMatchObject({
      message: 'Restore the approved PLAN.md before continuing to tests.',
      reason: 'PBL_EXIT_PLAN_CHANGED',
      status: 409,
    });
    expect(mocks.isBuilt).not.toHaveBeenCalled();
  });

  it('refuses when the accepted PLAN.md was deleted', async () => {
    await expect(exit(coding(), { 'src/greeting.py': code })).rejects.toMatchObject({
      reason: 'PBL_EXIT_PLAN_CHANGED',
    });
  });

  it('refuses files that have not changed since the plan was accepted', async () => {
    await expect(
      exit(coding(), { 'PLAN.md': plan, 'src/greeting.py': code }, 'at-plan'),
    ).rejects.toMatchObject({
      message: 'The code has not changed since the plan was approved.',
      reason: 'PBL_EXIT_ARTIFACT_UNCHANGED',
      status: 409,
    });
    expect(mocks.isBuilt).not.toHaveBeenCalled();
  });

  it('refuses until the current files have been built', async () => {
    mocks.isBuilt.mockResolvedValue(false);
    const row = coding();
    await expect(
      exit(row, { 'PLAN.md': plan, 'src/greeting.py': code }, 'edited'),
    ).rejects.toMatchObject({
      message: 'Build the current files successfully before continuing to tests.',
      reason: 'PBL_EXIT_BUILD_REQUIRED',
      status: 409,
    });
    // The build that counts is the one of exactly the files being accepted.
    expect(mocks.isBuilt).toHaveBeenCalledExactlyOnceWith(store, row, 'edited');
  });

  it('accepts changed, built code under the accepted plan', async () => {
    const row = coding();
    await expect(
      exit(row, { 'PLAN.md': plan, 'src/greeting.py': code }, 'edited'),
    ).resolves.toBeUndefined();
    expect(mocks.isBuilt).toHaveBeenCalledExactlyOnceWith(store, row, 'edited');
  });

  it('checks only the code and its build when no plan is on record', async () => {
    const row = study(lab, CODE);
    expect(row.state.collected.greeting!.plan).toBeNull();
    await expect(
      exit(row, { 'PLAN.md': 'anything', 'src/greeting.py': code }, 'at-plan'),
    ).resolves.toBeUndefined();
    mocks.isBuilt.mockResolvedValue(false);
    await expect(
      exit(row, { 'PLAN.md': 'anything', 'src/greeting.py': code }),
    ).rejects.toMatchObject({ reason: 'PBL_EXIT_BUILD_REQUIRED' });
  });

  it('reports the first unmet fact: code, then plan, then change, then build', async () => {
    mocks.isBuilt.mockResolvedValue(false);
    const row = coding();
    const changedPlan = plan + 'edited';
    await expect(exit(row, { 'PLAN.md': changedPlan }, 'at-plan')).rejects.toThrow(
      'No code artifact exists.',
    );
    await expect(
      exit(row, { 'PLAN.md': changedPlan, 'src/greeting.py': code }, 'at-plan'),
    ).rejects.toMatchObject({ reason: 'PBL_EXIT_PLAN_CHANGED' });
    await expect(
      exit(row, { 'PLAN.md': plan, 'src/greeting.py': code }, 'at-plan'),
    ).rejects.toMatchObject({ reason: 'PBL_EXIT_ARTIFACT_UNCHANGED' });
    await expect(
      exit(row, { 'PLAN.md': plan, 'src/greeting.py': code }, 'edited'),
    ).rejects.toMatchObject({ reason: 'PBL_EXIT_BUILD_REQUIRED' });
  });
});

describe('what PLAN.md holds when a plan step begins', () => {
  const template = '# Plan\n\nDescribe your steps here.\n';
  const templated = { ...lab, files: { ...lab.files, 'PLAN.md': template } };
  const earlier = '## Greeting\n\nReturn a formatted greeting.\n';
  const baseline = (row: Study) => planBaseline(row.project!, row.state);

  it('is the starter file in the first milestone', () => {
    expect(baseline(study(templated, PLAN))).toBe(digest(template));
    // A project may start from a blank PLAN.md.
    expect(lab.files['PLAN.md']).toBe('');
    expect(baseline(study(lab, PLAN))).toBe(digest(''));
  });

  it('is an empty file when the project ships no PLAN.md', () => {
    const { 'PLAN.md': _plan, ...files } = lab.files;
    const bare = { ...lab, files };
    expect(bare.files).not.toHaveProperty('PLAN.md');
    expect(baseline(study(bare, PLAN))).toBe(digest(''));
    // The same in a later milestone that has no accepted plan before it.
    expect(baseline(study(bare, PLAN, 1))).toBe(digest(''));
  });

  it('is not the plan accepted for the milestone the learner is in', () => {
    // Accepted in this milestone and then reopened: the step still began from the starter.
    const row = study(templated, PLAN);
    acceptPlan(row, 'greeting', earlier);
    expect(baseline(row)).toBe(digest(template));
  });

  it('is the plan accepted for the previous milestone in a later one', () => {
    const row = study(templated, PLAN, 1);
    acceptPlan(row, 'greeting', earlier);
    expect(baseline(row)).toBe(digest(earlier));
    expect(baseline(row)).toBe(row.state.collected.greeting!.plan!.contentHash);
    // Its own accepted plan does not replace the one it was extended from.
    acceptPlan(row, 'normalize', earlier + '\n## Normalize\n');
    expect(baseline(row)).toBe(digest(earlier));
  });

  it('falls back to the starter file when the previous milestone has no accepted plan', () => {
    const row = study(templated, PLAN, 1);
    expect(row.state.collected.greeting!.plan).toBeNull();
    expect(baseline(row)).toBe(digest(template));
    expect(baseline(study(lab, PLAN, 1))).toBe(digest(''));
  });

  it('is the same at every step of the milestone', () => {
    const row = study(templated, CODE, 1);
    acceptPlan(row, 'greeting', earlier);
    expect(baseline(row)).toBe(digest(earlier));
    expect(baseline(study(templated, CODE))).toBe(digest(template));
  });
});

describe('whether the saved files hold the work of the current step', () => {
  const template = '# Plan\n\nDescribe your steps here.\n';
  // The same project, started from a PLAN.md that already has text in it.
  const templated = { ...lab, files: { ...lab.files, 'PLAN.md': template } };
  const earlier = '## Greeting\n\nReturn a formatted greeting.\n';
  const starter = lab.files['src/greeting.py']!;
  const code = 'def greet(name):\n    return f"Hello, {name}!"\n';

  describe('in the plan step', () => {
    it.each([
      ['is missing', {}],
      ['is empty', { 'PLAN.md': '' }],
      ['holds only whitespace', { 'PLAN.md': ' \n\t\n' }],
    ])('finds no plan when PLAN.md %s', (_case, files: Record<string, string>) => {
      // Blank is not a plan, whether the project started blank or from a template.
      expect(onDisk(study(lab, PLAN), files)).toBe(false);
      expect(onDisk(study(templated, PLAN), files)).toBe(false);
    });

    it('finds no plan in the file the project started with', () => {
      expect(onDisk(study(templated, PLAN), { 'PLAN.md': template })).toBe(false);
    });

    it('finds the plan once PLAN.md differs from the file the project started with', () => {
      expect(
        onDisk(study(templated, PLAN), { 'PLAN.md': template + '\n1. Return a greeting.\n' }),
      ).toBe(true);
      // A project that starts blank has a plan as soon as anything is written.
      expect(lab.files['PLAN.md']).toBe('');
      expect(onDisk(study(lab, PLAN), { 'PLAN.md': '1. Return a greeting.\n' })).toBe(true);
    });

    it('finds no plan in a later milestone while PLAN.md is the plan accepted before it', () => {
      const row = study(lab, PLAN, 1);
      acceptPlan(row, 'greeting', earlier);
      expect(onDisk(row, { 'PLAN.md': earlier })).toBe(false);
    });

    it('finds the plan in a later milestone once the accepted plan was extended', () => {
      const row = study(lab, PLAN, 1);
      acceptPlan(row, 'greeting', earlier);
      expect(onDisk(row, { 'PLAN.md': earlier + '\n## Normalize\n\nTrim the name first.\n' })).toBe(
        true,
      );
    });

    it('compares a later milestone with the starter file when no earlier plan was accepted', () => {
      const row = study(templated, PLAN, 1);
      expect(row.state.collected.greeting!.plan).toBeNull();
      expect(onDisk(row, { 'PLAN.md': template })).toBe(false);
      expect(onDisk(row, { 'PLAN.md': template + '\n## Normalize\n' })).toBe(true);
    });

    it('reads only PLAN.md: neither other files nor the fingerprint make a plan', () => {
      const row = study(templated, PLAN);
      // A workspace fingerprint is on record for this milestone; the plan step ignores it.
      acceptPlan(row, 'greeting', template, 'at-plan');
      expect(onDisk(row, { 'PLAN.md': template, 'src/greeting.py': code }, 'edited')).toBe(false);
      // Nor does an unchanged fingerprint hide a plan that is there.
      expect(onDisk(row, { 'PLAN.md': template + 'More.\n' }, 'at-plan')).toBe(true);
    });
  });

  describe('in the code step', () => {
    function coding() {
      const row = study(lab, CODE);
      acceptPlan(row, 'greeting', earlier);
      return row;
    }

    it.each([
      ['there is only the plan', { 'PLAN.md': earlier }],
      [
        'every source file is blank',
        { 'PLAN.md': earlier, 'src/greeting.py': '', 'src/util.py': ' \n' },
      ],
      ['there are no files at all', {}],
    ])('finds no code when %s', (_case, files: Record<string, string>) => {
      // The files did change since the plan was accepted; there is still no code in them.
      expect(onDisk(coding(), files, 'edited')).toBe(false);
      expect(onDisk(study(lab, CODE), files, 'edited')).toBe(false);
    });

    it('finds no code while the files are the ones the plan was accepted with', () => {
      expect(onDisk(coding(), { 'PLAN.md': earlier, 'src/greeting.py': starter }, 'at-plan')).toBe(
        false,
      );
    });

    it('finds the code once the files changed since the plan was accepted', () => {
      expect(onDisk(coding(), { 'PLAN.md': earlier, 'src/greeting.py': code }, 'edited')).toBe(
        true,
      );
    });

    it('finds the code in any source file when no accepted plan is on record', () => {
      const row = study(lab, CODE);
      expect(row.state.collected.greeting!.plan).toBeNull();
      expect(onDisk(row, { 'PLAN.md': '', 'src/greeting.py': starter }, 'anything')).toBe(true);
    });

    it('does not judge the plan: an edited PLAN.md is the exit’s concern', () => {
      const files = { 'PLAN.md': earlier + 'edited', 'src/greeting.py': code };
      expect(onDisk(coding(), files, 'edited')).toBe(true);
      expect(onDisk(coding(), files, 'at-plan')).toBe(false);
    });
  });

  describe('compared with what the exit accepts', () => {
    /** The reason the exit gives for refusing these files, or null when it accepts them. */
    async function refusal(row: Study, files: Record<string, string>, fingerprint: string) {
      try {
        await exit(row, files, fingerprint);
        return null;
      } catch (error) {
        return (error as { reason?: string }).reason ?? 'no reason code';
      }
    }
    const extended = earlier + '\n## Normalize\n\nTrim the name first.\n';

    it.each<[string, Record<string, string>, boolean, string | null]>([
      ['no PLAN.md', {}, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      ['an empty PLAN.md', { 'PLAN.md': '' }, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      ['a blank PLAN.md', { 'PLAN.md': ' \n\t' }, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      ['the starter PLAN.md', { 'PLAN.md': template }, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      ['the starter with a step added', { 'PLAN.md': template + '1. Greet.\n' }, true, null],
      ['a plan written from scratch', { 'PLAN.md': '1. Return a greeting.\n' }, true, null],
      [
        'a changed source file beside the starter PLAN.md',
        { 'PLAN.md': template, 'src/greeting.py': code },
        false,
        'PBL_EXIT_ARTIFACT_UNCHANGED',
      ],
    ])('agrees on the first plan for %s', async (_case, files, saved, reason) => {
      const row = study(templated, PLAN);
      expect(onDisk(row, files, filesFingerprint(files))).toBe(saved);
      expect(await refusal(row, files, filesFingerprint(files))).toBe(reason);
    });

    it.each<[string, Record<string, string>, boolean, string | null]>([
      ['no PLAN.md', {}, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      ['a blank PLAN.md', { 'PLAN.md': '\n' }, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      ['the plan accepted before', { 'PLAN.md': earlier }, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      ['the accepted plan with a new section', { 'PLAN.md': extended }, true, null],
      // Refused, but for what was done to the earlier plan, not for want of a plan.
      [
        'the accepted plan with only whitespace added',
        { 'PLAN.md': earlier + '\n \n' },
        true,
        'PBL_PLAN_EARLIER_CHANGED',
      ],
      [
        'a plan that dropped the accepted section',
        { 'PLAN.md': '## Normalize\n\nTrim the name first.\n' },
        true,
        'PBL_PLAN_EARLIER_CHANGED',
      ],
    ])('agrees on a later plan for %s', async (_case, files, saved, reason) => {
      const row = study(lab, PLAN, 1);
      acceptPlan(row, 'greeting', earlier);
      expect(onDisk(row, files, filesFingerprint(files))).toBe(saved);
      expect(await refusal(row, files, filesFingerprint(files))).toBe(reason);
    });

    // What the workspace held when the plan was accepted.
    const atPlan = { 'PLAN.md': earlier, 'src/greeting.py': starter };
    it.each<[string, Record<string, string>, boolean, string | null]>([
      ['the files the plan was accepted with', atPlan, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      ['only the plan', { 'PLAN.md': earlier }, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      [
        'blank source files',
        { 'PLAN.md': earlier, 'src/greeting.py': '', 'src/util.py': '\n' },
        false,
        'PBL_EXIT_ARTIFACT_UNCHANGED',
      ],
      ['no files at all', {}, false, 'PBL_EXIT_ARTIFACT_UNCHANGED'],
      ['an edited source file', { 'PLAN.md': earlier, 'src/greeting.py': code }, true, null],
      ['a new source file', { ...atPlan, 'src/util.py': 'def trim(name): ...\n' }, true, null],
      [
        'a source file changed only in whitespace',
        { ...atPlan, 'src/greeting.py': starter + '\n' },
        true,
        null,
      ],
    ])('agrees on the code for %s', async (_case, files, saved, reason) => {
      const row = study(lab, CODE);
      acceptPlan(row, 'greeting', earlier, filesFingerprint(atPlan));
      expect(onDisk(row, files, filesFingerprint(files))).toBe(saved);
      expect(await refusal(row, files, filesFingerprint(files))).toBe(reason);
    });

    it('agrees on the code when no accepted plan is on record', async () => {
      const row = study(lab, CODE);
      const files = { 'PLAN.md': '', 'src/greeting.py': starter };
      expect(onDisk(row, files, filesFingerprint(files))).toBe(true);
      expect(await refusal(row, files, filesFingerprint(files))).toBeNull();
      const blank = { 'PLAN.md': '', 'src/greeting.py': '' };
      expect(onDisk(row, blank, filesFingerprint(blank))).toBe(false);
      expect(await refusal(row, blank, filesFingerprint(blank))).toBe(
        'PBL_EXIT_ARTIFACT_UNCHANGED',
      );
    });

    it('never refuses as unchanged what it counted as saved, built or not', async () => {
      mocks.isBuilt.mockResolvedValue(false);
      const row = study(lab, CODE);
      acceptPlan(row, 'greeting', earlier, filesFingerprint(atPlan));
      const files = { 'PLAN.md': earlier, 'src/greeting.py': code };
      expect(onDisk(row, files, filesFingerprint(files))).toBe(true);
      // The work exists; what is missing is a build of it.
      expect(await refusal(row, files, filesFingerprint(files))).toBe('PBL_EXIT_BUILD_REQUIRED');
    });
  });
});
