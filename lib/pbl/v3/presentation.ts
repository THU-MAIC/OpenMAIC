import { normalizeCueUserOptions } from '@/lib/chat/cue-user-options';
import type { LearningView } from './types';
import { stageOpened } from './domain/orchestration/transition';
import type { MilestoneDefinition } from './domain/project/project-schema';

/** The workbench and tutor describe the same publicly authored milestone. */
export function milestoneOverview(milestone: MilestoneDefinition) {
  return {
    id: milestone.id,
    title: milestone.title,
    goal: milestone.goal ?? milestone.teaching?.targetOutcome,
    outcome: milestone.teaching?.targetOutcome ?? milestone.shareResult?.description,
    deliverables: milestone.deliverables,
  };
}

/** Hosted activity UI capabilities, shared with teaching guidance. */
export const learningWorkbenchFeatures = { executionConsole: false, applicationPreview: false };

/** Presentation-only navigation to the current task; never a decision submission. */
export const TASK_DRAWER_LINK = '#pbl-task';

export function hasTaskDrawer(view: Pick<LearningView, 'state' | 'stage'>): boolean {
  // The final four-stage quiz remains available to review after submission.
  return (
    view.state.status !== 'completed' ||
    (view.state.journey === 'four-stage' &&
      view.stage.kind === 'mentor_say' &&
      stageOpened(view.state))
  );
}

/** A project peek creates a study, but does not consent to its first teaching turn. */
export function needsInitialStart(view: LearningView): boolean {
  return (
    view.needsOpening === true &&
    view.state.position.milestoneIndex === 0 &&
    view.state.position.stageIndex === 0 &&
    view.state.status !== 'completed' &&
    !view.roleRun &&
    !view.messages.length &&
    !view.conversation?.length &&
    !view.conversationHistory?.length &&
    !view.recovery?.progressReset &&
    !view.archiveDiscard
  );
}

/** Only a completed reply in the current stage may offer optional learner chat. */
export function conversationSuggestions(
  view: LearningView,
  guidedStartLabel: string,
): { turnId: string; labels: string[] } | null {
  const turn = view.suggestionTurn;
  if (
    !turn ||
    view.busy ||
    !!view.evaluation ||
    view.roleRun?.status !== 'succeeded' ||
    !view.actions.includes('chat') ||
    view.state.status === 'completed'
  )
    return null;
  const reply = view.conversation?.findLast((entry) => entry.currentStage && !entry.boundary);
  if (
    !reply ||
    reply.speaker === 'user' ||
    reply.status !== 'succeeded' ||
    reply.inputId !== turn.inputId
  )
    return null;
  if (turn.kind === 'guided-start') return { turnId: reply.id, labels: [guidedStartLabel] };
  // A failed sibling tool or a tool-only reply can make the runner continue. Only
  // the options following its final words still belong to the question the learner sees.
  const lastSpeech = reply.parts.findLastIndex((part) => part.kind !== 'tool');
  const cue = reply.parts
    .slice(lastSpeech + 1)
    .findLast(
      (part) => part.kind === 'tool' && part.name === 'cue_user' && part.status === 'succeeded',
    );
  const options =
    cue?.kind === 'tool' ? (cue.args as { options?: unknown } | undefined)?.options : undefined;
  const labels = Array.isArray(options) ? normalizeCueUserOptions(options) : undefined;
  return labels ? { turnId: reply.id, labels } : null;
}

/** Labels follow authoritative progress; they never authorize a transition. */
export function learningStep(view: Pick<LearningView, 'state' | 'stage'>): string {
  return stageStep(view.stage, view.state.journey === 'four-stage');
}

export function stageStep(stage: LearningView['stage'], fourStage = false): string {
  if (fourStage) {
    if (stage.kind === 'dialogue') return 'learnAndDecide';
    if (stage.kind === 'produce')
      return stage.writes === 'plan' ? 'planImplementation' : 'implementAndTest';
    if (stage.kind === 'mentor_say' && stage.agent === 'mentor') return 'recapAndQuiz';
  }
  if (stage.kind === 'produce') return stage.writes;
  if (stage.kind === 'check') return stage.checker;
  if (stage.kind === 'mentor_say') return stage.agent === 'discussion' ? 'teaching' : 'recap';
  return stage.kind;
}

/** The next step within the current milestone. */
export function nextLearningStep(view: Pick<LearningView, 'state' | 'milestones'>) {
  return view.milestones?.[view.state.position.milestoneIndex]?.stages[
    view.state.position.stageIndex + 1
  ];
}

/** A milestone handoff requires a real current step and a following milestone. */
export function continuesToNextMilestone(
  {
    milestoneIndex,
    stageIndex,
  }: Pick<LearningView['state']['position'], 'milestoneIndex' | 'stageIndex'>,
  milestones: readonly { stages: readonly unknown[] }[] | undefined,
): boolean {
  const current = milestones?.[milestoneIndex];
  return (
    stageIndex >= 0 &&
    stageIndex === (current?.stages.length ?? 0) - 1 &&
    !!milestones?.[milestoneIndex + 1]
  );
}

/** The current step is the project's last one: leaving it completes the project. */
export function endsProject(view: Pick<LearningView, 'state' | 'milestones'>): boolean {
  const { milestoneIndex, stageIndex } = view.state.position;
  return (
    !!view.milestones?.length &&
    milestoneIndex === view.milestones.length - 1 &&
    stageIndex === view.milestones[milestoneIndex]!.stages.length - 1
  );
}

export function fourStageAdvanceKey(step: string | undefined) {
  if (step === 'planImplementation') return 'plan';
  if (step === 'plan' || step === 'implementAndTest' || step === 'recapAndQuiz') return step;
  return undefined;
}

export function continueActionLabel(
  view: Pick<LearningView, 'state' | 'milestones'>,
  t: (key: string, options?: Record<string, unknown>) => string,
) {
  const step = nextLearningStep(view);
  const advance = view.state.journey === 'four-stage' && fourStageAdvanceKey(step);
  if (advance) return t(`pblV3.journey.advance.${advance}`);
  if (step) return t('pblV3.journey.enterStep', { step: t(`pblV3.journey.steps.${step}`) });
  if (continuesToNextMilestone(view.state.position, view.milestones))
    return t('pblV3.journey.enterMilestone');
  // The last step of the last milestone ends the project rather than opening another step.
  return t(endsProject(view) ? 'pblV3.journey.finishProject' : 'pblV3.next');
}

/** A named step can be acknowledged briefly; generic milestone/Continue labels still need the instruction. */
export function stageCompletionCopy(
  view: Pick<LearningView, 'state' | 'milestones' | 'explainBoard' | 'actions'>,
  t: (key: string, options?: Record<string, unknown>) => string,
  actionsDisabled: boolean,
) {
  const label = continueActionLabel(view, t);
  const confirmation = t('pblV3.journey.completionHandoff');
  return {
    confirmation,
    instruction:
      !actionsDisabled && view.actions.includes('next')
        ? t('pblV3.journey.ready', { action: label })
        : undefined,
    afterMention: view.explainBoard && nextLearningStep(view) ? { label, confirmation } : undefined,
  };
}

/** Introduction is part of the first installed teaching step. */
export function learningProgress(view: Pick<LearningView, 'state' | 'stage' | 'milestones'>) {
  const milestone = view.milestones?.[view.state.position.milestoneIndex];
  const stages = milestone?.stages ?? [];
  const total = stages.length;
  const current = Math.min(total, Math.max(1, view.state.position.stageIndex + 1));
  const completed = view.state.milestones[view.state.position.milestoneIndex];
  return {
    current,
    total,
    steps: stages.map((stage, index) => ({
      label: stage,
      complete:
        completed?.status === 'completed' || !!completed?.completedStageIndexes?.includes(index),
      active: index === view.state.position.stageIndex && completed?.status !== 'completed',
    })),
  };
}
