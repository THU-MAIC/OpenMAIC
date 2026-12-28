import type { RuntimeRecord, RuntimeSession } from '@openmaic/dsl';
import { isEqual } from 'lodash';

import { MAX_ENGAGEMENT_EVENTS } from '../operations/kernel/engagement';
import type { PBLProjectV2 } from '../types';
import { foldPBLRuntime } from './fold';
import type { PBLRuntimeEventRecordPayload, PBLSnapshotRecordPayload } from './record-payloads';
import {
  extractLearnerState,
  stripToDesignTemplate,
  type PBLLearnerMicrotaskState,
  type PBLLearnerState,
} from './learner-state';

export interface StudyHistoryInput {
  stageId: string;
  sceneId: string;
  learnerKey: string;
  /** Already resolved by the existing course reader, including legacy projectConfig. */
  project: PBLProjectV2;
  /** Proven historical owner of the embedded progress, not merely a reader of the course. */
  documentLearnerKey?: string;
  /** Only a binding previously established by the server may select between sessions. */
  boundSessionId?: string;
  sessions: readonly RuntimeSession[];
  records: readonly RuntimeRecord[];
}

type ConflictReason =
  | 'missing_binding'
  | 'multiple_sessions'
  | 'unknown_document_owner'
  | 'document_mismatch'
  | 'incomplete_history'
  | 'design_mismatch'
  | 'regressed_snapshot';

export type StudyHistory =
  | { source: 'new' | 'document'; learnerState: PBLLearnerState }
  | { source: 'runtime'; learnerState: PBLLearnerState; sessionId: string; lastSeq: number }
  | { source: 'conflict'; reason: ConflictReason; differences?: string[] };

function matchesDesign(state: PBLLearnerState, template: PBLLearnerState): boolean {
  const milestones = new Set(template.milestones.map((m) => m.id));
  const tasks = new Map(
    template.milestones.flatMap((m) => m.microtasks.map((task) => [task.id, m.id] as const)),
  );
  function known({ milestoneId, microtaskId }: { milestoneId?: string; microtaskId?: string }) {
    if (microtaskId === undefined) return milestoneId === undefined || milestones.has(milestoneId);
    return (
      tasks.has(microtaskId) &&
      (milestoneId === undefined || tasks.get(microtaskId) === milestoneId)
    );
  }

  const handover = state.pendingHandover;
  return (
    state.milestones.length === template.milestones.length &&
    state.milestones.every((m, i) => {
      const expected = template.milestones[i];
      return (
        m.id === expected.id &&
        m.microtasks.length === expected.microtasks.length &&
        m.microtasks.every((task, j) => task.id === expected.microtasks[j].id)
      );
    }) &&
    state.submissions.every(known) &&
    state.evaluations.every(known) &&
    (!state.pendingTaskCompletion || known(state.pendingTaskCompletion)) &&
    (!handover ||
      (milestones.has(handover.completedMilestoneId) &&
        known({ milestoneId: handover.nextMilestoneId, microtaskId: handover.nextTaskId })))
  );
}

type Assessment = PBLLearnerState['proficiencyAssessment'];
type Completion = Pick<
  PBLLearnerMicrotaskState,
  'internalAssessment' | 'completionReason' | 'engagement'
>;

// Completion evidence is written once. A legacy record can fill in an absent
// field but cannot erase or rewrite one already attached to the task.
function losesCompletion(before: Completion, after: Completion | undefined): boolean {
  return (['internalAssessment', 'completionReason', 'engagement'] as const).some(
    (key) => before[key] !== undefined && !isEqual(before[key], after?.[key]),
  );
}

// Scores can fall, signals roll off and a self-report can restart the counters.
// The transition history is append-only, even across project resets.
function losesProficiency(before: Assessment, after: Assessment, fromEvent = false): boolean {
  if (!before) return false;
  if (!after || !isEqual(before.transitions, after.transitions.slice(0, before.transitions.length)))
    return true;
  const transition = after.transitions[before.transitions.length];
  if (transition)
    return transition.from !== before.tier || after.transitions.at(-1)?.to !== after.tier;
  if (before.tier !== after.tier) return true;

  // An explicit level starts a fresh signal history even if the tier is unchanged.
  const first = after.signals?.[0];
  const prior = before.signals?.[0];
  if (first?.kind === 'user_level_explicit') {
    // Browser scores and instructor updates come from different clocks.
    // Compare explicit reports with each other when both are available.
    if (prior?.kind !== first.kind) return !fromEvent && first.ts < before.lastUpdatedAt;
    if (first.ts !== prior.ts) return first.ts < prior.ts;
    // A new event can reaffirm the same level in the same millisecond.
    // A repeated snapshot alone is not evidence of a new directive.
    if (
      fromEvent &&
      after.source === 'self-report' &&
      before.source !== after.source &&
      first.ts === before.lastUpdatedAt
    )
      return false;
  }
  const added = after.dynamicSignalsSinceRetier - before.dynamicSignalsSinceRetier;
  if (added < 0 || after.turnsSinceRetier < before.turnsSinceRetier) return true;
  if (!added) return !isEqual({ ...before, turnsSinceRetier: after.turnsSinceRetier }, after);

  // Newer observations may come from a different clock. Compare the surviving
  // signal suffix, not timestamps or the direction of the score change.
  const retained = Math.max(0, after.signals.length - added);
  return (
    after.signals.length < before.signals.length ||
    !isEqual(
      before.signals.slice(before.signals.length - retained),
      after.signals.slice(0, retained),
    )
  );
}

function losesStatus(before: PBLLearnerState, { event, attachment }: PBLRuntimeEventRecordPayload) {
  if (event.kind !== 'status_changed' || event.entityType === 'ui_phase') return false;
  // Only deterministic status IDs carry a reset epoch. A late completion
  // from before a restart must not complete the new attempt.
  const epoch = /^(?:patch|norm):(\d+):/.exec(event.id)?.[1];
  if (epoch !== undefined && Number(epoch) < (before.runtimeResetEpoch ?? 0)) return true;
  if (event.entityType === 'project')
    return before.status === 'completed' && event.to !== 'completed';
  const previous =
    event.entityType === 'milestone'
      ? before.milestones.find((m) => m.id === event.entityId)
      : before.milestones.flatMap((m) => m.microtasks).find((t) => t.id === event.entityId);
  if (!previous) return false; // The fold reports unknown IDs as gaps.
  if (
    (previous.status === 'completed' || previous.status === 'skipped') &&
    previous.status !== event.to
  )
    return true;
  return (
    attachment?.kind === 'status' &&
    losesCompletion(
      previous,
      event.entityType === 'milestone' ? attachment.milestone : attachment.microtask,
    )
  );
}

// A full engagement log can evict a prefix. It cannot drop the latest
// observation while retaining earlier ones from the same window.
function losesEngagement(previous: PBLLearnerState, next: PBLLearnerState) {
  const events = new Map(next.engagementEvents.map((event) => [event.id, event]));
  let canEvict = next.engagementEvents.length === MAX_ENGAGEMENT_EVENTS;
  for (const event of previous.engagementEvents) {
    const current = events.get(event.id);
    if (canEvict && !current) continue;
    canEvict = false;
    if (!isEqual(event, current)) return true;
  }
  return false;
}

type Pending = PBLLearnerState['pendingTaskCompletion'];

// Re-evaluation emits a new staging event, even when the task and creation
// time are unchanged. Snapshots can only retain the decision or show its result.
function losesPending(
  pending: Pending,
  cleared: Pending,
  payload: PBLSnapshotRecordPayload | PBLRuntimeEventRecordPayload,
  scenario: boolean,
) {
  const decision = pending ?? cleared;
  if (!decision) return false;
  let completed: Completion | undefined;
  if (payload.kind === 'pbl_snapshot') {
    const next = payload.learnerState;
    if (next.pendingTaskCompletion?.microtaskId === decision.microtaskId)
      return !isEqual(pending, next.pendingTaskCompletion);
    completed = next.milestones
      .find((m) => m.id === decision.milestoneId)
      ?.microtasks.find((t) => t.id === decision.microtaskId && t.status === 'completed');
    if (!completed) return !!pending;
  } else {
    const { event, attachment } = payload;
    if (event.kind === 'task_completion_cleared')
      return !!pending && !!event.microtaskId && event.microtaskId !== pending.microtaskId;
    if (
      event.kind !== 'status_changed' ||
      event.entityType !== 'microtask' ||
      event.entityId !== decision.microtaskId ||
      event.to !== 'completed'
    )
      return false;
    completed = attachment?.kind === 'status' ? attachment.microtask : undefined;
  }
  // Scenario actions can advance a stage independently of a submission.
  if (scenario && completed?.completionReason && completed.completionReason !== decision.reason)
    return false;
  return (
    decision.assessment !== undefined &&
    losesCompletion(
      { internalAssessment: decision.assessment, completionReason: decision.reason },
      completed,
    )
  );
}

function losesHandover(previous: PBLLearnerState, after: PBLLearnerState['pendingHandover']) {
  const before = previous.pendingHandover;
  if (!before) return false;
  if (!after) return true;
  if (before.completedMilestoneId !== after.completedMilestoneId)
    return previous.milestones.some(
      (m) => m.id === after.nextMilestoneId && m.status === 'completed',
    );
  return (
    before.nextMilestoneId !== after.nextMilestoneId ||
    (before.nextTaskId !== undefined && before.nextTaskId !== after.nextTaskId) ||
    (before.consumed === true && !after.consumed)
  );
}

function losesProgress(previous: PBLLearnerState, next: PBLLearnerState): boolean {
  const threads = new Map(
    next.threads.map((t) => [t.agentId, new Map(t.messages.map((m) => [m.id, m]))]),
  );
  return (
    previous.threads.some((t) =>
      t.messages.some((m) => !isEqual(m, threads.get(t.agentId)?.get(m.id))),
    ) ||
    losesEngagement(previous, next) ||
    losesHandover(previous, next.pendingHandover) ||
    (previous.status === 'completed' && next.status !== 'completed') ||
    previous.milestones.some(
      (m, i) =>
        (m.status === 'completed' && next.milestones[i].status !== 'completed') ||
        losesCompletion(m, next.milestones[i]) ||
        m.microtasks.some((task, j) => {
          const replacement = next.milestones[i].microtasks[j];
          return (
            ((task.status === 'completed' || task.status === 'skipped') &&
              replacement.status !== task.status) ||
            losesCompletion(task, replacement)
          );
        }),
    ) ||
    !isEqual(previous.submissions, next.submissions.slice(0, previous.submissions.length)) ||
    !isEqual(previous.evaluations, next.evaluations.slice(0, previous.evaluations.length))
  );
}

function replay(
  project: PBLProjectV2,
  template: PBLLearnerState,
  records: RuntimeRecord[],
): StudyHistory {
  // Missing or malformed epoch markers would otherwise be silently skipped by the legacy fold.
  if (
    records.some(({ payload }) => {
      if (
        typeof payload !== 'object' ||
        !payload ||
        !('kind' in payload) ||
        payload.kind !== 'pbl_snapshot'
      )
        return false;
      return (
        !('epoch' in payload) ||
        typeof payload.epoch !== 'number' ||
        !Number.isSafeInteger(payload.epoch) ||
        payload.epoch < 0
      );
    })
  )
    return { source: 'conflict', reason: 'incomplete_history' };
  // A reset clears task progress, but retains the learner's proficiency.
  // Only conflicts scoped to an earlier attempt can be superseded.
  let conflict: { reason: ConflictReason; epoch?: number } | undefined;
  // Confirmation emits a clear before the completing status carries the assessment.
  let cleared: Pending;
  const { learnerState, diagnostics } = foldPBLRuntime({
    designTemplate: project,
    records,
    inspectRecord(previous, payload) {
      if (conflict && conflict.epoch === undefined) return;
      const priorEpoch = previous.runtimeResetEpoch ?? 0;
      const sameAttempt = payload.kind === 'pbl_runtime_event' || payload.epoch === priorEpoch;
      if (
        sameAttempt &&
        losesPending(previous.pendingTaskCompletion, cleared, payload, !!project.scenario)
      )
        conflict = { epoch: priorEpoch, reason: 'regressed_snapshot' };
      // A stale tab drains events before appending its snapshot. Checking only
      // the snapshot would compare two copies of the same overwritten value.
      if (payload.kind === 'pbl_runtime_event') {
        const { event, attachment } = payload;
        if (event.kind === 'project_reset' || event.kind === 'task_completion_staged')
          cleared = undefined;
        if (event.kind === 'task_completion_cleared' && previous.pendingTaskCompletion)
          cleared = previous.pendingTaskCompletion;
        if (
          event.kind === 'proficiency_updated' &&
          attachment?.kind === 'proficiency' &&
          losesProficiency(previous.proficiencyAssessment, attachment.assessment, true)
        ) {
          conflict = { reason: 'regressed_snapshot' };
        } else if (
          losesStatus(previous, payload) ||
          ((event.kind === 'handover_staged' || event.kind === 'handover_consumed') &&
            attachment?.kind === 'handover' &&
            losesHandover(previous, attachment.handover))
        ) {
          conflict = { epoch: priorEpoch, reason: 'regressed_snapshot' };
        }
        return;
      }
      const { epoch, learnerState: next } = payload;
      if (epoch !== priorEpoch) cleared = undefined;
      if ((next.runtimeResetEpoch ?? epoch) !== epoch) {
        conflict = { reason: 'incomplete_history' };
      } else if (losesProficiency(previous.proficiencyAssessment, next.proficiencyAssessment)) {
        conflict = { reason: 'regressed_snapshot' };
      } else if (!matchesDesign(next, template)) {
        conflict = { epoch, reason: 'design_mismatch' };
      } else if (epoch === priorEpoch && losesProgress(previous, next)) {
        conflict = { epoch, reason: 'regressed_snapshot' };
      }
    },
  });
  if (
    conflict &&
    (conflict.epoch === undefined || conflict.epoch === (learnerState.runtimeResetEpoch ?? 0))
  ) {
    return { source: 'conflict', reason: conflict.reason };
  }
  if (diagnostics.gaps.length > 0) return { source: 'conflict', reason: 'incomplete_history' };
  if (!matchesDesign(learnerState, template))
    return { source: 'conflict', reason: 'design_mismatch' };
  return {
    source: 'runtime',
    learnerState,
    sessionId: records[0].sessionId,
    lastSeq: records.reduce((last, r) => Math.max(last, r.seq), -1),
  };
}

// The browser could save a page before anyone visited it. Recognize that
// persisted shape from its own IDs, even if the author has since replaced the
// tasks. Only the first task may have been opened by normalization.
function isCover(state: PBLLearnerState) {
  if (
    !Array.isArray(state?.milestones) ||
    !state.milestones.length ||
    !Array.isArray(state.threads)
  )
    return false;
  const { milestones, threads, ...rest } = state;
  return (
    isEqual(rest, {
      uiPhase: 'hero',
      status: 'active',
      submissions: [],
      evaluations: [],
      engagementEvents: [],
    }) &&
    threads.every(
      (t) => typeof t?.agentId === 'string' && isEqual(t, { agentId: t.agentId, messages: [] }),
    ) &&
    milestones.every(
      (m, i) =>
        typeof m?.id === 'string' &&
        !!m.id.trim() &&
        Array.isArray(m.microtasks) &&
        m.microtasks.length > 0 &&
        isEqual(m, { id: m.id, status: i === 0 ? 'active' : 'locked', microtasks: m.microtasks }) &&
        m.microtasks.every(
          (task, j) =>
            typeof task?.id === 'string' &&
            !!task.id.trim() &&
            isEqual(task, {
              id: task.id,
              status: i === 0 && j === 0 && task.status === 'in_progress' ? 'in_progress' : 'todo',
            }),
        ),
    )
  );
}

function activationId(taskId: string) {
  return `norm:0:microtask:${taskId}:todo:in_progress`;
}

// Match the browser's complete system repair, including its attachment.
// A status with assessment or engagement evidence is not an automatic visit.
function isActivation(payload: PBLRuntimeEventRecordPayload, missingTask = false) {
  const { microtaskId, milestoneId, ts } = payload.event ?? {};
  if (
    typeof microtaskId !== 'string' ||
    !microtaskId.trim() ||
    typeof milestoneId !== 'string' ||
    !milestoneId.trim() ||
    typeof ts !== 'string' ||
    !ts.trim()
  )
    return false;
  const attachment = {
    kind: 'status',
    entityType: 'microtask',
    entityId: microtaskId,
    microtask: {},
  };
  return isEqual(payload, {
    kind: 'pbl_runtime_event',
    payloadVersion: 1,
    event: {
      id: activationId(microtaskId),
      kind: 'status_changed',
      actorType: 'system',
      entityType: 'microtask',
      entityId: microtaskId,
      from: 'todo',
      to: 'in_progress',
      microtaskId,
      milestoneId,
      ts,
    },
    ...(missingTask && payload.attachment === null
      ? { attachment: null, attachmentMissingReason: 'milestone_not_found' }
      : { attachment }),
  });
}

function firstTaskKey({ milestones }: Pick<PBLLearnerState, 'milestones'>) {
  const first = milestones[0];
  return JSON.stringify([first?.id, first?.microtasks[0]?.id]);
}

// A browser can save a cover before or after activating its first task.
// Verify the whole initial sequence, never a blank tail after real work.
function afterCover(project: PBLProjectV2, group: RuntimeRecord[]) {
  const records = group.sort((a, b) => a.seq - b.seq);
  // Reordering tasks can produce just an activation of the new first task,
  // without another snapshot. Older snapshots still prove their own starts.
  const firstTasks = new Set([firstTaskKey(project)]);
  const activations: PBLRuntimeEventRecordPayload['event'][] = [];
  const anchors = new Set<string>();
  let initial = false;
  let lastSnapshot = -1;
  let index = 0;
  for (; index < records.length; index++) {
    const payload = records[index].payload as
      | PBLRuntimeEventRecordPayload
      | PBLSnapshotRecordPayload;
    if (payload?.kind === 'pbl_runtime_event' && isActivation(payload)) {
      activations.push(payload.event);
      continue;
    }
    if (payload?.kind !== 'pbl_snapshot' || payload.payloadVersion !== 1 || payload.epoch !== 0)
      break;
    const { learnerState, reason, anchor } = payload;
    if (!isCover(learnerState)) break;
    if (reason === 'write_cutover' || reason === 'backfill') initial = true;
    else if (reason !== 'self_heal') break;
    firstTasks.add(firstTaskKey(learnerState));
    if (!isEqual(anchor, {})) {
      const id = activationId(learnerState.milestones[0].microtasks[0].id);
      if (!isEqual(anchor, { lastRuntimeEventId: id })) return records;
      anchors.add(id);
    }
    lastSnapshot = index;
  }
  if (!initial) {
    // A browser could write the automatic activation without a snapshot.
    // Recognize only a whole visit. Never remove events from a mixed history.
    const visitOnly = records.every(({ payload }) => {
      const entry = payload as PBLRuntimeEventRecordPayload;
      if (entry?.kind !== 'pbl_runtime_event') return false;
      const { milestoneId, microtaskId } = entry.event ?? {};
      const missing = !project.milestones.some((m) =>
        m.microtasks.some((t) => t.id === microtaskId),
      );
      return (
        (missing || firstTasks.has(JSON.stringify([milestoneId, microtaskId]))) &&
        isActivation(entry, missing)
      );
    });
    return visitOnly ? [] : records;
  }
  for (const event of activations) {
    if (!firstTasks.has(JSON.stringify([event.milestoneId, event.microtaskId]))) return records;
    // The browser deduplicates by event ID, which does not include the stage.
    anchors.delete(event.id);
  }
  if (anchors.size) return records;
  // If this browser later began work, its last full initial snapshot and
  // everything after it must still pass the usual design and regression checks.
  return index === records.length ? [] : records.slice(lastSnapshot);
}

function withWork(project: PBLProjectV2, records: RuntimeRecord[]) {
  return [...Map.groupBy(records, (r) => r.sessionId).values()].flatMap((group) =>
    afterCover(project, group),
  );
}

export function hasBrowserWork(project: PBLProjectV2, records: RuntimeRecord[]) {
  return withWork(project, records).length > 0;
}

export function hasEmbeddedWork(project: PBLProjectV2) {
  return !isCover(extractLearnerState(project));
}

/**
 * Read-only handoff. The caller supplies complete sessions and records from one
 * consistent read. A scene may belong to a different session after a learner
 * merge. Sequence numbers and reset epochs are meaningful only within a session.
 */
export function selectStudyHistory(input: StudyHistoryInput): StudyHistory {
  const { stageId, sceneId, learnerKey, project, boundSessionId, documentLearnerKey } = input;
  const eligible = new Set(
    input.sessions
      .filter(
        (s) =>
          s.kind === 'pbl' &&
          s.stageId === stageId &&
          s.learnerKey === learnerKey &&
          (boundSessionId === undefined || s.id === boundSessionId),
      )
      .map((s) => s.id),
  );
  const candidates = input.records.filter(
    (r) => eligible.has(r.sessionId) && r.sceneId === sceneId,
  );
  const records = boundSessionId === undefined ? withWork(project, candidates) : candidates;
  if (boundSessionId !== undefined && !records.length)
    return { source: 'conflict', reason: 'missing_binding' };
  if (records.some((r) => r.sessionId !== records[0].sessionId)) {
    return { source: 'conflict', reason: 'multiple_sessions' };
  }

  const template = extractLearnerState(stripToDesignTemplate(project));
  const embedded = extractLearnerState(project);
  const hasProgress = !isCover(embedded);
  if (!records.length) {
    if (!hasProgress || (documentLearnerKey !== undefined && documentLearnerKey !== learnerKey)) {
      return { source: 'new', learnerState: template };
    }
    if (documentLearnerKey === undefined)
      return { source: 'conflict', reason: 'unknown_document_owner' };
    if (!matchesDesign(embedded, template))
      return { source: 'conflict', reason: 'design_mismatch' };
    return { source: 'document', learnerState: embedded };
  }

  let result: StudyHistory;
  try {
    result = replay(project, template, records);
  } catch (error) {
    // Runtime envelopes predate payload validation. Never replace unreadable work with a blank study.
    if (!(error instanceof TypeError)) throw error;
    return { source: 'conflict', reason: 'incomplete_history' };
  }
  if (
    result.source === 'runtime' &&
    !boundSessionId &&
    hasProgress &&
    documentLearnerKey === learnerKey
  ) {
    const fields = new Set([
      ...Object.keys(embedded),
      ...Object.keys(result.learnerState),
    ] as (keyof PBLLearnerState)[]);
    const differences = [...fields].filter(
      (key) => !isEqual(embedded[key], result.learnerState[key]),
    );
    if (differences.length) return { source: 'conflict', reason: 'document_mismatch', differences };
  }
  return result;
}
