import {
  isFourStageMilestone,
  type CourseReleaseDescriptor,
  type MilestoneDefinition,
  type ProjectDefinition,
  type StageDefinition,
  type StudentAction,
} from '../project/project-schema';
import { recordDecision, isDecisionResponseValid } from './decisions';
import type { EngineTransition, OrchestrationEvent } from './events';
import { createRemediationHint } from './remediation';
import { createPblSessionState, currentMilestone, currentStage } from './state';
import type {
  ArtifactRecord,
  CollectedMilestoneState,
  CourseLifecycleStatus,
  EvaluationResult,
  PblSessionState,
  QuizAttempt,
} from './types';

export class InvalidEngineTransitionError extends Error {
  constructor(
    message: string,
    readonly code = 'INVALID_ENGINE_TRANSITION',
  ) {
    super(message);
    this.name = 'InvalidEngineTransitionError';
  }
}

function updateMilestone(
  state: PblSessionState,
  milestoneIndex: number,
  update: (
    milestone: PblSessionState['milestones'][number],
  ) => PblSessionState['milestones'][number],
): PblSessionState {
  return {
    ...state,
    milestones: state.milestones.map((milestone, index) =>
      index === milestoneIndex ? update(milestone) : milestone,
    ),
  };
}

function appendSequence(
  state: PblSessionState,
  events: readonly OrchestrationEvent[],
): PblSessionState {
  return { ...state, lastSequence: state.lastSequence + events.length };
}

export function startOrchestration(
  project: ProjectDefinition,
  createdState?: PblSessionState,
): EngineTransition {
  const initial = createdState ?? createPblSessionState(project);
  if (initial.status !== 'created') {
    throw new InvalidEngineTransitionError('only a created Session can start orchestration');
  }
  const milestone = project.milestones[0];
  if (!milestone)
    return {
      state: {
        ...initial,
        status: 'completed',
      },
      events: [{ type: 'session.completed' }],
    };
  const stage = milestone.stages[0];
  const events: OrchestrationEvent[] = [
    { type: 'session.started', projectId: project.id },
    {
      type: 'milestone.entered',
      milestoneId: milestone.id,
      milestoneIndex: 0,
      title: milestone.title,
    },
    ...(stage
      ? [
          {
            type: 'stage.entered',
            milestoneId: milestone.id,
            stageIndex: 0,
            stageKind: stage.kind,
          } as const,
        ]
      : []),
  ];
  let state: PblSessionState = {
    ...initial,
    status:
      stage?.kind === 'dialogue' || stage?.kind === 'produce' ? 'waiting_for_student' : 'running',
    position: { milestoneIndex: 0, milestoneId: milestone.id, stageIndex: stage ? 0 : -1 },
  };
  state = updateMilestone(state, 0, (progress) => ({
    ...progress,
    status: 'active',
    stageIndex: stage ? 0 : -1,
  }));
  return { state: appendSequence(state, events), events };
}

export function recordCourseLifecycle(
  project: ProjectDefinition,
  state: PblSessionState,
  input: {
    courseId: string;
    releaseId: string;
    status: CourseLifecycleStatus;
    occurredAt: string;
    errorCode?: string;
  },
): EngineTransition {
  const stage = currentStage(project, state);
  const current = state.courses?.[input.courseId];
  if (stage?.kind !== 'course' || stage.courseId !== input.courseId || !current) {
    throw new InvalidEngineTransitionError(
      `course ${input.courseId} is not active`,
      'COURSE_NOT_ACTIVE',
    );
  }
  if (current.release.releaseId !== input.releaseId) {
    throw new InvalidEngineTransitionError(
      `course ${input.courseId} release does not match the Session release`,
      'COURSE_RELEASE_MISMATCH',
    );
  }
  if (!courseLifecycleTransitionAllowed(current.status, input.status)) {
    throw new InvalidEngineTransitionError(
      `course lifecycle cannot move from ${current.status} to ${input.status}`,
      'COURSE_LIFECYCLE_CONFLICT',
    );
  }
  if (input.status === 'error' && !input.errorCode) {
    throw new InvalidEngineTransitionError(
      'course error lifecycle requires an error code',
      'COURSE_ERROR_CODE_REQUIRED',
    );
  }
  const event: OrchestrationEvent = {
    type: 'course.lifecycle.recorded',
    courseId: input.courseId,
    release: {
      releaseId: current.release.releaseId,
      version: current.release.version,
      formatVersion: current.release.formatVersion,
    },
    status: input.status,
    occurredAt: input.occurredAt,
    ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
  };
  const { errorCode: _previousError, ...currentWithoutError } = current;
  const next = {
    ...currentWithoutError,
    status: input.status,
    updatedAt: input.occurredAt,
    ...(input.status === 'ready' ? { readyAt: input.occurredAt } : {}),
    ...(input.status === 'completed' ? { completedAt: input.occurredAt } : {}),
    ...(input.status === 'error' ? { errorCode: input.errorCode! } : {}),
  };
  return {
    state: appendSequence(
      { ...state, courses: { ...(state.courses ?? {}), [input.courseId]: next } },
      [event],
    ),
    events: [event],
  };
}

/**
 * Moves only the active embedded course onto the centrally selected immutable
 * release. Project workspaces and every milestone's collected state are carried
 * through byte-for-byte; the course-local progress is intentionally restarted
 * because scene identities belong to the archive version being replaced.
 */
export function updateActiveCourseRelease(
  project: ProjectDefinition,
  state: PblSessionState,
  release: CourseReleaseDescriptor,
  occurredAt: string,
): EngineTransition {
  const stage = currentStage(project, state);
  const current = state.courses?.[release.courseId];
  if (stage?.kind !== 'course' || stage.courseId !== release.courseId || !current) {
    throw new InvalidEngineTransitionError(
      `course ${release.courseId} is not active`,
      'COURSE_NOT_ACTIVE',
    );
  }
  if (current.release.releaseId === release.releaseId) {
    const unchanged =
      current.release.courseId === release.courseId &&
      current.release.version === release.version &&
      current.release.objectKey === release.objectKey &&
      current.release.sha256 === release.sha256 &&
      current.release.sizeBytes === release.sizeBytes &&
      current.release.formatVersion === release.formatVersion;
    if (!unchanged) {
      throw new InvalidEngineTransitionError(
        `course ${release.courseId} release ${release.releaseId} was redefined`,
        'COURSE_RELEASE_IMMUTABLE_MISMATCH',
      );
    }
    return { state, events: [] };
  }
  const next = {
    courseId: current.courseId,
    milestoneId: current.milestoneId,
    stageIndex: current.stageIndex,
    release,
    status: 'preparing' as const,
    updatedAt: occurredAt,
  };
  const event: OrchestrationEvent = {
    type: 'course.lifecycle.recorded',
    courseId: release.courseId,
    release: {
      releaseId: release.releaseId,
      version: release.version,
      formatVersion: release.formatVersion,
    },
    status: 'preparing',
    occurredAt,
  };
  return {
    state: appendSequence(
      { ...state, courses: { ...(state.courses ?? {}), [release.courseId]: next } },
      [event],
    ),
    events: [event],
  };
}

export function activateAgent(
  state: PblSessionState,
  role: NonNullable<PblSessionState['position']['activeAgent']>,
  agentId: string,
): EngineTransition {
  const event: OrchestrationEvent = { type: 'agent.activated', role, agentId };
  return {
    state: appendSequence(
      { ...state, position: { ...state.position, activeAgent: role, activeAgentId: agentId } },
      [event],
    ),
    events: [event],
  };
}

/** A tutor-led step: the model teaches or produces, and the learner decides when to leave. */
export function isTutorLedStage(
  stage: StageDefinition | undefined,
  milestone?: MilestoneDefinition,
): boolean {
  return (
    stage?.kind === 'mentor_say' ||
    stage?.kind === 'produce' ||
    (stage?.kind === 'dialogue' && isFourStageMilestone(milestone))
  );
}

export function stageOpened(state: PblSessionState): boolean {
  return !!state.collected[state.position.milestoneId ?? '']?.openedStages?.includes(
    state.position.stageIndex,
  );
}

/** The current discussion session was bound by the host when the learner started this step. */
interface DecisionStageAccess {
  decisionStageStarted?: boolean;
  applicationEvidenceCase?: string;
}

/** Records delivery of the entry reply independently from the learner's decision. */
export function markStageOpened(
  project: ProjectDefinition,
  state: PblSessionState,
): EngineTransition {
  const milestone = currentMilestone(project, state);
  const collected = milestone === undefined ? undefined : state.collected[milestone.id];
  if (!milestone || !collected || !currentStage(project, state) || state.status === 'completed')
    throw new InvalidEngineTransitionError('there is no active stage to open');
  if (stageOpened(state)) return { state, events: [] };
  const event: OrchestrationEvent = {
    type: 'stage.opened',
    milestoneId: milestone.id,
    stageIndex: state.position.stageIndex,
  };
  return {
    state: appendSequence(
      {
        ...state,
        collected: {
          ...state.collected,
          [milestone.id]: {
            ...collected,
            openedStages: [...(collected.openedStages ?? []), state.position.stageIndex],
          },
        },
      },
      [event],
    ),
    events: [event],
  };
}

/** A step entered again, after a restore moved progress back, is opened again by its tutor. */
function enterUnopened(state: PblSessionState, milestoneId: string, stageIndex: number) {
  const collected = state.collected[milestoneId];
  if (!collected?.openedStages?.includes(stageIndex)) return state;
  return {
    ...state,
    collected: {
      ...state.collected,
      [milestoneId]: {
        ...collected,
        openedStages: collected.openedStages.filter((index) => index !== stageIndex),
      },
    },
  };
}

/**
 * The learner leaves a teaching or recap step. The host records that the step was taken and
 * moves on in one transition; whether the learner understood is not a gate.
 */
export function completeTutorStage(
  project: ProjectDefinition,
  state: PblSessionState,
): EngineTransition {
  const stage = currentStage(project, state);
  if (stage?.kind !== 'mentor_say')
    throw new InvalidEngineTransitionError('a teaching or recap step is not active');
  const recorded =
    stage.agent === 'discussion'
      ? completeTeaching(project, state)
      : stage.skill
        ? completeRecap(project, state)
        : { state, events: [] };
  const completed = completeCurrentStage(project, recorded.state);
  return { state: completed.state, events: [...recorded.events, ...completed.events] };
}

export function completeTeaching(
  project: ProjectDefinition,
  state: PblSessionState,
): EngineTransition {
  const milestone = currentMilestone(project, state);
  const stage = currentStage(project, state);
  const collected = milestone === undefined ? undefined : state.collected[milestone.id];
  if (!milestone || stage?.kind !== 'mentor_say' || stage.agent !== 'discussion' || !collected) {
    throw new InvalidEngineTransitionError('discussion teaching is not active');
  }
  if (collected.teachingCompleted) return { state, events: [] };
  const event: OrchestrationEvent = { type: 'teaching.completed', milestoneId: milestone.id };
  return {
    state: appendSequence(
      {
        ...state,
        collected: {
          ...state.collected,
          [milestone.id]: { ...collected, teachingCompleted: true },
        },
      },
      [event],
    ),
    events: [event],
  };
}

/** A guided recap has its own approval; Discussion completion cannot approve it. */
export function completeRecap(
  project: ProjectDefinition,
  state: PblSessionState,
): EngineTransition {
  const milestone = currentMilestone(project, state);
  const stage = currentStage(project, state);
  const collected = milestone === undefined ? undefined : state.collected[milestone.id];
  if (
    !milestone ||
    stage?.kind !== 'mentor_say' ||
    stage.agent !== 'mentor' ||
    !stage.skill ||
    !collected
  ) {
    throw new InvalidEngineTransitionError('guided mentor recap is not active');
  }
  if (collected.recapCompleted) return { state, events: [] };
  const event: OrchestrationEvent = { type: 'recap.completed', milestoneId: milestone.id };
  return {
    state: appendSequence(
      {
        ...state,
        collected: { ...state.collected, [milestone.id]: { ...collected, recapCompleted: true } },
      },
      [event],
    ),
    events: [event],
  };
}

export function completeArtifactReview(
  project: ProjectDefinition,
  state: PblSessionState,
  artifactKind: 'plan' | 'code',
): EngineTransition {
  const milestone = currentMilestone(project, state);
  const stage = currentStage(project, state);
  const collected = milestone === undefined ? undefined : state.collected[milestone.id];
  if (
    !milestone ||
    stage?.kind !== 'produce' ||
    !stage.reviewRequired ||
    stage.writes !== artifactKind ||
    !collected?.[artifactKind]
  ) {
    throw new InvalidEngineTransitionError(`${artifactKind} review is not active`);
  }
  const reviewField = artifactKind === 'plan' ? 'planReviewCompleted' : 'codeReviewCompleted';
  if (collected[reviewField]) return { state, events: [] };
  const event: OrchestrationEvent = {
    type: 'artifact.review.completed',
    milestoneId: milestone.id,
    artifactKind,
  };
  return {
    state: appendSequence(
      {
        ...state,
        collected: {
          ...state.collected,
          [milestone.id]: { ...collected, [reviewField]: true },
        },
      },
      [event],
    ),
    events: [event],
  };
}

export function submitDecision(
  project: ProjectDefinition,
  state: PblSessionState,
  input: { decisionId: string; chosen: string; rationale?: string; recordId: string },
  access: DecisionStageAccess = {},
): EngineTransition {
  const milestone = currentMilestone(project, state);
  const stage = currentStage(project, state);
  if (!milestone || stage?.kind !== 'dialogue' || !milestone.decisions.includes(input.decisionId)) {
    throw new InvalidEngineTransitionError(
      `decision ${input.decisionId} is not allowed in the current stage`,
    );
  }
  if (isFourStageMilestone(milestone) && !access.decisionStageStarted && !stageOpened(state))
    throw new InvalidEngineTransitionError('start the learning step before submitting a decision');
  const collected = state.collected[milestone.id];
  const definition = project.decisions.find((decision) => decision.id === input.decisionId);
  if (!definition || !isDecisionResponseValid(definition, input))
    throw new InvalidEngineTransitionError(
      'A valid decision response and any required rationale are needed',
    );
  if (!collected)
    throw new InvalidEngineTransitionError(`missing collected state for ${milestone.id}`);
  const nextProgress = recordDecision(
    { decisions: collected.decisions },
    input.decisionId,
    input.chosen,
    input.rationale,
  );
  const decision = nextProgress.decisions.find((candidate) => candidate.id === input.decisionId)!;
  const event: OrchestrationEvent = {
    type: 'decision.recorded',
    milestoneId: milestone.id,
    decisionId: input.decisionId,
    recordId: input.recordId,
    chosen: decision.chosen,
    ...(decision.rationale === undefined ? {} : { rationale: decision.rationale }),
    revision: decision.revision,
  };
  const nextState: PblSessionState = {
    ...state,
    collected: {
      ...state.collected,
      [milestone.id]: {
        ...collected,
        decisions: [...nextProgress.decisions],
        decisionRecordIds: { ...collected.decisionRecordIds, [input.decisionId]: input.recordId },
      },
    },
    decisionRevisions: { ...state.decisionRevisions, [input.decisionId]: decision.revision },
  };
  return { state: appendSequence(nextState, [event]), events: [event] };
}

export function recordArtifact(
  project: ProjectDefinition,
  state: PblSessionState,
  artifact: ArtifactRecord,
  options: {
    allowPlanFileUpdate?: boolean;
    preserveReview?: boolean;
    /** What this version consisted of. Recorded on the event only — state keeps just the hash. */
    evidence?: {
      content?: string | undefined;
      changedPaths?: readonly string[] | undefined;
      changes?: string | undefined;
    };
  } = {},
): EngineTransition {
  const milestone = currentMilestone(project, state);
  const stage = currentStage(project, state);
  const isProducedArtifact = stage?.kind === 'produce' && stage.writes === artifact.kind;
  const isCoderRepair =
    stage?.kind === 'check' &&
    stage.checker === 'tests' &&
    artifact.kind === 'code' &&
    state.collected[milestone?.id ?? '']?.remediation?.target === 'coder';
  const isPlanFileUpdate = artifact.kind === 'plan' && options.allowPlanFileUpdate === true;
  if (
    !milestone ||
    (!isProducedArtifact && !isCoderRepair && !isPlanFileUpdate) ||
    artifact.milestoneId !== milestone.id
  ) {
    throw new InvalidEngineTransitionError(
      `artifact ${artifact.kind} is not allowed in the current stage`,
    );
  }
  const collected = state.collected[milestone.id]!;
  const event: OrchestrationEvent = {
    type: 'artifact.recorded',
    artifact,
    ...clip(options.evidence?.content),
    ...(options.evidence?.changedPaths?.length
      ? { changedPaths: [...options.evidence.changedPaths] }
      : {}),
    ...(options.evidence?.changes ? { changes: clipped(options.evidence.changes) } : {}),
  };
  const reviewField = artifact.kind === 'plan' ? 'planReviewCompleted' : 'codeReviewCompleted';
  const nextState = {
    ...state,
    collected: {
      ...state.collected,
      [milestone.id]: {
        ...collected,
        ...(collected.recapCompleted === undefined ? {} : { recapCompleted: false }),
        [artifact.kind]: artifact,
        [reviewField]: options.preserveReview === true ? collected[reviewField] : false,
      },
    },
  };
  return { state: appendSequence(nextState, [event]), events: [event] };
}

/**
 * A plan long enough to hit this is already longer than anything a report will quote, and the tail
 * of it would ride in every replay of the session for the rest of its life.
 */
const ARTIFACT_CONTENT_LIMIT = 12_000;

function clip(content: string | undefined): { content?: string } {
  if (content === undefined || content.length === 0) return {};
  return { content: clipped(content) };
}

/** Second guard behind the one the writer already applies, because this event is kept forever. */
function clipped(content: string): string {
  return content.length <= ARTIFACT_CONTENT_LIMIT
    ? content
    : `${content.slice(0, ARTIFACT_CONTENT_LIMIT)}\n…（后略）`;
}

export function recordEvaluation(
  project: ProjectDefinition,
  state: PblSessionState,
  evaluation: EvaluationResult,
  ids: { remediationId: string },
): EngineTransition {
  const milestone = currentMilestone(project, state);
  const stage = currentStage(project, state);
  if (
    !milestone ||
    !(
      (stage?.kind === 'check' && stage.checker === 'tests') ||
      (isFourStageMilestone(milestone) &&
        stage?.kind === 'produce' &&
        stage.writes === 'code' &&
        stageOpened(state))
    ) ||
    evaluation.milestoneId !== milestone.id ||
    evaluation.stageIndex !== state.position.stageIndex
  ) {
    throw new InvalidEngineTransitionError('test evaluation is not allowed in the current stage');
  }
  const collected = state.collected[milestone.id]!;
  const attempt = (collected.remediation?.attempt ?? 0) + 1;
  const remediation =
    evaluation.status !== 'passed'
      ? createRemediationHint(evaluation, { id: ids.remediationId, attempt })
      : null;
  const completedEvaluation = remediation ? { ...evaluation, remediation } : evaluation;
  const events: OrchestrationEvent[] = [
    { type: 'evaluation.recorded', evaluation: completedEvaluation },
    ...(remediation ? [{ type: 'remediation.entered', remediation } as const] : []),
  ];
  let nextState: PblSessionState = {
    ...state,
    status: remediation ? 'waiting_for_student' : state.status,
    collected: {
      ...state.collected,
      [milestone.id]: { ...collected, tests: completedEvaluation, remediation },
    },
  };
  nextState = updateMilestone(nextState, state.position.milestoneIndex, (progress) => ({
    ...progress,
    evaluationIds: [...progress.evaluationIds, evaluation.id],
  }));
  return { state: appendSequence(nextState, events), events };
}

export function recordQuiz(
  project: ProjectDefinition,
  state: PblSessionState,
  quiz: QuizAttempt,
): EngineTransition {
  const milestone = currentMilestone(project, state);
  const stage = currentStage(project, state);
  if (
    !milestone ||
    !(
      (stage?.kind === 'check' && stage.checker === 'quiz') ||
      (isFourStageMilestone(milestone) &&
        stage?.kind === 'mentor_say' &&
        stage.agent === 'mentor' &&
        stageOpened(state))
    )
  ) {
    throw new InvalidEngineTransitionError('quiz result is not allowed in the current stage');
  }
  const event: OrchestrationEvent = { type: 'quiz.recorded', milestoneId: milestone.id, quiz };
  const collected = state.collected[milestone.id]!;
  const nextState = {
    ...state,
    status: quiz.passed ? state.status : ('waiting_for_student' as const),
    collected: { ...state.collected, [milestone.id]: { ...collected, quiz } },
  };
  return { state: appendSequence(nextState, [event]), events: [event] };
}

export function completeCurrentStage(
  project: ProjectDefinition,
  state: PblSessionState,
): EngineTransition {
  const milestone = currentMilestone(project, state);
  const stage = currentStage(project, state);
  if (!milestone || !stage) throw new InvalidEngineTransitionError('there is no active stage');
  const collected = state.collected[milestone.id]!;
  if (isTutorLedStage(stage, milestone) && !stageOpened(state))
    throw new InvalidEngineTransitionError('the tutor must open this step before it can be left');
  if (stage.kind === 'mentor_say' && stage.agent === 'discussion' && !collected.teachingCompleted) {
    throw new InvalidEngineTransitionError(
      'discussion teaching must be completed before entering decision discussion',
    );
  }
  if (
    stage.kind === 'mentor_say' &&
    stage.agent === 'mentor' &&
    stage.skill &&
    !collected.recapCompleted
  ) {
    throw new InvalidEngineTransitionError('guided recap must be confirmed before advancing');
  }
  if (
    stage.kind === 'dialogue' &&
    !milestone.decisions.every((id) => collected.decisions.some((decision) => decision.id === id))
  ) {
    throw new InvalidEngineTransitionError(
      'all milestone decisions must be submitted before advancing',
    );
  }
  if (stage.kind === 'produce' && !collected[stage.writes])
    throw new InvalidEngineTransitionError(`${stage.writes} must be recorded before advancing`);
  if (
    stage.kind === 'produce' &&
    stage.reviewRequired &&
    stage.writes === 'plan' &&
    !collected.planReviewCompleted
  ) {
    throw new InvalidEngineTransitionError('plan review must be completed before coding');
  }
  if (
    stage.kind === 'produce' &&
    stage.reviewRequired &&
    stage.writes === 'code' &&
    !collected.codeReviewCompleted
  ) {
    throw new InvalidEngineTransitionError('code review must be completed before testing');
  }
  if (isFourStageMilestone(milestone)) {
    if (
      stage.kind === 'produce' &&
      stage.writes === 'code' &&
      !passedImplementationRevision(collected)
    )
      throw new InvalidEngineTransitionError('tests must pass for the current implementation');
    if (stage.kind === 'mentor_say' && milestone.quiz.length && !collected.quiz?.passed)
      throw new InvalidEngineTransitionError('quiz must pass before completing the recap');
  }
  if (stage.kind === 'check' && stage.checker === 'tests' && collected.tests?.status !== 'passed')
    throw new InvalidEngineTransitionError('tests must pass before advancing');
  if (stage.kind === 'check' && stage.checker === 'quiz' && collected.quiz?.passed !== true)
    throw new InvalidEngineTransitionError('quiz must pass before advancing');
  if (stage.kind === 'course' && state.courses?.[stage.courseId]?.status !== 'completed') {
    throw new InvalidEngineTransitionError(
      'course must be completed before advancing',
      'COURSE_NOT_COMPLETED',
    );
  }
  const stageCompleted: OrchestrationEvent = {
    type: 'stage.completed',
    milestoneId: milestone.id,
    stageIndex: state.position.stageIndex,
  };
  const nextStageIndex = state.position.stageIndex + 1;
  const nextStage = milestone.stages[nextStageIndex];
  let events: OrchestrationEvent[] = [stageCompleted];
  let nextState = updateMilestone(state, state.position.milestoneIndex, (progress) => ({
    ...progress,
    completedStageIndexes: progress.completedStageIndexes.includes(state.position.stageIndex)
      ? progress.completedStageIndexes
      : [...progress.completedStageIndexes, state.position.stageIndex],
  }));

  if (nextStage) {
    events = [
      ...events,
      {
        type: 'stage.entered',
        milestoneId: milestone.id,
        stageIndex: nextStageIndex,
        stageKind: nextStage.kind,
      },
    ];
    nextState = updateMilestone(
      {
        ...nextState,
        status:
          nextStage.kind === 'dialogue' || nextStage.kind === 'produce'
            ? 'waiting_for_student'
            : 'running',
        position: {
          milestoneIndex: state.position.milestoneIndex,
          milestoneId: milestone.id,
          stageIndex: nextStageIndex,
        },
      },
      state.position.milestoneIndex,
      (progress) => ({ ...progress, stageIndex: nextStageIndex }),
    );
    return {
      state: appendSequence(enterUnopened(nextState, milestone.id, nextStageIndex), events),
      events,
    };
  }

  const milestoneCompleted: OrchestrationEvent = {
    type: 'milestone.completed',
    milestoneId: milestone.id,
    milestoneIndex: state.position.milestoneIndex,
  };
  events = [...events, milestoneCompleted];
  nextState = updateMilestone(nextState, state.position.milestoneIndex, (progress) => ({
    ...progress,
    status: 'completed',
  }));
  const nextMilestoneIndex = state.position.milestoneIndex + 1;
  const nextMilestone = project.milestones[nextMilestoneIndex];
  if (!nextMilestone) {
    events = [...events, { type: 'session.completed' }];
    nextState = {
      ...nextState,
      status: 'completed',
      position: clearActiveAgent({
        milestoneIndex: state.position.milestoneIndex,
        milestoneId: milestone.id,
        stageIndex: state.position.stageIndex,
      }),
    };
    return { state: appendSequence(nextState, events), events };
  }
  const firstStage = nextMilestone.stages[0];
  events = [
    ...events,
    {
      type: 'milestone.entered',
      milestoneId: nextMilestone.id,
      milestoneIndex: nextMilestoneIndex,
      title: nextMilestone.title,
    },
    ...(firstStage
      ? [
          {
            type: 'stage.entered',
            milestoneId: nextMilestone.id,
            stageIndex: 0,
            stageKind: firstStage.kind,
          } as const,
        ]
      : []),
  ];
  nextState = updateMilestone(
    {
      ...nextState,
      status:
        firstStage?.kind === 'dialogue' || firstStage?.kind === 'produce'
          ? 'waiting_for_student'
          : 'running',
      position: {
        milestoneIndex: nextMilestoneIndex,
        milestoneId: nextMilestone.id,
        stageIndex: firstStage ? 0 : -1,
      },
    },
    nextMilestoneIndex,
    (progress) => ({ ...progress, status: 'active', stageIndex: firstStage ? 0 : -1 }),
  );
  return {
    state: appendSequence(enterUnopened(nextState, nextMilestone.id, 0), events),
    events,
  };
}

export function failOrchestration(state: PblSessionState, reason: string): EngineTransition {
  const event: OrchestrationEvent = { type: 'session.failed', reason };
  return {
    state: appendSequence(
      { ...state, status: 'failed', position: clearActiveAgent(state.position) },
      [event],
    ),
    events: [event],
  };
}

export function markStatePersisted(state: PblSessionState): EngineTransition {
  const event: OrchestrationEvent = {
    type: 'state.persisted',
    milestoneId: state.position.milestoneId ?? 'completed',
    stageIndex: state.position.stageIndex,
  };
  return { state: appendSequence(state, [event]), events: [event] };
}

export function releaseMilestoneAgents(
  state: PblSessionState,
  milestoneId: string,
  agentIds: string[],
): EngineTransition {
  const event: OrchestrationEvent = { type: 'milestone.agents.released', milestoneId, agentIds };
  const nextState = agentIds.includes(state.position.activeAgentId ?? '')
    ? { ...state, position: clearActiveAgent(state.position) }
    : state;
  return { state: appendSequence(nextState, [event]), events: [event] };
}

/** A reliable result names the artifact that was tested and its exact source revision. */
function testedImplementationRevision(collected: CollectedMilestoneState): string | undefined {
  const { code, tests } = collected;
  if (
    !tests ||
    tests.status === 'error' ||
    !code ||
    tests.codeArtifactId !== code.id ||
    tests.revision.id !== code.workspaceRevisionId
  )
    return undefined;
  return code.workspaceRevisionId;
}

export function passedImplementationRevision(
  collected: CollectedMilestoneState,
): string | undefined {
  return collected.tests?.status === 'passed' ? testedImplementationRevision(collected) : undefined;
}

/** The assessment and conversation share a stage; submitting a form does not move it. */
function fourStageActions(
  milestone: MilestoneDefinition,
  stage: StageDefinition,
  state: PblSessionState,
  access: DecisionStageAccess,
): StudentAction[] {
  const collected = state.collected[milestone.id]!;
  const opened = stageOpened(state);
  if (stage.kind === 'dialogue') {
    if (!opened && !access.decisionStageStarted) return [];
    const submitted = milestone.decisions.every((id) =>
      collected.decisions.some((d) => d.id === id),
    );
    return [
      ...(opened ? ['chat' as const] : []),
      ...(milestone.decisions.length ? ['decide' as const] : []),
      ...(opened && submitted ? ['next' as const] : []),
    ];
  }
  if (stage.kind === 'mentor_say') {
    if (!opened) return [];
    return milestone.quiz.length && !collected.quiz?.passed ? ['chat', 'quiz'] : ['chat', 'next'];
  }
  if (stage.kind !== 'produce') return [];
  const actions: StudentAction[] = stage.studentActions.filter(
    (a) => a !== 'next' && a !== 'evaluate' && a !== 'quiz' && a !== 'decide',
  );
  // The tutor itself uses the workspace edit permission to produce the initial artifact.
  // Chat cannot open a role binding ahead of the real entry turn.
  if (!opened) return actions.filter((action) => action !== 'chat');
  if (!actions.includes('chat')) actions.push('chat');
  const recheckEvidence =
    access.applicationEvidenceCase &&
    collected.tests?.status === 'failed' &&
    collected.tests.publicDiagnostics?.caseResults?.some(
      (c) => c.id === access.applicationEvidenceCase && !c.passed && c.reason === 'output',
    );
  if (stage.writes === 'code' && (!testedImplementationRevision(collected) || recheckEvidence))
    actions.push('evaluate');
  if (stage.writes === 'plan' || passedImplementationRevision(collected)) actions.push('next');
  return actions;
}

export function allowedStudentActions(
  project: ProjectDefinition,
  state: PblSessionState,
  access: DecisionStageAccess = {},
): readonly StudentAction[] {
  if (state.status === 'completed') return [];
  const stage = currentStage(project, state);
  if (!stage) return [];
  const milestone = currentMilestone(project, state)!;
  if (isFourStageMilestone(milestone)) return fourStageActions(milestone, stage, state, access);
  if (stage.kind === 'mentor_say' || stage.kind === 'dialogue' || stage.kind === 'produce') {
    const collected = state.collected[state.position.milestoneId ?? ''];
    if (
      stage.kind === 'dialogue' &&
      !currentMilestone(project, state)!.decisions.every((id) =>
        collected?.decisions.some((decision) => decision.id === id),
      )
    )
      return stage.studentActions.filter((action) => action !== 'next');
    // A tutor-led step offers its exit once the tutor's opening has reached the learner.
    // The host verifies the artifact itself when the learner uses that exit.
    if (isTutorLedStage(stage) && !stageOpened(state))
      return stage.studentActions.filter((action) => action !== 'next');
    return stage.studentActions.includes('next') || !isTutorLedStage(stage)
      ? stage.studentActions
      : [...stage.studentActions, 'next'];
  }
  if (
    stage.kind === 'check' &&
    stage.checker === 'tests' &&
    state.collected[state.position.milestoneId ?? '']?.remediation?.target === 'coder'
  ) {
    return [
      'chat',
      'edit',
      'create',
      'delete',
      'rename',
      'move',
      'restore',
      'evaluate',
      ...(state.collected[state.position.milestoneId ?? '']?.tests?.status === 'passed'
        ? ['next' as const]
        : []),
    ];
  }
  if (stage.kind === 'check' && stage.checker === 'tests') {
    return [
      'evaluate',
      ...(state.collected[state.position.milestoneId ?? '']?.tests?.status === 'passed'
        ? ['next' as const]
        : []),
    ];
  }
  if (stage.kind === 'check' && stage.checker === 'quiz') {
    return [
      'quiz',
      ...(state.collected[state.position.milestoneId ?? '']?.quiz?.passed === true
        ? ['next' as const]
        : []),
    ];
  }
  if (stage.kind === 'course')
    return state.courses?.[stage.courseId]?.status === 'completed' ? ['next'] : [];
  return [];
}

function courseLifecycleTransitionAllowed(
  current: CourseLifecycleStatus,
  next: CourseLifecycleStatus,
): boolean {
  if (current === next) return true;
  if (current === 'pending') return next === 'preparing';
  if (current === 'preparing') return next === 'ready' || next === 'error';
  if (current === 'ready') return next === 'completed' || next === 'error';
  if (current === 'error') return next === 'preparing';
  return false;
}

export function assertStudentActionAllowed(
  project: ProjectDefinition,
  state: PblSessionState,
  action: StudentAction,
  access: DecisionStageAccess = {},
): void {
  const stage = currentStage(project, state);
  if (
    action === 'next' &&
    stage?.kind === 'course' &&
    state.courses?.[stage.courseId]?.status !== 'completed'
  ) {
    throw new InvalidEngineTransitionError(
      'course must be completed before advancing',
      'COURSE_NOT_COMPLETED',
    );
  }
  if (!allowedStudentActions(project, state, access).includes(action)) {
    throw new InvalidEngineTransitionError(
      `student action ${action} is not allowed in the current stage`,
    );
  }
}

function clearActiveAgent(position: PblSessionState['position']): PblSessionState['position'] {
  const { activeAgent: _, activeAgentId: __, ...rest } = position;
  return rest;
}
