import { expect, it } from 'vitest';

import { guidedStudyText } from '@/cli/study-guided-view';
import type { PblStudy } from '@/runtime/contract/generated/sdk';

const view: PblStudy['view'] = {
  id: 'study',
  revision: 7,
  title: 'The greenhouse',
  actions: ['launch', 'reset', 'message', 'submit'],
  busy: false,
  reportAvailable: false,
  state: { status: 'active', position: { milestoneIndex: 0, stageIndex: 0, milestoneId: 'plan' } },
  stage: { kind: 'guidedProject' },
  role: 'instructor',
  messages: [],
  decisions: [],
  questions: [],
};

const guided = { currentTaskId: 'plot', retryable: false, project: { uiPhase: 'workspace' } };
const task = {
  id: 'plot',
  title: 'Draw a map',
  learnerBrief: 'Label the beds.',
  hints: ['Measure first.'],
};
const other = { id: 'cost', title: 'Budget', description: 'Estimate the cost.' };
const milestone = { id: 'plan', title: 'Plan', microtasks: [task, other] };
const project = {
  ...guided.project,
  milestones: [milestone],
  evaluations: [
    {
      kind: 'task',
      id: 'one',
      microtaskId: 'plot',
      createdAt: '2026-01-14',
      score: 80,
      feedback: 'Good map.',
    },
  ],
};

it('shows only the launch command on the cover, even if the first task is known', () => {
  const text = guidedStudyText({
    ...view,
    actions: ['launch'],
    guided: { ...guided, project: { ...project, uiPhase: 'hero' } },
  });
  expect(text).toContain('openmaic studies launch study --revision 7');
  expect(text).not.toContain('Label the beds.');
});

it('shows the current assignment and the review of the accepted attempt with explicit confirmation', () => {
  const text = guidedStudyText({
    ...view,
    actions: [...view.actions, 'complete_pending_task'],
    guided: {
      ...guided,
      project: {
        ...project,
        submissions: [{ microtaskId: 'plot', review: { evaluationId: 'one' } }],
      },
    },
  });
  expect(text).toContain('Draw a map');
  expect(text).toContain('Label the beds.');
  expect(text).toContain('Measure first.');
  expect(text).not.toContain('Estimate the cost.');
  expect(text).toContain('80/100');
  expect(text).toContain('Good map.');
  expect(text).toContain('studies submit study plot "..." --revision 7');
  expect(text).toContain('--material <id>');
  expect(text).toContain('studies confirm-task study --revision 7');
  expect(text).not.toContain('studies launch');
});

it('keeps an earlier score off a new submission and distinguishes resubmission from a retry', () => {
  const newer = { ...project, submissions: [{ microtaskId: 'plot', createdAt: '2026-01-15' }] };
  const restored = guidedStudyText({ ...view, guided: { ...guided, project: newer } });
  expect(restored).not.toContain('80/100');
  const pending = { ...guided, project, phase: 'eval-task' };
  const waiting = guidedStudyText({ ...view, actions: [], busy: true, guided: pending });
  expect(waiting).toContain('studies follow study');
  expect(waiting).not.toContain('80/100');
  const error = guidedStudyText({
    ...view,
    actions: ['resume', 'reset'],
    guided: { ...pending, retryable: true, failureCode: 'MODEL_ERROR' },
  });
  expect(error).toContain('MODEL_ERROR');
  expect(error).toContain('studies resume-step study --revision 7');
  expect(error).not.toContain('studies submit');
  const caption = guidedStudyText({
    ...view,
    guided: { ...guided, project, failureCode: 'IMAGE_NEEDS_CAPTION' },
  });
  expect(caption).toContain('caption');
  expect(caption).not.toContain('80/100');
  expect(caption).not.toContain('resume-step');
});

it('shows the milestone and next destination while no task is active', () => {
  const text = guidedStudyText({
    ...view,
    actions: ['continue_handover'],
    guided: {
      retryable: false,
      project: {
        pendingHandover: { completedMilestoneId: 'plan', nextMilestoneTitle: 'Plant' },
        evaluations: [
          { kind: 'milestone', milestoneId: 'plan', stars: 4, feedback: 'Ready to plant.' },
        ],
      },
    },
  });
  expect(text).toContain('Ready to plant.');
  expect(text).toContain('Next milestone: Plant');
  expect(text).toContain('studies continue-milestone study --revision 7');
});

it('combines the act briefs and names the speaker without exposing the character script', () => {
  const text = guidedStudyText({
    ...view,
    stage: { kind: 'rolePlay' },
    actions: ['message', 'complete_act'],
    guided: {
      ...guided,
      project: {
        milestones: [{ ...milestone, scenarioStage: 'roleplay' }],
        scenario: { characters: [{ id: 'sam', name: 'Sam', persona: 'private' }] },
        threads: [
          {
            messages: [
              { roleType: 'user', content: 'How big?' },
              { roleType: 'simulator', characterId: 'sam', content: 'Small.\nUse a ruler.' },
            ],
          },
        ],
      },
    },
  });
  expect(text).toContain('Label the beds.');
  expect(text).toContain('Estimate the cost.');
  expect(text).not.toContain('private');
  expect(text).toContain('user: How big?\nSam: Small.\n  Use a ruler.');
  expect(text).toContain('studies message study plot "..." --revision 7');
  expect(text).toContain('studies finish-act study --revision 7');
});

it('only shows feedback for the final milestone once its own review arrives', () => {
  const milestones = [
    { id: 'prepare', order: 0, status: 'completed' },
    { id: 'plant', order: 2, status: 'completed' },
    { id: 'plan', order: 1, status: 'completed' },
  ];
  const first = { kind: 'milestone', milestoneId: 'plan', stars: 3, feedback: 'Good plan.' };
  const last = {
    kind: 'milestone',
    milestoneId: 'plant',
    stars: 4,
    feedback: 'Keep the soil moist.',
  };
  const final = { kind: 'final', stars: 4.5, feedback: 'The garden is ready.' };
  for (const { phase, retryable, evaluations } of [
    { phase: 'eval-milestone', retryable: false, evaluations: [first] },
    { phase: 'eval-milestone', retryable: true, evaluations: [first] },
    { phase: 'eval-final', retryable: false, evaluations: [first, last] },
    { phase: 'eval-final', retryable: true, evaluations: [first, last] },
    { phase: undefined, retryable: false, evaluations: [first, last, final] },
  ]) {
    const text = guidedStudyText({
      ...view,
      state: { status: 'completed', position: { ...view.state.position, milestoneId: null } },
      busy: !!phase && !retryable,
      actions: retryable ? ['resume', 'reset'] : phase ? [] : ['launch', 'reset'],
      guided: { phase, retryable, project: { milestones, evaluations } },
    });
    expect(text).not.toContain('Good plan.');
    expect(text.match(/Milestone review/g) ?? []).toHaveLength(evaluations.includes(last) ? 1 : 0);
    expect(text.includes('Keep the soil moist.')).toBe(evaluations.includes(last));
    expect(text.includes('The garden is ready.')).toBe(phase === undefined);
    expect(text.includes('studies resume-step')).toBe(retryable);
  }
});

it('reads the final feedback and act goals without a programming report', () => {
  const text = guidedStudyText({
    ...view,
    state: { ...view.state, status: 'completed' },
    actions: ['reset'],
    guided: {
      retryable: false,
      project: {
        evaluations: [
          {
            kind: 'final',
            stars: 4.5,
            feedback: 'A sound plan.',
            whatYouLearned: ['Planning'],
            actGoals: [
              { actTitle: 'Plan', goals: [{ status: 'achieved', goal: 'Agree on the cost' }] },
            ],
          },
        ],
      },
    },
  });
  expect(text).toContain('Final report · 4.5/5 stars');
  expect(text).toContain('A sound plan.');
  expect(text).toContain('Learned: Planning');
  expect(text).toContain('achieved: Agree on the cost');
  expect(text).not.toContain('studies report');
});

it('never interpolates course-authored shell expressions into suggested commands', () => {
  const text = guidedStudyText({
    ...view,
    title: 'Label\u001b[31m\nActions: reset',
    guided: { ...guided, currentTaskId: '$(bad)' },
  });
  expect(text).not.toContain('\u001b');
  expect(text).not.toContain('\nActions:');
  expect(text).not.toContain('studies message study $(bad)');
});
