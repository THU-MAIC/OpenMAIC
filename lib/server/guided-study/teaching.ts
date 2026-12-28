import 'server-only';
import { randomUUID } from 'node:crypto';
import { parseBase64DataUrl } from '@openmaic/generation';

import { defaultLocale, supportedLocaleOf } from '@/lib/i18n/types';
import type { PBLSSEEvent } from '@/lib/pbl/v2/api/sse';
import type { PBLEvaluation, PBLProjectV2, PriorQuizResult } from '@/lib/pbl/v2/types';
import {
  advanceMicrotask,
  appendTaskDividerMessage,
  completeRoleplayAct,
  continueAfterHandover,
  currentMicrotask,
  hasStartedProject,
  normalizeProjectRuntime,
  PBL_SIMULATOR_AGENT_ID,
  resetProjectProgress,
} from '@/lib/pbl/v2/operations/kernel/progress';
import {
  appendRuntimeEvent,
  mintRuntimeEventId,
  transitionProjectUiPhase,
} from '@/lib/pbl/v2/operations/kernel/runtime-events';
import {
  appendTaskCompletionReadyMessage,
  clearPendingTaskCompletion,
  currentPendingTaskCompletion,
  recordPendingTaskCompletionEvidence,
  setPendingTaskCompletion,
  TASK_EVAL_PASS_SCORE,
  taskEvaluationCanComplete,
} from '@/lib/pbl/v2/operations/kernel/task-completion';
import { applyInstructorEvent } from '@/lib/pbl/v2/operations/runtime/apply-instructor-event';
import { isStandaloneDividerMessage } from '@/lib/pbl/v2/operations/runtime/protocol-markers';
import {
  tickTurnOnProject,
  trackSubmissionScore,
} from '@/lib/pbl/v2/operations/runtime/dynamic-signals';
import { applyQuizSignalsToProject } from '@/lib/pbl/v2/operations/runtime/quiz-signals';
import {
  addSubmission,
  buildRevisionGuidanceMessage,
  latestSubmissionForMicrotask,
} from '@/lib/pbl/v2/operations/runtime/submission';
import { runInstructorTurn } from '@/lib/pbl/v2/agents/instructor';
import { runSimulatorTurn } from '@/lib/pbl/v2/agents/simulator';
import {
  runFinalEvaluation,
  runMilestoneEvaluation,
  runTaskEvaluation,
} from '@/lib/pbl/v2/agents/evaluator';
import { projectLocales } from '@/lib/server/project-locales';
import { resolveModel } from '@/lib/server/resolve-model';
import { base64ImageMimeType } from '@/lib/utils/base64';
import {
  SUBMISSION_FILE_BYTES,
  submissionImageMimeType,
} from '@/lib/pbl/v2/operations/runtime/file-validation';
import { submissionImage } from './attachments';

export type GuidedAction =
  | { action: 'launch'; uiLocale?: string }
  | { action: 'message'; microtaskId: string; text: string; uiLocale?: string }
  | {
      action: 'submit';
      uiLocale?: string;
      microtaskId: string;
      kind: 'text' | 'file';
      content: string;
      filename?: string;
      mimeType?: string;
      fileUrl?: string;
      fileAssetId?: string;
    }
  | {
      action:
        | 'continue_handover'
        | 'enter_scenario'
        | 'complete_act'
        | 'complete_pending_task'
        | 'reset';
    };

/** Persist a reference to the accepted input, never a second copy of the work or a model key. */
export type TeachingStep =
  | {
      kind: 'instructor' | 'simulator';
      microtaskId: string;
      phase: 'greeting' | 'setup' | 'instructing';
      messageId?: string;
    }
  | { kind: 'eval-task'; microtaskId: string; submissionId: string }
  | { kind: 'eval-milestone'; milestoneId: string }
  | { kind: 'eval-final' };

export interface TeachingResult {
  project: PBLProjectV2;
  next?: TeachingStep;
}

export class GuidedActionError extends Error {}

export function teachingPhase(step: TeachingStep) {
  return step.kind;
}

function instructorId(project: PBLProjectV2) {
  return project.roles.find((role) => role.type === 'instructor')?.id;
}

/** Both the advertised controls and command admission use the same gates. */
export function allowedGuidedActions(project: PBLProjectV2): GuidedAction['action'][] {
  const allowed: GuidedAction['action'][] = ['launch'];
  if (project.uiPhase === 'workspace' || hasStartedProject(project)) allowed.push('reset');
  if (project.uiPhase !== 'workspace' || project.status !== 'active') return allowed;
  if (project.pendingHandover && !project.pendingHandover.consumed)
    return [...allowed, 'continue_handover'];
  const current = currentMicrotask(project);
  if (!current) return allowed;
  allowed.push('message', 'submit');
  const { milestone, microtask } = current;
  if (project.scenario) {
    if (milestone.scenarioStage === 'prep') allowed.push('enter_scenario');
    if (milestone.scenarioStage === 'roleplay') {
      const thread = project.threads.find((t) => t.agentId === PBL_SIMULATOR_AGENT_ID);
      if (
        thread?.messages.some(
          (m) =>
            m.roleType === 'user' && milestone.microtasks.some((beat) => beat.id === m.microtaskId),
        )
      )
        allowed.push('complete_act');
    }
  } else if (currentPendingTaskCompletion(project, microtask.id)?.milestoneId === milestone.id) {
    allowed.push('complete_pending_task');
  }
  return allowed;
}

function openTask(
  project: PBLProjectV2,
  greeting = false,
): Extract<TeachingStep, { phase: string }> {
  const current = currentMicrotask(project);
  if (!current) throw new GuidedActionError('No task to open.');
  const rolePlay = !!project.scenario && current.milestone.scenarioStage === 'roleplay';
  return {
    kind: rolePlay ? 'simulator' : 'instructor',
    microtaskId: current.microtask.id,
    phase: greeting || rolePlay ? 'greeting' : 'setup',
  };
}

// Older classrooms could close after a scenario transition but before the
// browser requested the first line. Recover only that missing opener on launch.
function missingScenarioOpener(project: PBLProjectV2) {
  if (!project.scenario || project.status !== 'active') return false;
  const milestone = currentMicrotask(project)?.milestone;
  if (milestone?.scenarioStage !== 'roleplay' && milestone?.scenarioStage !== 'wrapup')
    return false;
  const role = milestone.scenarioStage === 'roleplay' ? 'simulator' : 'instructor';
  const beatIds = new Set(milestone.microtasks.map((t) => t.id));
  return !project.threads.some((thread) =>
    thread.messages.some(
      (m) =>
        m.roleType === role &&
        m.microtaskId &&
        beatIds.has(m.microtaskId) &&
        !isStandaloneDividerMessage(m.content),
    ),
  );
}

// A legacy browser could persist entering the workspace / an act, then
// disappear before requesting its opener. Offer an explicit resume only
// for this gap. Reading old progress must never trigger a model call.
export function needsInitialOpener(project: PBLProjectV2): boolean {
  return (
    project.uiPhase === 'workspace' &&
    project.status === 'active' &&
    !!currentMicrotask(project) &&
    (!hasStartedProject(project) || missingScenarioOpener(project))
  );
}

function recordLearnerMessage(
  project: PBLProjectV2,
  agentId: string | undefined,
  content: string,
  ts = new Date().toISOString(),
): string {
  const thread = project.threads.find((t) => t.agentId === agentId);
  const current = currentMicrotask(project);
  if (!thread || !current) throw new GuidedActionError('No active thread.');
  const microtaskId = current.microtask.id;
  const id = 'msg_' + randomUUID();
  thread.messages.push({ id, roleType: 'user', content, ts, microtaskId });
  appendRuntimeEvent(project, {
    id: mintRuntimeEventId(),
    kind: 'message_created',
    actorType: 'user',
    messageId: id,
    threadId: thread.agentId,
    ts,
    microtaskId,
    milestoneId: current.milestone.id,
  });
  project.updatedAt = ts;
  return id;
}

function acceptSubmission(
  project: PBLProjectV2,
  action: Extract<GuidedAction, { action: 'submit' }>,
): TeachingStep {
  const current = currentMicrotask(project);
  if (!current || current.microtask.id !== action.microtaskId)
    throw new GuidedActionError('Task changed.');
  if (Buffer.byteLength(action.content) > SUBMISSION_FILE_BYTES)
    throw new GuidedActionError('Submission too large.');
  if (action.fileAssetId !== undefined) {
    const image = submissionImageMimeType({ type: action.mimeType ?? '', name: '' });
    if (
      action.kind !== 'file' ||
      action.fileUrl !== undefined ||
      !(image || (action.mimeType === 'application/pdf' && action.content.trim()))
    )
      throw new GuidedActionError('Unsupported submission file.');
  } else if (action.fileUrl !== undefined) {
    // Older clients may send an inline image. Never fetch a learner-supplied URL.
    const image = parseBase64DataUrl(action.fileUrl);
    if (
      action.kind !== 'file' ||
      !image ||
      image.mimeType !== action.mimeType ||
      base64ImageMimeType(image.base64) !== image.mimeType ||
      Buffer.byteLength(image.base64, 'base64') > 2 * 1024 * 1024
    ) {
      throw new GuidedActionError('Unsupported image submission.');
    }
  } else if (!action.content.trim() || action.mimeType?.startsWith('image/')) {
    throw new GuidedActionError('No submission content.');
  }
  const { microtaskId } = action;
  // Editing an already-passing attempt invalidates that attempt's confirmation.
  clearPendingTaskCompletion(project, microtaskId);
  const submission = addSubmission(project, { ...action, milestoneId: current.milestone.id });
  const copy =
    projectLocales[supportedLocaleOf(project.language) ?? defaultLocale].pbl.v2.submission;
  const label =
    submission.kind === 'file' && submission.filename
      ? copy.receiptFile.replace('{{filename}}', () => submission.filename!)
      : copy.textSubmission;
  recordLearnerMessage(
    project,
    instructorId(project),
    copy.receiptTemplate.replace('{{label}}', () => label),
    submission.createdAt,
  );
  return { kind: 'eval-task', microtaskId, submissionId: submission.id };
}

/** No network calls here. Accept input and checkpoint its first authorized step together. */
export function prepareTeaching(
  source: PBLProjectV2,
  action: GuidedAction,
  priorQuizResults: PriorQuizResult[] = [],
): TeachingResult {
  const project = structuredClone(source);
  normalizeProjectRuntime(project);
  if (!allowedGuidedActions(project).includes(action.action)) {
    throw new GuidedActionError('Action unavailable for this progress.');
  }
  if ('uiLocale' in action)
    project.language = supportedLocaleOf(action.uiLocale) ?? project.language;
  switch (action.action) {
    case 'reset':
      return { project: resetProjectProgress(project) };
    case 'launch': {
      const first = !hasStartedProject(project);
      if (first) applyQuizSignalsToProject(project, priorQuizResults);
      delete project.pendingOpenTaskPriorQuizResults;
      const workspace = transitionProjectUiPhase(project, 'workspace');
      return first || missingScenarioOpener(workspace)
        ? { project: workspace, next: openTask(workspace, first) }
        : { project: workspace };
    }
    case 'message': {
      if (!action.text.trim()) throw new GuidedActionError('Empty learner message.');
      const target = openTask(project);
      if (target.microtaskId !== action.microtaskId) throw new GuidedActionError('Task changed.');
      const agentId = target.kind === 'simulator' ? PBL_SIMULATOR_AGENT_ID : instructorId(project);
      const messageId = recordLearnerMessage(project, agentId, action.text);
      return { project, next: { ...target, phase: 'instructing', messageId } };
    }
    case 'submit':
      return { project, next: acceptSubmission(project, action) };
    case 'enter_scenario': {
      const current = currentMicrotask(project)!;
      const result = advanceMicrotask(project, current.microtask.id, 'entered_scenario', {});
      if (!result.ok) throw new GuidedActionError(result.error);
      if (!result.milestoneCompleted) return { project };
      if (!continueAfterHandover(project).ok) throw new GuidedActionError('Cannot enter scene.');
      return { project, next: openTask(project) };
    }
    case 'continue_handover':
      if (!continueAfterHandover(project).ok) throw new GuidedActionError('No pending handover.');
      return { project, next: openTask(project) };
    case 'complete_act': {
      const result = completeRoleplayAct(project, 'act_completed_by_learner');
      if (!result.ok) throw new GuidedActionError(result.error);
      return {
        project,
        next: result.projectCompleted ? { kind: 'eval-final' } : openTask(project),
      };
    }
    case 'complete_pending_task': {
      const { milestone, microtask } = currentMicrotask(project)!;
      const pending = currentPendingTaskCompletion(project, microtask.id)!;
      const result = advanceMicrotask(
        project,
        microtask.id,
        pending.reason,
        pending.assessment ?? {},
      );
      if (!result.ok) throw new GuidedActionError(result.error);
      appendTaskDividerMessage(project, {
        completedMicrotaskId: microtask.id,
        completedTitle: microtask.title,
        nextMicrotaskId: result.nextMicrotaskId,
        nextTitle: milestone.microtasks.find((task) => task.id === result.nextMicrotaskId)?.title,
      });
      return {
        project,
        next: result.milestoneCompleted
          ? { kind: 'eval-milestone', milestoneId: milestone.id }
          : openTask(project),
      };
    }
  }
}

function finishTaskReview(project: PBLProjectV2, evaluation: PBLEvaluation) {
  const { microtask, milestone } = currentMicrotask(project)!;
  const microtaskId = microtask.id;
  if (typeof evaluation.score === 'number') trackSubmissionScore(project, evaluation.score);

  // A role-play act is completed by participating and choosing to finish
  // the act. Grading an attachment must not advance one of its hidden beats.
  if (taskEvaluationCanComplete(evaluation)) {
    if (project.scenario) return project;
    const reason = `Latest task submission passed evaluation (${evaluation.score}/100).`;
    const evidence = {
      path: 'submission_passed' as const,
      signature: `submission_passed_${microtask.id}`,
      label: microtask.title,
      note: reason,
    };
    recordPendingTaskCompletionEvidence(project, milestone, microtask, evidence);
    setPendingTaskCompletion(project, {
      microtaskId,
      milestoneId: milestone.id,
      reason,
      assessment: {
        problems: '',
        resolution: 'submission evaluation passed',
        performance: 'submission met the task threshold',
      },
      evidence,
    });
    appendTaskCompletionReadyMessage(project, microtaskId, { afterTs: evaluation.createdAt });
    return project;
  }
  const message = buildRevisionGuidanceMessage({
    evaluation,
    instructorId: instructorId(project),
    microtaskId,
    copy: projectLocales[supportedLocaleOf(project.language) ?? 'en-US'].pbl.v2.submission,
    revisionAttempt: project.evaluations.filter(
      (e) =>
        e.kind === 'task' &&
        e.microtaskId === microtaskId &&
        typeof e.score === 'number' &&
        e.score < TASK_EVAL_PASS_SCORE,
    ).length,
  });
  return message
    ? applyInstructorEvent(
        { type: 'project_patch', patch: { kind: 'message', message } },
        project,
        () => {},
      )
    : project;
}

interface TeachingOptions {
  workspaceId?: string | null;
  signal?: AbortSignal;
  onEvent?: (event: PBLSSEEvent) => void;
}

async function teachingStream(project: PBLProjectV2, step: TeachingStep, options: TeachingOptions) {
  const current = currentMicrotask(project);
  if ('microtaskId' in step && step.microtaskId !== current?.microtask.id) {
    throw new GuidedActionError('Task changed.');
  }
  const stage =
    step.kind === 'instructor'
      ? step.phase === 'instructing'
        ? 'pbl-v2-runtime:instructor'
        : 'pbl-v2-runtime:open-task'
      : step.kind === 'simulator'
        ? 'pbl-v2-runtime:simulator'
        : 'pbl-v2-runtime:evaluate';
  const { model, thinkingConfig, modelInfo } = await resolveModel({
    stage,
    workspaceId: options.workspaceId,
  });
  const args = { project, languageModel: model, thinkingConfig, signal: options.signal };
  switch (step.kind) {
    case 'eval-final':
      if (project.status !== 'completed') throw new GuidedActionError('Project not completed.');
      return runFinalEvaluation(args);
    case 'eval-milestone':
      if (!project.milestones.some((m) => m.id === step.milestoneId && m.status === 'completed')) {
        throw new GuidedActionError('Milestone not completed.');
      }
      return runMilestoneEvaluation({ ...args, milestoneId: step.milestoneId });
    case 'eval-task': {
      const submission = latestSubmissionForMicrotask(project, step.microtaskId);
      if (!submission || submission.id !== step.submissionId)
        throw new GuidedActionError('Submission changed.');
      const hasVision = !!modelInfo?.capabilities?.vision;
      if (hasVision && submission.fileAssetId && submission.mimeType?.startsWith('image/')) {
        if (!options.workspaceId) throw new GuidedActionError('Missing learner.');
        submission.fileUrl = await submissionImage(
          options.workspaceId,
          submission.fileAssetId,
          submission.mimeType,
        );
      }
      return runTaskEvaluation({
        ...args,
        milestoneId: current!.milestone.id,
        microtaskId: step.microtaskId,
        hasVision,
      });
    }
    case 'instructor':
    case 'simulator': {
      let userMessage = '';
      if (step.phase === 'instructing') {
        const agentId = step.kind === 'simulator' ? PBL_SIMULATOR_AGENT_ID : instructorId(project);
        const thread = project.threads.find((t) => t.agentId === agentId);
        const last = thread?.messages.at(-1);
        if (last?.roleType !== 'user' || last.id !== step.messageId)
          throw new GuidedActionError('Message changed.');
        userMessage = last.content;
        // The Instructor appends its input to its own context. The Simulator reads it in place.
        if (step.kind === 'instructor') thread!.messages.pop();
      }
      return step.kind === 'simulator'
        ? runSimulatorTurn({
            ...args,
            phase: step.phase === 'instructing' ? 'instructing' : 'greeting',
            userMessage,
          })
        : runInstructorTurn({ ...args, phase: step.phase, userMessage });
    }
  }
}

/**
 * One checkpoint per teaching or assessment phase. Agents can compact or
 * mutate their prompt copy; only committed patches reach learner history.
 * A read never manufactures a missing evaluation or starts a new opener.
 */
export async function runTeachingStep(
  source: PBLProjectV2,
  step: TeachingStep,
  options: TeachingOptions = {},
): Promise<TeachingResult> {
  options.signal?.throwIfAborted();
  const stream = await teachingStream(structuredClone(source), step, options);
  let project = source;
  let next: TeachingStep | undefined;
  let review: PBLEvaluation | undefined;
  for await (const event of stream) {
    options.signal?.throwIfAborted();
    if (event.type === 'error') {
      // Retrying the same image cannot add a missing caption. Leave the task
      // open for resubmission and never grade a placeholder.
      if (step.kind === 'eval-task' && event.code === 'IMAGE_NEEDS_CAPTION') {
        const copy =
          projectLocales[supportedLocaleOf(project.language) ?? defaultLocale].pbl.v2.submission;
        const note = {
          id: 'msg_' + randomUUID(),
          agentId: instructorId(project),
          roleType: 'instructor' as const,
          content: copy.imageNeedsCaptionNoVision,
          ts: new Date().toISOString(),
          microtaskId: step.microtaskId,
        };
        project = applyInstructorEvent(
          { type: 'project_patch', patch: { kind: 'message', message: note } },
          project,
          () => {},
        );
        latestSubmissionForMicrotask(project, step.microtaskId)!.review = {
          failureCode: event.code,
        };
        return { project };
      }
      throw new Error(event.code, { cause: event.cause });
    }
    if (event.type === 'project_patch') {
      project = applyInstructorEvent(event, project, () => {});
      const { patch } = event;
      // The agent ticks its own prompt copy. Apply that tick once to history
      // before any later tool-produced assessment replaces it.
      if (
        step.kind === 'instructor' &&
        patch.kind === 'engagement_event' &&
        patch.eventKind === 'learner_turn'
      )
        tickTurnOnProject(project);
      if (patch.kind === 'evaluation') review = patch.evaluation;
      if (patch.kind === 'advance' && patch.shouldEvaluateFinal) next = { kind: 'eval-final' };
    }
    options.onEvent?.(event);
  }
  options.signal?.throwIfAborted();
  if (step.kind === 'eval-task') {
    if (!review || review.kind !== 'task' || review.microtaskId !== step.microtaskId) {
      throw new GuidedActionError('No matching task review.');
    }
    latestSubmissionForMicrotask(project, step.microtaskId)!.review = { evaluationId: review.id };
    project = finishTaskReview(project, review);
  }
  if (step.kind === 'eval-milestone') {
    if (review?.kind !== 'milestone' || review.milestoneId !== step.milestoneId)
      throw new GuidedActionError('No matching milestone review.');
    if (project.status === 'completed') next = { kind: 'eval-final' };
  }
  if (step.kind === 'eval-final' && review?.kind !== 'final')
    throw new GuidedActionError('No final review.');
  return { project, next };
}
