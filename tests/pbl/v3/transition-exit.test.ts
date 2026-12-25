import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { createPblSessionState, currentStage } from '@/lib/pbl/v3/domain/orchestration/state';
import {
  allowedStudentActions,
  assertStudentActionAllowed,
  completeArtifactReview,
  completeCurrentStage,
  completeTutorStage,
  isTutorLedStage,
  markStageOpened,
  recordArtifact,
  recordEvaluation,
  recordQuiz,
  stageOpened,
  startOrchestration,
  submitDecision,
} from '@/lib/pbl/v3/domain/orchestration/transition';
import type { EvaluationResult, PblSessionState } from '@/lib/pbl/v3/domain/orchestration/types';
import {
  fourStageProject,
  projectSchema,
  type ProjectDefinition,
} from '@/lib/pbl/v3/domain/project/project-schema';

// Two milestones of the seven steps: teaching, decisions, plan, code, tests, quiz, recap.
// The second milestone offers no decisions.
const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' }).definition;
const TEACH = 0;
const DECIDE = 1;
const PLAN = 2;
const CODE = 3;
const TESTS = 4;
const QUIZ = 5;
const RECAP = 6;

function evaluation(state: PblSessionState, status: EvaluationResult['status']): EvaluationResult {
  return {
    id: `evaluation-${state.lastSequence}`,
    status,
    evaluator: 'tests',
    milestoneId: state.position.milestoneId!,
    stageIndex: state.position.stageIndex,
    revision: { id: 'files', provider: 'sandbox', createdAt: '2026-01-01T00:00:00.000Z' },
    decisionRecordIds: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
  };
}

function decide(project: ProjectDefinition, state: PblSessionState): PblSessionState {
  const milestone = project.milestones[state.position.milestoneIndex]!;
  for (const decisionId of milestone.decisions) {
    const options = project.decisions.find((decision) => decision.id === decisionId)!.options;
    state = submitDecision(project, state, {
      decisionId,
      chosen: options[0]!.id,
      recordId: `record-${decisionId}`,
    }).state;
  }
  return state;
}

/** What the host records when the learner accepts the saved plan or code. */
function accept(project: ProjectDefinition, state: PblSessionState): PblSessionState {
  const stage = currentStage(project, state);
  if (stage?.kind !== 'produce') throw new Error('not a plan or code step');
  const artifact = {
    id: `${stage.writes}-${state.position.milestoneId}`,
    milestoneId: state.position.milestoneId!,
    revision: 0,
    workspaceRevisionId: 'files',
  };
  state = recordArtifact(
    project,
    state,
    stage.writes === 'plan'
      ? { ...artifact, kind: 'plan', contentHash: 'plan-hash' }
      : { ...artifact, kind: 'code', value: 'Reviewed sandbox files' },
  ).state;
  return stage.reviewRequired ? completeArtifactReview(project, state, stage.writes).state : state;
}

/** Leaves the current step the way the product does, with every fact it requires in place. */
function leave(project: ProjectDefinition, state: PblSessionState): PblSessionState {
  const stage = currentStage(project, state)!;
  if (stage.kind === 'mentor_say')
    return completeTutorStage(project, markStageOpened(project, state).state).state;
  if (stage.kind === 'dialogue') return completeCurrentStage(project, decide(project, state)).state;
  if (stage.kind === 'produce')
    return completeCurrentStage(project, accept(project, markStageOpened(project, state).state))
      .state;
  if (stage.kind === 'check' && stage.checker === 'tests')
    return completeCurrentStage(
      project,
      recordEvaluation(project, state, evaluation(state, 'passed'), { remediationId: 'repair' })
        .state,
    ).state;
  return completeCurrentStage(
    project,
    recordQuiz(project, state, {
      id: 'quiz',
      attempt: 1,
      passed: true,
      score: 1,
      total: 1,
      wrong: [],
    }).state,
  ).state;
}

function reach(stageIndex: number, milestoneIndex = 0, project = lab): PblSessionState {
  let state = startOrchestration(project).state;
  while (
    state.position.milestoneIndex !== milestoneIndex ||
    state.position.stageIndex !== stageIndex
  )
    state = leave(project, state);
  return state;
}

const opened = (state: PblSessionState, milestoneId = state.position.milestoneId!) =>
  state.collected[milestoneId]!.openedStages ?? [];

describe('the host fact that a tutor opened a step', () => {
  it('names teaching, plan, code and recap as tutor-led, and no other step', () => {
    const stages = lab.milestones[0]!.stages;
    expect(stages.map((stage) => isTutorLedStage(stage))).toEqual([
      true,
      false,
      true,
      true,
      false,
      false,
      true,
    ]);
    expect(isTutorLedStage(undefined)).toBe(false);
  });

  it('records the opening once and emits a single stage.opened', () => {
    const entered = reach(TEACH);
    expect(stageOpened(entered)).toBe(false);
    const first = markStageOpened(lab, entered);
    expect(first.events).toEqual([
      { type: 'stage.opened', milestoneId: 'greeting', stageIndex: 0 },
    ]);
    expect(opened(first.state)).toEqual([0]);
    expect(stageOpened(first.state)).toBe(true);
    expect(first.state.lastSequence).toBe(entered.lastSequence + 1);
    // The transition is a value: the state it started from is untouched.
    expect(opened(entered)).toEqual([]);

    const again = markStageOpened(lab, first.state);
    expect(again.events).toEqual([]);
    expect(again.state).toBe(first.state);
    expect(opened(again.state)).toEqual([0]);
  });

  it('keeps each step and each milestone separate', () => {
    const plan = markStageOpened(lab, reach(PLAN)).state;
    expect(opened(plan)).toEqual([TEACH, PLAN]);
    expect(opened(plan, 'normalize')).toEqual([]);
    const code = completeCurrentStage(lab, accept(lab, plan)).state;
    expect(code.position.stageIndex).toBe(CODE);
    // Having opened the plan step says nothing about the code step.
    expect(stageOpened(code)).toBe(false);
  });

  it('has nothing to open before a project starts or after it ends', () => {
    const unstarted = createPblSessionState(lab);
    expect(unstarted.status).toBe('created');
    expect(() => markStageOpened(lab, unstarted)).toThrow('there is no active stage to open');
    const finished = leave(lab, reach(RECAP, 1));
    expect(finished.status).toBe('completed');
    expect(() => markStageOpened(lab, finished)).toThrow('there is no active stage to open');
  });
});

describe('the exit of a tutor-led step', () => {
  it.each([
    ['teaching', TEACH],
    ['plan', PLAN],
    ['code', CODE],
    ['recap', RECAP],
  ])('offers next in %s only after the opening reached the learner', (_step, index) => {
    const entered = reach(index);
    const before = allowedStudentActions(lab, entered);
    expect(before).not.toContain('next');
    expect(before).toContain('chat');
    expect(() => assertStudentActionAllowed(lab, entered, 'next')).toThrow(
      'student action next is not allowed in the current stage',
    );

    const after = allowedStudentActions(lab, markStageOpened(lab, entered).state);
    expect(after).toContain('next');
    // Opening adds the exit and takes nothing away.
    expect(after.filter((action) => action !== 'next')).toEqual(before);
    expect(() =>
      assertStudentActionAllowed(lab, markStageOpened(lab, entered).state, 'next'),
    ).not.toThrow();
  });

  it('offers next after the opening even when the course did not list it', () => {
    const project = structuredClone(lab);
    for (const milestone of project.milestones)
      for (const stage of milestone.stages)
        if (stage.kind === 'mentor_say' || stage.kind === 'produce')
          stage.studentActions = stage.studentActions.filter((action) => action !== 'next');
    for (const index of [TEACH, PLAN, CODE, RECAP]) {
      const entered = reach(index, 0, project);
      expect(allowedStudentActions(project, entered)).not.toContain('next');
      const actions = allowedStudentActions(project, markStageOpened(project, entered).state);
      expect(actions.filter((action) => action === 'next')).toEqual(['next']);
    }
  });

  it.each([
    ['teaching', TEACH],
    ['plan', PLAN],
    ['code', CODE],
    ['recap', RECAP],
  ])('refuses to leave %s before it was opened, whatever else is recorded', (_step, index) => {
    let state = reach(index);
    const collected = state.collected.greeting!;
    // Everything the step could otherwise ask for is already on record.
    collected.teachingCompleted = collected.recapCompleted = true;
    if (index === PLAN || index === CODE) state = accept(lab, state);
    expect(() => completeCurrentStage(lab, state)).toThrow(
      'the tutor must open this step before it can be left',
    );
    if (index === TEACH || index === RECAP)
      expect(() => completeTutorStage(lab, state)).toThrow(
        'the tutor must open this step before it can be left',
      );
    expect(completeCurrentStage(lab, markStageOpened(lab, state).state).state.position).not.toEqual(
      state.position,
    );
  });

  it('still needs the host-recorded artifact and its review to leave plan or code', () => {
    for (const [index, writes, gate] of [
      [PLAN, 'plan', 'plan review must be completed before coding'],
      [CODE, 'code', 'code review must be completed before testing'],
    ] as const) {
      const open = markStageOpened(lab, reach(index)).state;
      // The button shows; using it is where the host checks and records the saved version.
      expect(allowedStudentActions(lab, open)).toContain('next');
      expect(() => completeCurrentStage(lab, open)).toThrow(
        `${writes} must be recorded before advancing`,
      );
      const recorded = recordArtifact(
        lab,
        open,
        writes === 'plan'
          ? { id: 'p', kind: 'plan', milestoneId: 'greeting', revision: 0, contentHash: 'h' }
          : { id: 'c', kind: 'code', milestoneId: 'greeting', revision: 0, value: 'files' },
      ).state;
      expect(() => completeCurrentStage(lab, recorded)).toThrow(gate);
      const left = completeCurrentStage(lab, completeArtifactReview(lab, recorded, writes).state);
      expect(left.state.position.stageIndex).toBe(index + 1);
    }
  });
});

describe('steps the learner leaves through their own controls', () => {
  it('offers next in decisions once every offered decision is submitted, opened or not', () => {
    const entered = reach(DECIDE);
    expect(stageOpened(entered)).toBe(false);
    expect(allowedStudentActions(lab, entered)).toEqual(['chat', 'decide']);
    expect(() => completeCurrentStage(lab, entered)).toThrow(
      'all milestone decisions must be submitted before advancing',
    );
    const decided = decide(lab, entered);
    expect(stageOpened(decided)).toBe(false);
    expect(allowedStudentActions(lab, decided)).toEqual(['chat', 'decide', 'next']);
    expect(completeCurrentStage(lab, decided).state.position.stageIndex).toBe(PLAN);
  });

  it('offers next at once in a decision step that offers no decisions', () => {
    const entered = reach(DECIDE, 1);
    expect(lab.milestones[1]!.decisions).toEqual([]);
    expect(allowedStudentActions(lab, entered)).toContain('next');
    expect(completeCurrentStage(lab, entered).state.position.stageIndex).toBe(PLAN);
  });

  it('offers next in tests only for a recorded pass, including after a repair', () => {
    const entered = reach(TESTS);
    expect(allowedStudentActions(lab, entered)).toEqual(['evaluate']);
    expect(() => completeCurrentStage(lab, entered)).toThrow('tests must pass before advancing');

    const failed = recordEvaluation(lab, entered, evaluation(entered, 'failed'), {
      remediationId: 'repair',
    }).state;
    const repairing = allowedStudentActions(lab, failed);
    expect(repairing).toEqual(expect.arrayContaining(['chat', 'edit', 'evaluate']));
    expect(repairing).not.toContain('next');
    expect(() => completeCurrentStage(lab, failed)).toThrow('tests must pass before advancing');

    for (const state of [entered, failed]) {
      const passed = recordEvaluation(lab, state, evaluation(state, 'passed'), {
        remediationId: 'repair',
      }).state;
      expect(allowedStudentActions(lab, passed)).toEqual(['evaluate', 'next']);
      expect(completeCurrentStage(lab, passed).state.position.stageIndex).toBe(QUIZ);
    }
  });

  it('offers next in the quiz only for a recorded pass', () => {
    const entered = reach(QUIZ);
    const attempt = { id: 'quiz', attempt: 1, score: 0, total: 1, wrong: [0] };
    expect(allowedStudentActions(lab, entered)).toEqual(['quiz']);
    const failed = recordQuiz(lab, entered, { ...attempt, passed: false }).state;
    expect(allowedStudentActions(lab, failed)).toEqual(['quiz']);
    expect(() => completeCurrentStage(lab, failed)).toThrow('quiz must pass before advancing');
    const passed = recordQuiz(lab, failed, { ...attempt, attempt: 2, passed: true }).state;
    expect(allowedStudentActions(lab, passed)).toEqual(['quiz', 'next']);
    expect(completeCurrentStage(lab, passed).state.position.stageIndex).toBe(RECAP);
  });
});

describe('leaving a teaching or recap step', () => {
  it('records the teaching as taken and enters the decisions in one transition', () => {
    const open = markStageOpened(lab, reach(TEACH)).state;
    expect(open.collected.greeting!.teachingCompleted).toBe(false);
    const left = completeTutorStage(lab, open);
    expect(left.events).toEqual([
      { type: 'teaching.completed', milestoneId: 'greeting' },
      { type: 'stage.completed', milestoneId: 'greeting', stageIndex: TEACH },
      { type: 'stage.entered', milestoneId: 'greeting', stageIndex: DECIDE, stageKind: 'dialogue' },
    ]);
    expect(left.state.collected.greeting!.teachingCompleted).toBe(true);
    expect(left.state.collected.greeting!.recapCompleted).toBeUndefined();
    expect(left.state.position).toMatchObject({ milestoneIndex: 0, stageIndex: DECIDE });
    expect(left.state.milestones[0]!.completedStageIndexes).toEqual([TEACH]);
    expect(left.state.lastSequence).toBe(open.lastSequence + left.events.length);
    // The step it left stays on record as opened.
    expect(opened(left.state)).toEqual([TEACH]);
  });

  it('records the recap as taken and enters the next milestone in one transition', () => {
    const open = markStageOpened(lab, reach(RECAP)).state;
    expect(open.collected.greeting!.recapCompleted).not.toBe(true);
    const left = completeTutorStage(lab, open);
    expect(left.events).toEqual([
      { type: 'recap.completed', milestoneId: 'greeting' },
      { type: 'stage.completed', milestoneId: 'greeting', stageIndex: RECAP },
      { type: 'milestone.completed', milestoneId: 'greeting', milestoneIndex: 0 },
      {
        type: 'milestone.entered',
        milestoneId: 'normalize',
        milestoneIndex: 1,
        title: lab.milestones[1]!.title,
      },
      { type: 'stage.entered', milestoneId: 'normalize', stageIndex: 0, stageKind: 'mentor_say' },
    ]);
    expect(left.state.collected.greeting!.recapCompleted).toBe(true);
    expect(left.state.milestones.map((progress) => progress.status)).toEqual([
      'completed',
      'active',
    ]);
    expect(left.state.position).toMatchObject({
      milestoneIndex: 1,
      milestoneId: 'normalize',
      stageIndex: TEACH,
    });
    expect(left.state.status).toBe('running');
    // The teaching flag of the milestone being left is not what a recap records.
    expect(left.state.collected.normalize!.recapCompleted).toBeUndefined();
    expect(left.state.collected.normalize!.teachingCompleted).toBe(false);
  });

  it('applies only to a teaching or recap step', () => {
    for (const index of [DECIDE, PLAN, CODE, TESTS, QUIZ])
      expect(() => completeTutorStage(lab, reach(index))).toThrow(
        'a teaching or recap step is not active',
      );
  });

  it('leaves the state it was given untouched when it refuses', () => {
    const entered = reach(TEACH);
    const before = structuredClone(entered);
    expect(() => completeTutorStage(lab, entered)).toThrow();
    expect(entered).toEqual(before);
  });
});

describe('entering a step', () => {
  it('asks the tutor to open a step again when progress returns to it', () => {
    // The plan step was opened, then a restore moved the learner back to the decisions.
    const plan = markStageOpened(lab, reach(PLAN)).state;
    const restored: PblSessionState = {
      ...plan,
      position: { ...plan.position, stageIndex: DECIDE },
      milestones: plan.milestones.map((progress, index) =>
        index === 0 ? { ...progress, stageIndex: DECIDE } : progress,
      ),
    };
    expect(opened(restored)).toEqual([TEACH, PLAN]);
    const entered = completeCurrentStage(lab, restored).state;
    expect(entered.position.stageIndex).toBe(PLAN);
    expect(opened(entered)).toEqual([TEACH]);
    expect(allowedStudentActions(lab, entered)).not.toContain('next');
    expect(markStageOpened(lab, entered).events).toHaveLength(1);
  });

  it('asks the tutor to open the first step of a milestone that is entered again', () => {
    const recap = markStageOpened(lab, reach(RECAP)).state;
    // The next milestone still carries an opening from before progress moved back.
    const stale: PblSessionState = {
      ...recap,
      collected: {
        ...recap.collected,
        normalize: { ...recap.collected.normalize!, openedStages: [TEACH, PLAN] },
      },
    };
    const entered = completeTutorStage(lab, stale).state;
    expect(entered.position).toMatchObject({ milestoneId: 'normalize', stageIndex: TEACH });
    // Only the step being entered is reset; later steps are reset when they are entered.
    expect(opened(entered)).toEqual([PLAN]);
    expect(stageOpened(entered)).toBe(false);
    expect(allowedStudentActions(lab, entered)).not.toContain('next');
    // The milestone that was left keeps its own record.
    expect(opened(entered, 'greeting')).toEqual([TEACH, PLAN, CODE, RECAP]);
  });

  it('enters every tutor-led step of a fresh project unopened', () => {
    let state = startOrchestration(lab).state;
    while (state.status !== 'completed') {
      if (isTutorLedStage(currentStage(lab, state))) {
        expect(stageOpened(state)).toBe(false);
        expect(allowedStudentActions(lab, state)).not.toContain('next');
      }
      state = leave(lab, state);
    }
    expect(opened(state, 'greeting')).toEqual([TEACH, PLAN, CODE, RECAP]);
    expect(opened(state, 'normalize')).toEqual([TEACH, PLAN, CODE, RECAP]);
  });
});

describe('the last recap', () => {
  it('completes the project instead of entering another step', () => {
    const open = markStageOpened(lab, reach(RECAP, 1)).state;
    expect(allowedStudentActions(lab, open)).toContain('next');
    const finished = completeTutorStage(lab, open);
    expect(finished.events).toEqual([
      { type: 'recap.completed', milestoneId: 'normalize' },
      { type: 'stage.completed', milestoneId: 'normalize', stageIndex: RECAP },
      { type: 'milestone.completed', milestoneId: 'normalize', milestoneIndex: 1 },
      { type: 'session.completed' },
    ]);
    expect(finished.state.status).toBe('completed');
    expect(finished.state.collected.normalize!.recapCompleted).toBe(true);
    expect(finished.state.milestones.map((progress) => progress.status)).toEqual([
      'completed',
      'completed',
    ]);
    // The position rests on the recap that ended the project.
    expect(finished.state.position).toEqual({
      milestoneIndex: 1,
      milestoneId: 'normalize',
      stageIndex: RECAP,
    });
    expect(allowedStudentActions(lab, finished.state)).toEqual([]);
  });

  it('does not complete the project from the recap of an earlier milestone', () => {
    const left = completeTutorStage(lab, markStageOpened(lab, reach(RECAP)).state);
    expect(left.state.status).not.toBe('completed');
    expect(left.events.map((event) => event.type)).not.toContain('session.completed');
  });

  it('completes a single-milestone project from its only recap', () => {
    const single = installedProject({ id: 'greeting-python', version: '1.0.0' }).definition;
    expect(single.milestones).toHaveLength(1);
    const open = markStageOpened(single, reach(RECAP, 0, single)).state;
    const finished = completeTutorStage(single, open);
    expect(finished.state.status).toBe('completed');
    expect(finished.events.at(-1)).toEqual({ type: 'session.completed' });
  });
});

describe('four-stage milestone journey', () => {
  const project = fourStageProject(lab);

  it('admits authored four-stage definitions and keeps historical indexes intact', () => {
    expect(projectSchema.parse(project).milestones.map((m) => m.stages.length)).toEqual([4, 4]);
    expect(fourStageProject(project)).toBe(project);
    expect(lab.milestones[0]?.stages).toHaveLength(7);
    expect(startOrchestration(lab).state.journey).toBeUndefined();
    expect(startOrchestration(project).state.journey).toBe('four-stage');
    const swapped = structuredClone(project);
    const stages = swapped.milestones[0]!.stages;
    [stages[2], stages[3]] = [stages[3]!, stages[2]!];
    expect(projectSchema.safeParse(swapped).success).toBe(false);
  });

  it('allows optional discussion, requires explicit decisions, and tests the saved implementation before recap', () => {
    let state = startOrchestration(project).state;
    expect(allowedStudentActions(project, state)).toEqual([]);
    expect(() => decide(project, state)).toThrow('start the learning step');
    state = markStageOpened(project, state).state;
    expect(allowedStudentActions(project, state)).toEqual(['chat', 'decide']);
    state = decide(project, state);
    expect(state.position.stageIndex).toBe(0);
    expect(allowedStudentActions(project, state)).toContain('next');
    state = completeCurrentStage(project, state).state;
    expect(state.position.stageIndex).toBe(1);
    expect(allowedStudentActions(project, state)).not.toContain('chat');
    expect(allowedStudentActions(project, state)).toContain('edit');
    state = accept(project, markStageOpened(project, state).state);
    state = completeCurrentStage(project, state).state;
    expect(allowedStudentActions(project, state)).not.toContain('evaluate');
    state = markStageOpened(project, state).state;
    expect(allowedStudentActions(project, state)).toContain('evaluate');
    state = accept(project, state);
    const test = (status: EvaluationResult['status'], fingerprint = 'files') => {
      const observation = evaluation(state, status);
      observation.revision.id = fingerprint;
      observation.codeArtifactId = state.collected.greeting!.code!.id;
      return recordEvaluation(project, state, observation, { remediationId: 'repair' }).state;
    };
    state = test('failed');
    expect(state.position.stageIndex).toBe(2);
    expect(allowedStudentActions(project, state)).toEqual(expect.arrayContaining(['chat', 'edit']));
    expect(allowedStudentActions(project, state)).not.toContain('evaluate');
    expect(allowedStudentActions(project, state)).not.toContain('next');
    state = test('error');
    expect(allowedStudentActions(project, state)).toContain('evaluate');
    state = test('passed', 'previous-files');
    expect(allowedStudentActions(project, state)).toContain('evaluate');
    expect(() => completeCurrentStage(project, state)).toThrow('current implementation');
    state = test('passed');
    expect(allowedStudentActions(project, state)).not.toContain('evaluate');
    expect(allowedStudentActions(project, state)).toContain('next');
    state = completeCurrentStage(project, state).state;
    expect(state.position.stageIndex).toBe(3);
    const quiz = { id: 'attempt', attempt: 1, passed: false, score: 0, total: 1, wrong: [0] };
    expect(allowedStudentActions(project, state)).not.toContain('quiz');
    expect(() => recordQuiz(project, state, quiz)).toThrow('not allowed');
    state = markStageOpened(project, state).state;
    expect(allowedStudentActions(project, state)).toEqual(['chat', 'quiz']);
    expect(() => completeTutorStage(project, state)).toThrow('quiz must pass');
    state = recordQuiz(project, state, {
      ...quiz,
      answers: project.milestones[0]!.quiz.map((q) => (q.answer + 1) % q.options.length),
    }).state;
    expect(() => completeTutorStage(project, state)).toThrow('quiz must pass');
    state = recordQuiz(project, state, {
      ...quiz,
      passed: true,
      attempt: 2,
      score: 1,
      wrong: [],
      answers: project.milestones[0]!.quiz.map((q) => q.answer),
    }).state;
    expect(allowedStudentActions(project, state)).toEqual(['chat', 'next']);
    state = completeTutorStage(project, state).state;
    expect(state.position).toMatchObject({ milestoneId: 'normalize', stageIndex: 0 });
    expect(allowedStudentActions(project, state, { decisionStageStarted: true })).not.toContain(
      'next',
    );
    state = markStageOpened(project, state).state;
    expect(allowedStudentActions(project, state)).toContain('next');
  });

  it('accepts decisions from the start and offers planning only once the opening has finished', () => {
    const state = startOrchestration(project).state;
    const access = { decisionStageStarted: true };
    expect(allowedStudentActions(project, state, access)).toEqual(['decide']);
    expect(() => completeCurrentStage(project, state)).toThrow('open this step');
    const id = project.milestones[0]!.decisions[0]!;
    const chosen = project.decisions.find((decision) => decision.id === id)!.options[0]!.id;
    const saved = submitDecision(project, state, { decisionId: id, chosen, recordId: 'd' }, access);
    expect(saved.state.position.stageIndex).toBe(0);
    expect(stageOpened(saved.state)).toBe(false);
    expect(allowedStudentActions(project, saved.state, access)).toEqual(['decide']);
    expect(() => completeCurrentStage(project, saved.state)).toThrow('open this step');
    const opened = markStageOpened(project, saved.state).state;
    expect(allowedStudentActions(project, opened)).toContain('next');
    expect(completeCurrentStage(project, opened).state.position.stageIndex).toBe(1);
  });
});
