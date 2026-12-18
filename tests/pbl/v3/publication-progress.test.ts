import { expect, it, vi } from 'vitest';
import { createCollectedMilestoneState } from '@/lib/pbl/v3/domain/orchestration/state';
import {
  allowedStudentActions,
  completeArtifactReview,
  completeCurrentStage,
  completeTutorStage,
  markStageOpened,
  recordEvaluation,
  recordQuiz,
  startOrchestration,
} from '@/lib/pbl/v3/domain/orchestration/transition';
import type { PblSessionState } from '@/lib/pbl/v3/domain/orchestration/types';
import { fourStageProject } from '@/lib/pbl/v3/domain/project/project-schema';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { reviseLearningProgress } from '@/lib/server/pbl-v3/publication-progress';

vi.mock('server-only', () => ({}));

const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' }).definition;
const project = fourStageProject({ ...lab, milestones: lab.milestones.slice(0, 1) });
const milestoneId = project.milestones[0]!.id;
const decision = project.milestones[0]!.decisions[0]!;

function tested(status: 'passed' | 'failed' = 'passed') {
  const state = startOrchestration(project).state;
  state.position.stageIndex = 2;
  state.decisionRevisions = { [decision]: 1 };
  Object.assign(state.milestones[0]!, { stageIndex: 2, completedStageIndexes: [0, 1] });
  state.collected[milestoneId] = {
    ...createCollectedMilestoneState(),
    openedStages: [0, 1, 2],
    decisions: [{ id: decision, chosen: 'approach', revision: 1 }],
    decisionRecordIds: { [decision]: 'choice' },
    plan: { kind: 'plan', id: 'plan', revision: 0, milestoneId, contentHash: 'plan-hash' },
    planReviewCompleted: true,
    code: {
      kind: 'code',
      id: 'code',
      revision: 0,
      milestoneId,
      value: 'code',
      workspaceRevisionId: 'files',
    },
  };
  return evaluate(state, 'old', status);
}

function evaluate(state: PblSessionState, id: string, status: 'passed' | 'failed') {
  return recordEvaluation(
    project,
    state,
    {
      id,
      status,
      evaluator: 'tests',
      milestoneId,
      stageIndex: 2,
      revision: { id: 'files', provider: 'sandbox', createdAt: '' },
      codeArtifactId: 'code',
      decisionRecordIds: ['choice'],
      startedAt: '',
      completedAt: '',
    },
    { remediationId: 'repair' },
  ).state;
}

function recap(state: PblSessionState) {
  const reviewed = completeArtifactReview(project, state, 'code').state;
  return markStageOpened(project, completeCurrentStage(project, reviewed).state).state;
}

const reviewing = recap(tested());
const graded = recordQuiz(project, reviewing, {
  id: 'quiz',
  attempt: 1,
  passed: true,
  score: 1,
  total: 1,
  wrong: [],
}).state;
const completed = completeTutorStage(project, graded).state;

it.each([0, 1, 2])('leaves untested work untouched at step index %i', (stageIndex) => {
  const state = startOrchestration(project).state;
  state.position.stageIndex = stageIndex;
  state.milestones[0]!.stageIndex = stageIndex;
  expect(reviseLearningProgress(state, 'assessment')).toEqual(structuredClone(state));
});

it('invalidates the prior test receipt after a learner edit already cleared the verdict', () => {
  const state = tested();
  state.collected[milestoneId]!.tests = null;
  expect(reviseLearningProgress(state, 'assessment').milestones[0]!.evaluationIds).toEqual([]);
});

it.each([tested('failed'), tested(), reviewing, completed])(
  'requires a fresh test on the same implementation (%#)',
  (state) => {
    const original = structuredClone(state);
    const revised = reviseLearningProgress(state, 'assessment');
    expect(state).toEqual(original);
    expect(revised.position.stageIndex).toBe(2);
    expect(revised.status).toBe('waiting_for_student');
    expect(revised.lastSequence).toBe(state.lastSequence);
    expect(revised.decisionRevisions).toEqual(state.decisionRevisions);
    expect(revised.milestones[0]).toMatchObject({
      status: 'active',
      stageIndex: 2,
      completedStageIndexes: [0, 1],
      evaluationIds: [],
    });
    expect(revised.collected[milestoneId]).toMatchObject({
      ...state.collected[milestoneId],
      openedStages: [0, 1, 2],
      codeReviewCompleted: false,
      tests: null,
      remediation: null,
      quiz: null,
      recapCompleted: false,
      recapParticipated: false,
    });
    expect(allowedStudentActions(project, revised)).toContain('evaluate');
    expect(allowedStudentActions(project, revised)).not.toContain('next');
    expect(recap(evaluate(revised, 'new', 'passed')).position.stageIndex).toBe(3);
  },
);

it.each([tested(), reviewing, completed])(
  'requires a fresh discussion after a decision change (%#)',
  (state) => {
    const revised = reviseLearningProgress(state, 'decision');
    const fresh = startOrchestration(project).state;
    fresh.collected[milestoneId]!.preserveExistingWork = true;
    expect(revised).toEqual({
      ...fresh,
      lastSequence: state.lastSequence,
    });
    expect(allowedStudentActions(project, revised)).toEqual([]);
    expect(allowedStudentActions(project, markStageOpened(project, revised).state)).toEqual([
      'chat',
      'decide',
    ]);
  },
);

it('rejects other journeys rather than dropping progress', () => {
  expect(() => reviseLearningProgress(startOrchestration(lab).state, 'decision')).toThrow();
  expect(() =>
    reviseLearningProgress(startOrchestration(fourStageProject(lab)).state, 'assessment'),
  ).toThrow();
});
