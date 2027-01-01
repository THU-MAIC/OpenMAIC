import type {
  PBLEngagementEvent,
  PBLEngagementSummary,
  PBLEvaluation,
  PBLAgentThread,
  PBLChatMessage,
  PBLHandover,
  PBLInternalAssessment,
  PBLMicrotask,
  PBLMicrotaskStatus,
  PBLMilestone,
  PBLMilestoneStatus,
  PBLPendingTaskCompletion,
  PBLProficiencyAssessment,
  PBLProjectStatus,
  PBLProjectV2,
  PBLSubmission,
  PBLUiPhase,
} from '@/lib/pbl/v2/types';
import { omitUndefinedObjectMembers } from '@/lib/persistence/plain-json';
import { clone } from './clone';

export interface PBLLearnerMicrotaskState {
  id: string;
  status: PBLMicrotaskStatus;
  internalAssessment?: PBLInternalAssessment;
  completionReason?: string;
  engagement?: PBLEngagementSummary;
}

export interface PBLLearnerMilestoneState {
  id: string;
  status: PBLMilestoneStatus;
  internalAssessment?: PBLInternalAssessment;
  microtasks: PBLLearnerMicrotaskState[];
}

export interface PBLLearnerThreadState {
  agentId: string;
  messages: PBLChatMessage[];
  // Extracted for forward compatibility. Today instructor memory compression
  // is request-local on the server and no persisted reducer/patch truncates
  // client-held threads or sets this field.
  earlierSummary?: string;
}

export interface PBLLearnerState {
  uiPhase: PBLUiPhase;
  status: PBLProjectStatus;
  milestones: PBLLearnerMilestoneState[];
  submissions: PBLSubmission[];
  evaluations: PBLEvaluation[];
  threads: PBLLearnerThreadState[];
  engagementEvents: PBLEngagementEvent[];
  proficiencyAssessment?: PBLProficiencyAssessment;
  pendingHandover?: PBLHandover;
  pendingTaskCompletion?: PBLPendingTaskCompletion;
  runtimeResetEpoch?: number;
}

function assignOptional<T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined,
): void {
  if (value === undefined) return;
  target[key] = clone(value);
}

/**
 * A stored assessment enters snapshots and adaptive operations only when it
 * carries the fields they dereference (`tier`, `transitions`). Malformed shapes
 * like `{}` in accepted stored data are treated as absent on BOTH ends —
 * extraction (so runtime snapshots never capture them) and application (so
 * snapshots corrupted before this guard existed cannot resurface them).
 */
function usableAssessment(
  value: PBLProficiencyAssessment | undefined,
): PBLProficiencyAssessment | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (typeof value.tier !== 'string') return undefined;
  if (!Array.isArray(value.transitions)) return undefined;
  return value;
}

export function extractLearnerState(project: PBLProjectV2): PBLLearnerState {
  const state: PBLLearnerState = {
    uiPhase: project.uiPhase,
    status: project.status,
    milestones: project.milestones.map((milestone) => {
      const milestoneState: PBLLearnerMilestoneState = {
        id: milestone.id,
        status: milestone.status,
        microtasks: milestone.microtasks.map((microtask) => {
          const microtaskState: PBLLearnerMicrotaskState = {
            id: microtask.id,
            status: microtask.status,
          };
          assignOptional(microtaskState, 'internalAssessment', microtask.internalAssessment);
          assignOptional(microtaskState, 'completionReason', microtask.completionReason);
          assignOptional(microtaskState, 'engagement', microtask.engagement);
          return microtaskState;
        }),
      };
      assignOptional(milestoneState, 'internalAssessment', milestone.internalAssessment);
      return milestoneState;
    }),
    submissions: clone(project.submissions),
    evaluations: clone(project.evaluations),
    threads: project.threads.map((thread) => {
      const threadState: PBLLearnerThreadState = {
        agentId: thread.agentId,
        messages: clone(thread.messages),
      };
      assignOptional(threadState, 'earlierSummary', thread.earlierSummary);
      return threadState;
    }),
    engagementEvents: clone(project.engagementEvents),
  };

  assignOptional(state, 'proficiencyAssessment', usableAssessment(project.proficiencyAssessment));
  assignOptional(state, 'pendingHandover', project.pendingHandover);
  assignOptional(state, 'pendingTaskCompletion', project.pendingTaskCompletion);
  assignOptional(state, 'runtimeResetEpoch', project.runtimeResetEpoch);
  return omitUndefinedObjectMembers(state);
}

export function stripToDesignTemplate(project: PBLProjectV2): PBLProjectV2 {
  const template = clone(project);
  const assessment = template.proficiencyAssessment as unknown;
  const transitions =
    assessment && typeof assessment === 'object' && !Array.isArray(assessment)
      ? (assessment as Record<string, unknown>).transitions
      : undefined;
  const firstTransition = Array.isArray(transitions) ? transitions[0] : undefined;
  const transitionFrom =
    firstTransition && typeof firstTransition === 'object' && !Array.isArray(firstTransition)
      ? (firstTransition as Record<string, unknown>).from
      : undefined;
  const authoredProficiency =
    transitionFrom === 'beginner' ||
    transitionFrom === 'intermediate' ||
    transitionFrom === 'advanced'
      ? transitionFrom
      : template.proficiency;
  template.uiPhase = 'hero';
  template.status = 'active';
  template.submissions = [];
  template.evaluations = [];
  template.engagementEvents = [];
  delete template.proficiencyAssessment;
  template.proficiency = authoredProficiency;
  delete template.runtimeEvents;
  delete template.runtimeResetEpoch;
  delete template.pendingHandover;
  delete template.pendingTaskCompletion;
  delete template.pendingOpenTaskPriorQuizResults;

  template.threads = template.threads.map(
    (thread): PBLAgentThread => ({
      agentId: thread.agentId,
      messages: [],
    }),
  );

  template.milestones = template.milestones.map((milestone, index) => {
    const { internalAssessment: _milestoneAssessment, ...milestoneRest } = milestone;
    return {
      ...milestoneRest,
      status: index === 0 ? 'active' : 'locked',
      microtasks: milestone.microtasks.map((microtask) => {
        const {
          internalAssessment: _microtaskAssessment,
          completionReason: _completionReason,
          engagement: _engagement,
          ...microtaskRest
        } = microtask;
        return {
          ...microtaskRest,
          status: 'todo',
        };
      }),
    };
  });

  return omitUndefinedObjectMembers(template);
}

export function applyLearnerState(
  designTemplate: PBLProjectV2,
  learnerState: PBLLearnerState,
): PBLProjectV2 {
  const next = stripToDesignTemplate(designTemplate);
  next.uiPhase = learnerState.uiPhase;
  next.status = learnerState.status;
  next.submissions = clone(learnerState.submissions);
  next.evaluations = clone(learnerState.evaluations);
  next.engagementEvents = clone(learnerState.engagementEvents);
  assignOptional(next, 'runtimeResetEpoch', learnerState.runtimeResetEpoch);
  assignOptional(next, 'pendingHandover', learnerState.pendingHandover);
  assignOptional(next, 'pendingTaskCompletion', learnerState.pendingTaskCompletion);

  const assessment = usableAssessment(learnerState.proficiencyAssessment);
  if (assessment) {
    next.proficiencyAssessment = clone(assessment);
    next.proficiency = assessment.tier;
  }

  const milestonesById = new Map(
    learnerState.milestones.map((milestone) => [milestone.id, milestone]),
  );
  next.milestones = next.milestones.map((milestone) => {
    const milestoneState = milestonesById.get(milestone.id);
    if (!milestoneState) return milestone;
    const microtasksById = new Map(
      milestoneState.microtasks.map((microtask) => [microtask.id, microtask]),
    );
    const nextMilestone: PBLMilestone = {
      ...milestone,
      status: milestoneState.status,
      microtasks: milestone.microtasks.map((microtask) => {
        const microtaskState = microtasksById.get(microtask.id);
        if (!microtaskState) return microtask;
        const nextMicrotask: PBLMicrotask = {
          ...microtask,
          status: microtaskState.status,
        };
        assignOptional(nextMicrotask, 'internalAssessment', microtaskState.internalAssessment);
        assignOptional(nextMicrotask, 'completionReason', microtaskState.completionReason);
        assignOptional(nextMicrotask, 'engagement', microtaskState.engagement);
        return nextMicrotask;
      }),
    };
    assignOptional(nextMilestone, 'internalAssessment', milestoneState.internalAssessment);
    return nextMilestone;
  });

  const existingThreadIds = new Set(next.threads.map((thread) => thread.agentId));
  const threadsById = new Map(learnerState.threads.map((thread) => [thread.agentId, thread]));
  next.threads = next.threads.map((thread) => {
    const threadState = threadsById.get(thread.agentId);
    if (!threadState) return thread;
    const nextThread: PBLAgentThread = {
      agentId: thread.agentId,
      messages: clone(threadState.messages),
    };
    assignOptional(nextThread, 'earlierSummary', threadState.earlierSummary);
    return nextThread;
  });
  for (const threadState of learnerState.threads) {
    if (existingThreadIds.has(threadState.agentId)) continue;
    const nextThread: PBLAgentThread = {
      agentId: threadState.agentId,
      messages: clone(threadState.messages),
    };
    assignOptional(nextThread, 'earlierSummary', threadState.earlierSummary);
    next.threads.push(nextThread);
  }

  return omitUndefinedObjectMembers(next);
}
