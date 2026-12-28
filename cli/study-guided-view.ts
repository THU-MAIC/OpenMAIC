/** Display the learner's project document. Only the Runtime chooses available actions. */
import type { PblStudy } from '../runtime/contract/generated/sdk';

import { plain, prose } from './output';

type View = PblStudy['view'];
type Fields = Record<string, unknown>;
const fields = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Fields;
const rows = (value: unknown) => (Array.isArray(value) ? value : []).map(fields);
const lines = (value: unknown) =>
  typeof value === 'string' ? prose(value).trim().replaceAll('\n', '\n  ') : '';

function reviewText(review: Fields) {
  const milestone = review.kind === 'milestone';
  const title =
    review.kind === 'final' ? 'Final report' : milestone ? 'Milestone review' : 'Task review';
  const bullets = (label: string, items: unknown) =>
    Array.isArray(items) ? items.map((item) => `  ${label}: ${plain(item)}`) : [];
  return [
    [
      title,
      typeof review.score === 'number' && `${review.score}/100`,
      typeof review.stars === 'number' && `${review.stars}/5 stars`,
    ]
      .filter(Boolean)
      .join(' · '),
    lines(review.feedback),
    ...bullets(milestone ? 'Learned' : 'Strength', review.strengths),
    ...bullets(milestone ? 'Performance' : 'Improve', review.improvements),
    ...bullets('Built', review.whatYouBuilt),
    ...bullets('Learned', review.whatYouLearned),
    ...rows(review.actGoals).flatMap((act) => [
      plain(act.actTitle),
      ...rows(act.goals).map((g) =>
        `  ${plain(g.status)}: ${plain(g.goal)} ${plain(g.note)}`.trimEnd(),
      ),
    ]),
    review.whatsNext && `Next: ${lines(review.whatsNext)}`,
  ];
}

function controls({ actions, id, revision, guided, busy }: View) {
  if (busy)
    return [
      `Waiting for ${plain(guided?.phase) || 'a reply'}. Follow: openmaic studies follow ${plain(id)}`,
    ];
  const task = guided?.currentTaskId;
  // Task IDs come from the course. Never interpolate arbitrary text as a shell word.
  const arg = task && /^[\w.:][\w.:-]*$/.test(task) ? task : '<task>';
  const command = (name: string, args = '') =>
    `openmaic studies ${name} ${plain(id)}${args} --revision ${revision}`;
  return [
    actions.includes('launch') && guided?.project.uiPhase !== 'workspace' && command('launch'),
    actions.includes('resume') && `Resume the interrupted step: ${command('resume-step')}`,
    actions.includes('message') && task && command('message', ` ${arg} "..."`),
    actions.includes('submit') && task && command('submit', ` ${arg} "..."`),
    actions.includes('submit') && 'To attach an image or PDF, add --material <id> to submit.',
    actions.includes('complete_pending_task') && `Mark this task done: ${command('confirm-task')}`,
    actions.includes('continue_handover') && command('continue-milestone'),
    actions.includes('enter_scenario') && command('enter-scenario'),
    actions.includes('complete_act') && command('finish-act'),
    actions.includes('reset') && 'To discard progress, see "studies restart" in openmaic --help.',
  ];
}

function milestoneReview(reviews: Fields[], milestoneId: unknown) {
  if (!milestoneId) return;
  return reviews.findLast((r) => r.kind === 'milestone' && r.milestoneId === milestoneId);
}

function currentReview({
  project,
  currentTaskId,
  phase,
  failureCode,
}: NonNullable<View['guided']>) {
  const reviews = rows(project.evaluations);
  if (!currentTaskId) {
    const handover = fields(project.pendingHandover);
    if (handover.completedMilestoneId && !handover.consumed)
      return milestoneReview(reviews, handover.completedMilestoneId);
    return reviews.findLast((r) => r.kind === 'final');
  }

  // A resubmission must never show the previous attempt's score as its own.
  if (phase === 'eval-task' || failureCode === 'IMAGE_NEEDS_CAPTION') return;
  const attempt = rows(project.submissions).findLast((s) => s.microtaskId === currentTaskId);
  const reviewId = fields(attempt?.review).evaluationId;
  if (reviewId) return reviews.find((r) => r.id === reviewId && r.kind === 'task');
  // Older classrooms persisted timestamps without an explicit link to the review.
  return reviews.findLast(
    (r) =>
      r.kind === 'task' &&
      r.microtaskId === currentTaskId &&
      plain(r.createdAt) >= plain(attempt?.createdAt),
  );
}

export function guidedStudyText(view: View): string {
  const { guided, state } = view;
  if (!guided) return '';
  const { project, currentTaskId, failureCode } = guided;
  const heading = [
    `${plain(view.title)} (${plain(view.id)})   revision ${view.revision}`,
    `${plain(view.stage.kind)} · ${plain(state.status)}`,
    lines(project.description),
  ];
  if (project.uiPhase === 'hero') return [...heading, ...controls(view)].filter(Boolean).join('\n');
  const scenario = fields(project.scenario);
  const characters = rows(scenario.characters);
  const milestones = rows(project.milestones);
  const milestone = milestones.find((m) => m.id === state.position.milestoneId);
  const tasks = rows(milestone?.microtasks);
  const task = tasks.find((t) => t.id === currentTaskId);
  // A role-play act has a single learner-facing brief across all its beats.
  const act = milestone?.scenarioStage === 'roleplay';
  const instructions = act ? tasks : task ? [task] : [];
  const messages = rows(project.threads)
    .flatMap((t) => rows(t.messages))
    .sort((a, b) => plain(a.ts).localeCompare(plain(b.ts)));
  const handover = fields(project.pendingHandover);
  const review = currentReview(guided);
  // Completion precedes grading. The latest review may still belong to an earlier milestone.
  const lastMilestone =
    state.status === 'completed' &&
    milestoneReview(
      rows(project.evaluations),
      milestones.sort((a, b) => Number(a.order) - Number(b.order)).at(-1)?.id,
    );

  return [
    ...heading,
    lines(scenario.setting),
    scenario.learnerRole && `Your role: ${plain(scenario.learnerRole)}`,
    lines(scenario.goal),
    lines(scenario.rules),
    milestone && `Milestone: ${plain(milestone.title)}`,
    currentTaskId &&
      `Task: ${plain(currentTaskId)}${!act && task ? ' · ' + plain(task.title) : ''}`,
    ...instructions.flatMap((t) => [
      lines(t.learnerBrief || t.description),
      ...(Array.isArray(t.hints) ? t.hints.map((hint) => `  Hint: ${plain(hint)}`) : []),
    ]),
    ...messages.map((m) => {
      const speaker = m.characterId && characters.find((c) => c.id === m.characterId)?.name;
      const body = lines(m.content).replace(/^\[(TASK|MILESTONE)_DIVIDER\]/, '');
      return body && `${plain(speaker || m.roleType)}: ${body}`;
    }),
    ...(lastMilestone && review?.kind !== 'milestone' ? reviewText(lastMilestone) : []),
    ...(review ? reviewText(review) : []),
    view.actions.includes('continue_handover') &&
      `Next milestone: ${plain(handover.nextMilestoneTitle)}`,
    failureCode === 'IMAGE_NEEDS_CAPTION'
      ? 'Resubmit the image with a caption.'
      : failureCode && `Could not finish this step: ${plain(failureCode)}`,
    ...controls(view),
  ]
    .filter(Boolean)
    .join('\n');
}
