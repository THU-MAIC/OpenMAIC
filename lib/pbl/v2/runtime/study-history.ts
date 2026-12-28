import type { RuntimeRecord, RuntimeSession } from '@openmaic/dsl';
import { isEqual } from 'lodash';

import type { PBLProjectV2 } from '../types';
import { foldPBLRuntime } from './fold';
import { extractLearnerState, stripToDesignTemplate, type PBLLearnerState } from './learner-state';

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

// A stale browser can append a self-heal snapshot even after a task is done.
// Only a reset can remove submitted work, assessments or terminal tasks.
function losesProgress(previous: PBLLearnerState, next: PBLLearnerState): boolean {
  const messages = new Set(next.threads.flatMap((t) => t.messages.map((m) => m.id)));
  return (
    previous.threads.some((t) => t.messages.some((m) => !messages.has(m.id))) ||
    (previous.pendingHandover !== undefined &&
      (!next.pendingHandover ||
        (previous.pendingHandover.consumed === true &&
          previous.pendingHandover.completedMilestoneId ===
            next.pendingHandover.completedMilestoneId &&
          !next.pendingHandover.consumed))) ||
    (previous.pendingTaskCompletion !== undefined &&
      previous.pendingTaskCompletion.microtaskId !== next.pendingTaskCompletion?.microtaskId &&
      !next.milestones.some((m) =>
        m.microtasks.some(
          (t) => t.id === previous.pendingTaskCompletion?.microtaskId && t.status === 'completed',
        ),
      )) ||
    (previous.status === 'completed' && next.status !== 'completed') ||
    previous.milestones.some(
      (m, i) =>
        (m.status === 'completed' && next.milestones[i].status !== 'completed') ||
        m.microtasks.some(
          (task, j) =>
            (task.status === 'completed' || task.status === 'skipped') &&
            next.milestones[i].microtasks[j].status !== task.status,
        ),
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
  let conflict: { epoch: number; reason: ConflictReason } | undefined;
  const { learnerState, diagnostics } = foldPBLRuntime({
    designTemplate: project,
    records,
    inspectSnapshot(previous, { epoch, learnerState: next }) {
      if ((next.runtimeResetEpoch ?? epoch) !== epoch) {
        conflict = { epoch, reason: 'incomplete_history' };
      } else if (!matchesDesign(next, template)) {
        conflict = { epoch, reason: 'design_mismatch' };
      } else if (epoch === (previous.runtimeResetEpoch ?? 0) && losesProgress(previous, next)) {
        conflict = { epoch, reason: 'regressed_snapshot' };
      }
    },
  });
  if (
    conflict &&
    (conflict.reason === 'incomplete_history' ||
      conflict.epoch === (learnerState.runtimeResetEpoch ?? 0))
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
  const records = input.records.filter((r) => eligible.has(r.sessionId) && r.sceneId === sceneId);
  if (boundSessionId !== undefined && !records.length)
    return { source: 'conflict', reason: 'missing_binding' };
  if (records.some((r) => r.sessionId !== records[0].sessionId)) {
    return { source: 'conflict', reason: 'multiple_sessions' };
  }

  const template = extractLearnerState(stripToDesignTemplate(project));
  const embedded = extractLearnerState(project);
  const hasProgress = !isEqual(embedded, template);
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
