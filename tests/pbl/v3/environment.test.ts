import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { recoveredProgress } from '@/lib/server/pbl-v3/environment';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { startOrchestration } from '@/lib/pbl/v3/domain/orchestration/transition';
import type { Study } from '@/lib/server/pbl-v3/store';
import { createHash } from 'node:crypto';
const project = installedProject({ id: 'greeting-python', version: '1.0.0' });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const files = {
  'PLAN.md': 'Return a formatted greeting.',
  'greeting.py': 'def greet(name): return f"Hello, {name}!"',
};
/** The identity of a whole file set, as a snapshot of the workspace records it. */
const fingerprintOf = (snapshot: Record<string, string>) =>
  hash(JSON.stringify(Object.entries(snapshot).sort(([a], [b]) => a.localeCompare(b))));
const fingerprint = fingerprintOf(files);
function row() {
  const state = startOrchestration(project.definition).state;
  state.position.stageIndex = 5;
  state.milestones[0]!.completedStageIndexes = [0, 1, 2, 3, 4];
  const collected = state.collected.greeting!;
  collected.plan = {
    id: 'plan',
    kind: 'plan',
    milestoneId: 'greeting',
    revision: 1,
    contentHash: hash(files['PLAN.md']),
    workspaceRevisionId: 'older-code',
  };
  collected.code = {
    id: 'code',
    kind: 'code',
    milestoneId: 'greeting',
    revision: 1,
    value: 'reviewed',
    workspaceRevisionId: fingerprint,
  };
  collected.tests = {
    id: 'test',
    status: 'passed',
    evaluator: 'sandbox-command',
    milestoneId: 'greeting',
    stageIndex: 4,
    revision: { id: fingerprint, provider: 'sandbox', createdAt: '' },
    decisionRecordIds: [],
    startedAt: '',
    completedAt: '',
  };
  collected.planReviewCompleted = collected.codeReviewCompleted = collected.recapCompleted = true;
  collected.quiz = { id: 'quiz', attempt: 1, passed: true, score: 1, total: 1, wrong: [] };
  return { state, evaluation: null } as Study;
}
describe('restored workspace evidence', () => {
  it('preserves matching plan content, reviewed code and tests despite the older plan workspace hash', () => {
    const original = row();
    const result = recoveredProgress(original, project, files);
    expect(result.reset).toBe(false);
    expect(result.reentered).toBe(false);
    expect(result.state.position.stageIndex).toBe(5);
    expect(result.state.collected.greeting?.tests?.status).toBe('passed');
    expect(result.state.collected.greeting?.planReviewCompleted).toBe(true);
    // The accepted plan is returned as it was recorded, older workspace hash included.
    expect(result.state.collected.greeting?.plan).toEqual(original.state.collected.greeting?.plan);
    expect(result.state.collected.greeting?.plan?.workspaceRevisionId).toBe('older-code');
    expect(original.state.collected.greeting?.plan?.workspaceRevisionId).toBe('older-code');
  });
  it.each([
    ['PLAN.md', 2],
    ['greeting.py', 3],
  ] as const)(
    'rewinds to the %s production stage instead of stranding a learner in the quiz',
    (path, stage) => {
      const result = recoveredProgress(row(), project, { ...files, [path]: 'old file' });
      expect(result.reset).toBe(true);
      expect(result.state.position.stageIndex).toBe(stage);
      expect(result.state.collected.greeting).toMatchObject({
        code: null,
        tests: null,
        quiz: null,
        recapCompleted: false,
      });
      expect(result.state.milestones[0]?.completedStageIndexes.every((i) => i < stage)).toBe(true);
      if (path === 'greeting.py')
        expect(result.state.collected.greeting?.planReviewCompleted).toBe(true);
    },
  );
  it('drops an interrupted evaluation without applying its old command to the new environment', () => {
    const original = row();
    original.evaluation = { id: 'old-command', fingerprint, stageKey: 'greeting:4', startedAt: '' };
    const result = recoveredProgress(original, project, files);
    expect(result.state.position.stageIndex).toBe(4);
    expect(result.state.collected.greeting?.tests).toBeNull();
  });
});

describe('opened steps after a restore', () => {
  // The learner stands at the quiz; the teaching, plan and code steps were opened on the way.
  function openedRow() {
    const study = row();
    study.state.collected.greeting!.openedStages = [0, 2, 3];
    return study;
  }
  it('keeps every opened step when the restored files match and progress stays put', () => {
    const original = openedRow();
    const result = recoveredProgress(original, project, files);
    expect(result).toMatchObject({ reset: false, reentered: false });
    expect(result.state.position.stageIndex).toBe(5);
    expect(result.state.collected.greeting?.openedStages).toEqual([0, 2, 3]);
  });
  it('keeps every opened step when evidence is dropped but the learner stays on the same step', () => {
    const original = openedRow();
    // The learner stands at the test step; the recorded run belongs to other files.
    original.state.position.stageIndex = 4;
    original.state.milestones[0]!.completedStageIndexes = [0, 1, 2, 3];
    original.state.collected.greeting!.tests!.revision.id = 'files-tested-later';
    original.state.collected.greeting!.quiz = null;
    original.state.collected.greeting!.recapCompleted = false;
    const result = recoveredProgress(original, project, files);
    expect(result).toMatchObject({ reset: true, reentered: false });
    expect(result.state.position.stageIndex).toBe(4);
    expect(result.state.collected.greeting?.tests).toBeNull();
    expect(result.state.collected.greeting?.code).toEqual(original.state.collected.greeting?.code);
    expect(result.state.collected.greeting?.openedStages).toEqual([0, 2, 3]);
  });
  it.each([
    ['PLAN.md', 2, [0]],
    ['greeting.py', 3, [0, 2]],
  ] as const)(
    'drops the opening of the %s step it lands on and of every step after it',
    (path, stage, kept) => {
      const original = openedRow();
      const result = recoveredProgress(original, project, { ...files, [path]: 'old file' });
      expect(result).toMatchObject({ reset: true, reentered: true });
      expect(result.state.position.stageIndex).toBe(stage);
      expect(result.state.collected.greeting?.openedStages).toEqual(kept);
      expect(original.state.collected.greeting?.openedStages).toEqual([0, 2, 3]);
    },
  );
  it('keeps the earlier openings when progress moves back to the test step', () => {
    const original = openedRow();
    original.evaluation = { id: 'old-command', fingerprint, stageKey: 'greeting:4', startedAt: '' };
    const result = recoveredProgress(original, project, files);
    expect(result).toMatchObject({ reset: true, reentered: true });
    expect(result.state.position.stageIndex).toBe(4);
    expect(result.state.collected.greeting?.openedStages).toEqual([0, 2, 3]);
  });
  it('drops openings at and after the landing step when a rewind crosses milestones', () => {
    const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
    const state = startOrchestration(lab.definition).state;
    state.position = { milestoneIndex: 1, milestoneId: 'normalize', stageIndex: 3 };
    state.milestones[0]!.status = 'completed';
    state.milestones[0]!.completedStageIndexes = [0, 1, 2, 3, 4, 5, 6];
    state.milestones[1]!.status = 'active';
    state.collected.greeting!.openedStages = [0, 2, 3, 6];
    state.collected.normalize!.openedStages = [0, 2];
    const study = {
      state,
      evaluation: null,
      environment_recovery: {
        requestId: 'old',
        savedPosition: { revision: 2, milestoneIndex: 0, stageIndex: 3, fingerprint },
      },
    } as Study;
    const result = recoveredProgress(study, lab, files, 2);
    expect(result).toMatchObject({ reset: true, reentered: true });
    expect(result.state.position).toMatchObject({
      milestoneIndex: 0,
      milestoneId: 'greeting',
      stageIndex: 3,
    });
    // The landing milestone keeps what was opened before the landing step.
    expect(result.state.collected.greeting?.openedStages).toEqual([0, 2]);
    expect(result.state.milestones[0]!.completedStageIndexes).toEqual([0, 1, 2]);
    // The milestone left behind starts over, so nothing in it is opened.
    expect(result.state.collected.normalize?.openedStages ?? []).toEqual([]);
    expect(study.state.collected.greeting?.openedStages).toEqual([0, 2, 3, 6]);
    expect(study.state.collected.normalize?.openedStages).toEqual([0, 2]);
  });
});

describe('an opened plan or code step after a restore that leaves the learner on it', () => {
  const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
  const starter = project.files;
  const acceptedPlan = files['PLAN.md'];
  /** The files as they stood when the plan was accepted: the plan, and the code not yet written. */
  const planned = { 'PLAN.md': acceptedPlan, 'greeting.py': starter['greeting.py']! };
  const kindOf = (stageIndex: number) => project.definition.milestones[0]!.stages[stageIndex]!;
  /** The learner stands at one step of the first milestone; nothing later is recorded yet. */
  function standingAt(stageIndex: number, openedStages: number[] | undefined) {
    const state = startOrchestration(project.definition).state;
    state.position.stageIndex = stageIndex;
    state.milestones[0]!.stageIndex = stageIndex;
    state.milestones[0]!.completedStageIndexes = Array.from({ length: stageIndex }, (_, i) => i);
    const collected = state.collected.greeting!;
    if (openedStages) collected.openedStages = openedStages;
    if (stageIndex > 2) {
      collected.plan = {
        id: 'plan',
        kind: 'plan',
        milestoneId: 'greeting',
        revision: 0,
        contentHash: hash(acceptedPlan),
        workspaceRevisionId: fingerprintOf(planned),
      };
      collected.planReviewCompleted = true;
    }
    return { state, evaluation: null } as Study;
  }
  /** Restores the files and checks that the row handed in is left as it was. */
  function restore(study: Study, restored: Record<string, string>, definition = project) {
    const before = structuredClone(study);
    const result = recoveredProgress(study, definition, restored);
    expect(study).toEqual(before);
    return result;
  }

  it('fixes the steps these cases stand at', () => {
    expect(kindOf(0)).toMatchObject({ kind: 'mentor_say' });
    expect(kindOf(2)).toMatchObject({ kind: 'produce', writes: 'plan' });
    expect(kindOf(3)).toMatchObject({ kind: 'produce', writes: 'code' });
    expect(kindOf(6)).toMatchObject({ kind: 'mentor_say' });
    expect(starter['PLAN.md']).toBe('');
  });
  it.each([
    ['the starter file', starter],
    ['only blank lines', { ...starter, 'PLAN.md': ' \n\n' }],
    ['no plan file at all', { 'greeting.py': starter['greeting.py']! }],
  ] as const)('opens the plan step again when the restored PLAN.md is %s', (_label, restored) => {
    const result = restore(standingAt(2, [0, 2]), restored);
    expect(result).toMatchObject({ reset: false, reentered: true });
    expect(result.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex: 2 });
    expect(result.state.milestones[0]!.completedStageIndexes).toEqual([0, 1]);
    // Only the mark of the step the learner stands at is taken away.
    expect(result.state.collected.greeting?.openedStages).toEqual([0]);
  });
  it('keeps the plan step open when the restored PLAN.md holds a plan', () => {
    const result = restore(standingAt(2, [0, 2]), { ...starter, 'PLAN.md': acceptedPlan });
    expect(result).toMatchObject({ reset: false, reentered: false });
    expect(result.state.position.stageIndex).toBe(2);
    expect(result.state.collected.greeting?.openedStages).toEqual([0, 2]);
  });
  it.each([
    ['exactly the files the plan was accepted with', planned],
    ['a blank source file', { ...planned, 'greeting.py': '\n' }],
    ['no source file', { 'PLAN.md': acceptedPlan }],
  ] as const)('opens the code step again when the restored workspace is %s', (_label, restored) => {
    const original = standingAt(3, [0, 2, 3]);
    const result = restore(original, restored);
    expect(result).toMatchObject({ reset: false, reentered: true });
    expect(result.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex: 3 });
    expect(result.state.milestones[0]!.completedStageIndexes).toEqual([0, 1, 2]);
    expect(result.state.collected.greeting?.openedStages).toEqual([0, 2]);
    // The accepted plan is still the one on disk, so it stays accepted.
    expect(result.state.collected.greeting?.plan).toEqual(original.state.collected.greeting?.plan);
    expect(result.state.collected.greeting?.planReviewCompleted).toBe(true);
  });
  it('keeps the code step open when the restored source differs from the plan-acceptance files', () => {
    const result = restore(standingAt(3, [0, 2, 3]), files);
    expect(fingerprint).not.toBe(fingerprintOf(planned));
    expect(result).toMatchObject({ reset: false, reentered: false });
    expect(result.state.position.stageIndex).toBe(3);
    expect(result.state.collected.greeting?.openedStages).toEqual([0, 2, 3]);
  });
  it.each([
    ['is opened again', planned, true, [0, 2]],
    ['stays open', files, false, [0, 2, 3]],
  ] as const)(
    'still reports the dropped build of a code step that %s as a reset',
    (_label, restored, reentered, opened) => {
      const original = standingAt(3, [0, 2, 3]);
      // A build was running in the lost environment. It is dropped; the learner stays put.
      original.evaluation = {
        id: 'old-command',
        fingerprint: fingerprintOf(restored),
        stageKey: 'greeting:3',
        startedAt: '',
      };
      const result = restore(original, restored);
      expect(result).toMatchObject({ reset: true, reentered });
      expect(result.state.position.stageIndex).toBe(3);
      expect(result.state.milestones[0]!.completedStageIndexes).toEqual([0, 1, 2]);
      expect(result.state.collected.greeting?.openedStages).toEqual(opened);
    },
  );
  it('never takes the mark from an opened teaching step, whatever the files hold', () => {
    // The starter files would fail both the plan and the code rule.
    const result = restore(standingAt(0, [0]), starter);
    expect(result).toMatchObject({ reset: false, reentered: false });
    expect(result.state.position.stageIndex).toBe(0);
    expect(result.state.collected.greeting?.openedStages).toEqual([0]);
  });
  it('never takes the mark from an opened recap step', () => {
    const original = row();
    original.state.position.stageIndex = 6;
    original.state.milestones[0]!.completedStageIndexes = [0, 1, 2, 3, 4, 5];
    original.state.collected.greeting!.openedStages = [0, 2, 3, 6];
    const result = restore(original, files);
    expect(result).toMatchObject({ reset: false, reentered: false });
    expect(result.state.position.stageIndex).toBe(6);
    expect(result.state.collected.greeting?.openedStages).toEqual([0, 2, 3, 6]);
  });
  it.each([
    ['plan', 2, [0], starter],
    ['plan', 2, undefined, starter],
    ['code', 3, [0, 2], planned],
  ] as const)(
    'leaves a %s step that was not opened as it is: nothing is entered again',
    (_writes, stageIndex, opened, restored) => {
      const result = restore(standingAt(stageIndex, opened ? [...opened] : undefined), restored);
      expect(result).toMatchObject({ reset: false, reentered: false });
      expect(result.state.position.stageIndex).toBe(stageIndex);
      expect(result.state.collected.greeting?.openedStages).toEqual(opened);
    },
  );

  /** The second milestone's plan step, opened; the first milestone's plan is accepted. */
  function laterPlanStep() {
    const state = startOrchestration(lab.definition).state;
    state.position = { milestoneIndex: 1, milestoneId: 'normalize', stageIndex: 2 };
    state.milestones[0]!.status = 'completed';
    state.milestones[0]!.completedStageIndexes = [0, 1, 2, 3, 4, 5, 6];
    state.milestones[1]!.status = 'active';
    state.milestones[1]!.stageIndex = 2;
    state.milestones[1]!.completedStageIndexes = [0, 1];
    state.collected.greeting!.plan = {
      id: 'plan',
      kind: 'plan',
      milestoneId: 'greeting',
      revision: 0,
      contentHash: hash(acceptedPlan),
      workspaceRevisionId: 'files-at-the-first-plan',
    };
    state.collected.greeting!.openedStages = [0, 2, 3, 6];
    state.collected.normalize!.openedStages = [0, 2];
    return { state, evaluation: null } as Study;
  }
  const labFiles = { 'PLAN.md': acceptedPlan, 'src/greeting.py': files['greeting.py'] };
  it('opens a later milestone’s plan step again when PLAN.md is back to the earlier accepted plan', () => {
    expect(lab.definition.milestones[1]!.stages[2]).toMatchObject({
      kind: 'produce',
      writes: 'plan',
    });
    const result = restore(laterPlanStep(), labFiles, lab);
    expect(result).toMatchObject({ reset: false, reentered: true });
    expect(result.state.position).toMatchObject({
      milestoneIndex: 1,
      milestoneId: 'normalize',
      stageIndex: 2,
    });
    expect(result.state.collected.normalize?.openedStages).toEqual([0]);
    // The finished milestone is not touched.
    expect(result.state.collected.greeting?.openedStages).toEqual([0, 2, 3, 6]);
    expect(result.state.collected.greeting?.plan?.contentHash).toBe(hash(acceptedPlan));
    expect(result.state.milestones[1]!.completedStageIndexes).toEqual([0, 1]);
  });
  it('keeps a later milestone’s plan step open when PLAN.md has grown past the earlier plan', () => {
    const result = restore(
      laterPlanStep(),
      { ...labFiles, 'PLAN.md': acceptedPlan + '\n## Milestone 2\nTrim the name first.\n' },
      lab,
    );
    expect(result).toMatchObject({ reset: false, reentered: false });
    expect(result.state.position).toMatchObject({ milestoneIndex: 1, stageIndex: 2 });
    expect(result.state.collected.normalize?.openedStages).toEqual([0, 2]);
  });
});

it('rewinds later milestones to the saved position and drops only their current gates', () => {
  const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
  const state = startOrchestration(lab.definition).state;
  state.position = { milestoneIndex: 1, milestoneId: 'normalize', stageIndex: 3 };
  state.milestones[0]!.status = 'completed';
  state.milestones[1]!.status = 'active';
  state.collected.normalize!.codeReviewCompleted = true;
  const study = {
    state,
    evaluation: null,
    environment_recovery: {
      requestId: 'old',
      savedPosition: { revision: 2, milestoneIndex: 0, stageIndex: 3, fingerprint },
    },
  } as Study;
  const result = recoveredProgress(study, lab, files, 2);
  expect(result.reset).toBe(true);
  expect(result.state.position).toMatchObject({ milestoneIndex: 0, stageIndex: 3 });
  expect(result.state.collected.normalize!.codeReviewCompleted).toBe(false);
  expect(result.state.milestones[1]!.status).toBe('pending');
  expect(study.state.position.milestoneIndex).toBe(1);
});

it('keeps completed submission evidence when a restored application workspace has changed', () => {
  const original = row();
  original.state.status = 'completed';
  original.state.milestones[0]!.status = 'completed';
  const result = recoveredProgress(
    original,
    project,
    { ...files, 'greeting.py': 'runtime application changed a file' },
    0,
  );
  expect(result.reset).toBe(false);
  expect(result.state).toEqual(original.state);
  expect(result.state.collected.greeting?.tests?.status).toBe('passed');
});
