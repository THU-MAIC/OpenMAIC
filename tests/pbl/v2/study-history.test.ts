import { describe, expect, it } from 'vitest';
import type { RuntimeRecord, RuntimeSession } from '@openmaic/dsl';

import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { MAX_ENGAGEMENT_EVENTS, recordEvent } from '@/lib/pbl/v2/operations/kernel/engagement';
import {
  advanceMicrotask,
  normalizeProjectRuntime,
  resetProjectProgress,
  startMicrotask,
} from '@/lib/pbl/v2/operations/kernel/progress';
import { explicitAssessment } from '@/lib/pbl/v2/operations/kernel/proficiency';
import {
  applyProficiencyDirective,
  tickTurnOnProject,
  trackSubmissionScore,
} from '@/lib/pbl/v2/operations/runtime/dynamic-signals';
import { addEvaluation } from '@/lib/pbl/v2/operations/runtime/evaluation';
import { addSubmission } from '@/lib/pbl/v2/operations/runtime/submission';
import { setPendingTaskCompletion } from '@/lib/pbl/v2/operations/kernel/task-completion';
import { extractLearnerState, stripToDesignTemplate } from '@/lib/pbl/v2/runtime/learner-state';
import {
  enrichPBLRuntimeEvent,
  pblSnapshotRecordPayload,
} from '@/lib/pbl/v2/runtime/record-payloads';
import {
  hasBrowserWork,
  selectStudyHistory,
  type StudyHistoryInput,
} from '@/lib/pbl/v2/runtime/study-history';
import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';

const timestamp = '2026-01-01T00:00:00.000Z';
const session: RuntimeSession = {
  id: 'one',
  learnerKey: 'student',
  stageId: 'course',
  kind: 'pbl',
  runtimeDslVersion: 'test',
  status: 'active',
  createdAt: timestamp,
  updatedAt: timestamp,
};

function legacyProject() {
  const content = legacyPBLSceneFixture.content;
  if (content.type !== 'pbl') throw new Error('Expected PBL scene');
  const resolved = resolvePBLContent(content);
  if (resolved.kind !== 'legacy') throw new Error('Expected legacy config');
  return upgradeLegacyPBLConfigToProjectV2(resolved.projectConfig);
}

const design = stripToDesignTemplate(legacyProject());

function snapshot(project = legacyProject(), seq = 0, sessionId = 'one'): RuntimeRecord {
  return {
    sessionId,
    sceneId: 'scene',
    id: 'record-' + seq,
    createdAt: timestamp,
    seq,
    payload: pblSnapshotRecordPayload({
      learnerState: extractLearnerState(project),
      anchor: {},
      epoch: project.runtimeResetEpoch ?? 0,
      reason: 'self_heal',
    }),
  };
}

function select(overrides: Partial<StudyHistoryInput>) {
  return selectStudyHistory({
    stageId: 'course',
    learnerKey: 'student',
    sceneId: 'scene',
    project: design,
    sessions: [session],
    records: [],
    ...overrides,
  });
}

describe('read-only project study history', () => {
  it('finds a scene in the second session after a claim, independent of other scenes and owners', () => {
    const sessions = [
      session,
      { ...session, id: 'two' },
      { ...session, id: 'someone', learnerKey: 'other' },
      { ...session, id: 'other-course', stageId: 'other' },
      { ...session, id: 'chat', kind: 'chat' },
    ];
    const records = [
      { ...snapshot(), sceneId: 'elsewhere' },
      snapshot(design, 42, 'someone'),
      snapshot(design, 5, 'other-course'),
      snapshot(design, 4, 'chat'),
      snapshot(legacyProject(), 2, 'two'),
      snapshot(design, 1, 'two'),
    ];
    const untouched = structuredClone({ sessions, records });
    expect(select({ sessions, records })).toMatchObject({
      source: 'runtime',
      sessionId: 'two',
      lastSeq: 2,
      learnerState: extractLearnerState(legacyProject()),
    });
    expect({ sessions, records }).toEqual(untouched);
  });

  it('recognizes a normalized cover without dropping a binding or thread summary', () => {
    const project = structuredClone(design);
    normalizeProjectRuntime(project);
    const cover = snapshot(project);
    const records = [
      { ...cover, payload: { ...(cover.payload as object), reason: 'write_cutover' } },
    ];
    expect(select({ project, records })).toMatchObject({ source: 'new' });
    expect(select({ project, records, boundSessionId: 'one' })).toMatchObject({
      source: 'runtime',
    });
    project.threads[0].earlierSummary = 'Prior discussion';
    expect(select({ project, records, documentLearnerKey: session.learnerKey })).toMatchObject({
      source: 'document',
    });
    const sessions = [session, { ...session, id: 'two' }];
    const damaged = {
      ...cover,
      payload: {
        ...(cover.payload as object),
        reason: 'write_cutover',
        anchor: { lastRuntimeEventId: 'missing' },
      },
    };
    expect(
      select({ sessions, records: [damaged, snapshot(legacyProject(), 0, 'two')] }),
    ).toMatchObject({ reason: 'multiple_sessions' });
  });

  it('ignores a visit without a snapshot only before binding, even after task replacement', () => {
    const opened = structuredClone(design);
    normalizeProjectRuntime(opened);
    const event = opened.runtimeEvents![0];
    const visit = { ...snapshot(), payload: enrichPBLRuntimeEvent(opened, event) };
    const edited = structuredClone(design);
    edited.milestones[0].microtasks[0].id = 'replacement';
    const stale = { ...snapshot(edited, 1), payload: enrichPBLRuntimeEvent(edited, event) };

    expect(select({ records: [visit] })).toMatchObject({ source: 'new' });
    expect(select({ records: [visit], boundSessionId: 'one' })).toMatchObject({
      source: 'runtime',
    });
    for (const records of [[visit], [stale]]) {
      expect(select({ project: edited, records })).toEqual({
        source: 'new',
        learnerState: extractLearnerState(edited),
      });
      expect(select({ project: edited, records, boundSessionId: 'one' })).toMatchObject({
        reason: 'incomplete_history',
      });
    }
    expect(hasBrowserWork(design, [stale])).toBe(true);
    const tasks = edited.milestones[0].microtasks;
    tasks.push(opened.milestones[0].microtasks[0]);
    expect(hasBrowserWork(edited, [visit])).toBe(true);
  });

  it('ignores repeated obsolete activations only when they account for the entire visit', () => {
    const visits = ['first-draft', 'second-draft'].map((id, index) => {
      const old = structuredClone(design);
      old.milestones[0].microtasks[0].id = id;
      normalizeProjectRuntime(old);
      const payload = enrichPBLRuntimeEvent(design, old.runtimeEvents![0]);
      return { ...snapshot(old, index + 1), payload };
    });
    expect(select({ records: visits })).toMatchObject({ source: 'new' });
    expect(select({ records: [snapshot(), ...visits] })).toMatchObject({
      reason: 'incomplete_history',
    });
  });

  it('keeps work in the document, another session, or the activation history itself', () => {
    const opened = structuredClone(design);
    normalizeProjectRuntime(opened);
    const event = opened.runtimeEvents![0];
    const visit = { ...snapshot(), payload: enrichPBLRuntimeEvent(opened, event) };
    const project = legacyProject();
    expect(select({ project, records: [visit], documentLearnerKey: session.learnerKey })).toEqual({
      source: 'document',
      learnerState: extractLearnerState(project),
    });
    const sessions = [session, { ...session, id: 'two' }];
    expect(select({ sessions, records: [visit, snapshot(project, 0, 'two')] })).toMatchObject({
      source: 'runtime',
      sessionId: 'two',
      learnerState: extractLearnerState(project),
    });
    expect(select({ records: [visit, snapshot(project, 1)] })).toMatchObject({
      source: 'runtime',
      learnerState: extractLearnerState(project),
    });
    const task = opened.milestones[0].microtasks[0];
    advanceMicrotask(opened, task.id, 'finished', { performance: 'independent' });
    expect(
      hasBrowserWork(design, [{ ...visit, payload: enrichPBLRuntimeEvent(opened, event) }]),
    ).toBe(true);
  });

  it('recognizes a new first task even when the browser only wrote its activation', () => {
    const old = structuredClone(design);
    const tasks = old.milestones[0].microtasks;
    tasks.unshift({ ...tasks[0], id: 'previous-first' });
    const opened = structuredClone(design);
    normalizeProjectRuntime(opened);
    const event = opened.runtimeEvents![0];
    const cover = snapshot(old);
    const initial = { ...cover, payload: { ...(cover.payload as object), reason: 'backfill' } };
    const activation = { ...snapshot(opened, 1), payload: enrichPBLRuntimeEvent(opened, event) };
    expect(select({ records: [activation, initial] })).toMatchObject({ source: 'new' });

    // Conversely, opening a non-first task is not a visit to the cover.
    const sessions = [session, { ...session, id: 'two' }];
    const records = [initial, activation, snapshot(legacyProject(), 0, 'two')];
    expect(select({ project: old, sessions, records })).toMatchObject({
      reason: 'multiple_sessions',
    });
  });

  it('resolves a reused activation ID after the first milestone is renamed', () => {
    const old = structuredClone(design);
    old.milestones[0].id = 'previous-stage';
    normalizeProjectRuntime(old);
    const event = old.runtimeEvents![0];
    const opened = structuredClone(design);
    normalizeProjectRuntime(opened);
    const records = [
      { ...snapshot(old), payload: enrichPBLRuntimeEvent(old, event) },
      ...[old, opened].map((project, i) => ({
        ...snapshot(project, i + 1),
        payload: pblSnapshotRecordPayload({
          learnerState: extractLearnerState(project),
          epoch: 0,
          reason: i ? 'self_heal' : 'write_cutover',
          anchor: { lastRuntimeEventId: event.id },
        }),
      })),
    ];
    expect(select({ records })).toMatchObject({ source: 'new' });
    expect(select({ records: records.slice(1) })).toMatchObject({ source: 'conflict' });
  });

  it('never ranks competing sessions by tail or reset generation and rechecks a binding', () => {
    const sessions = [
      session,
      { ...session, id: 'two' },
      { ...session, id: 'foreign', learnerKey: 'foreign' },
    ];
    const records = [
      snapshot(resetProjectProgress(legacyProject()), 58),
      snapshot(legacyProject(), 0, 'two'),
      snapshot(design, 1, 'foreign'),
    ];
    expect(select({ sessions, records })).toEqual({
      source: 'conflict',
      reason: 'multiple_sessions',
    });
    expect(select({ sessions, records, boundSessionId: 'two' })).toMatchObject({
      source: 'runtime',
      sessionId: 'two',
      lastSeq: 0,
    });
    for (const boundSessionId of ['missing', 'foreign']) {
      expect(select({ sessions, records, boundSessionId })).toEqual({
        source: 'conflict',
        reason: 'missing_binding',
      });
    }
  });

  it('preserves an owned legacy document without fabricating missing grades or writing it back', () => {
    const before = structuredClone(legacyPBLSceneFixture);
    const project = legacyProject();
    const result = select({ project, documentLearnerKey: session.learnerKey });
    expect(result).toEqual({ source: 'document', learnerState: extractLearnerState(project) });
    expect(legacyPBLSceneFixture).toEqual(before);
    expect(project.evaluations).toEqual([]);
    expect(select({ project })).toEqual({ source: 'conflict', reason: 'unknown_document_owner' });
    expect(select({ project, documentLearnerKey: 'author' })).toEqual({
      source: 'new',
      learnerState: extractLearnerState(design),
    });
    expect(select({})).toEqual({ source: 'new', learnerState: extractLearnerState(design) });
  });

  it('compares both sources without returning text, grades or conflicting personal content', () => {
    const project = legacyProject();
    const task = project.milestones[1].microtasks[0];
    const microtaskId = task.id;
    const milestoneId = project.milestones[1].id;
    addSubmission(project, { microtaskId, kind: 'text', content: 'private' });
    addEvaluation(project, { kind: 'task', microtaskId, feedback: 'private', score: 70 });
    project.pendingTaskCompletion = {
      microtaskId,
      milestoneId,
      reason: 'ready',
      createdAt: timestamp,
    };
    project.pendingHandover = {
      completedMilestoneId: project.milestones[0].id,
      completedMilestoneTitle: 'one',
      nextMilestoneId: milestoneId,
      nextMilestoneTitle: 'two',
      consumed: true,
    };
    const input = { project, documentLearnerKey: 'student', records: [snapshot(project)] };
    expect(select(input)).toMatchObject({
      source: 'runtime',
      learnerState: extractLearnerState(project),
    });
    project.evaluations[0].score = 90;
    project.submissions[0].content = 'revised';
    project.pendingTaskCompletion = undefined;
    project.pendingHandover.consumed = false;
    task.status = 'completed';
    expect(select(input)).toEqual({
      source: 'conflict',
      reason: 'document_mismatch',
      differences: expect.arrayContaining([
        'milestones',
        'submissions',
        'evaluations',
        'pendingTaskCompletion',
        'pendingHandover',
      ]),
    });
    expect(JSON.stringify(select(input))).not.toContain('private');
  });

  it('flags a regressing same-generation snapshot but honors resets, including out-of-order input', () => {
    const records = [snapshot(), snapshot(design, 1)];
    expect(select({ records })).toEqual({ source: 'conflict', reason: 'regressed_snapshot' });
    const reset = resetProjectProgress(legacyProject());
    const resetRecord = {
      ...snapshot(design, 2),
      payload: reset.runtimeEvents!.find((e) => e.kind === 'project_reset')!,
    };
    const result = select({ records: [snapshot(legacyProject(), 3), resetRecord, ...records] });
    expect(result).toMatchObject({
      source: 'runtime',
      learnerState: { runtimeResetEpoch: 1, status: 'active', threads: [{ messages: [] }] },
    });
  });

  it('does not replace a conversation or an outstanding confirmation with a stale snapshot', () => {
    const project = legacyProject();
    const snapshotBefore = snapshot(project);
    project.threads[0].messages = [];
    expect(select({ records: [snapshotBefore, snapshot(project, 1)] })).toEqual({
      source: 'conflict',
      reason: 'regressed_snapshot',
    });
    project.pendingTaskCompletion = {
      milestoneId: project.milestones[1].id,
      microtaskId: project.milestones[1].microtasks[0].id,
      reason: 'ready',
      createdAt: timestamp,
    };
    const pending = snapshot(project);
    project.pendingTaskCompletion = undefined;
    expect(select({ records: [pending, snapshot(project, 1)] })).toEqual({
      source: 'conflict',
      reason: 'regressed_snapshot',
    });
    project.milestones[1].microtasks[0].status = 'completed';
    expect(select({ records: [pending, snapshot(project, 1)] })).toMatchObject({
      source: 'runtime',
    });
  });

  it('requires a new staging event to replace a pending assessment and its evidence', () => {
    const project = structuredClone(design);
    const milestone = project.milestones[0];
    const task = milestone.microtasks[0];
    const stage = (value: string, seq: number) => {
      setPendingTaskCompletion(project, {
        milestoneId: milestone.id,
        microtaskId: task.id,
        reason: value,
        assessment: { performance: value },
        evidence: { path: 'submission_passed', note: value },
      });
      return {
        ...snapshot(project, seq),
        payload: enrichPBLRuntimeEvent(project, project.runtimeEvents!.at(-1)!),
      };
    };
    const first = stage('first', 0);
    const stale = snapshot(project, 3);
    const latest = stage('revised', 1);
    const pending = snapshot(project, 2);
    const records = [first, latest, pending];
    expect(select({ records })).toMatchObject({
      source: 'runtime',
      learnerState: { pendingTaskCompletion: project.pendingTaskCompletion },
    });
    const incomplete = structuredClone(project);
    delete incomplete.pendingTaskCompletion!.assessment;
    const rewritten = structuredClone(project);
    rewritten.pendingTaskCompletion!.assessment = { performance: 'old' };
    const noEvidence = structuredClone(project);
    delete noEvidence.pendingTaskCompletion!.evidence;
    for (const old of [
      stale,
      snapshot(incomplete, 3),
      snapshot(rewritten, 3),
      snapshot(noEvidence, 3),
    ]) {
      expect(select({ records: [first, latest, old] })).toEqual({
        source: 'conflict',
        reason: 'regressed_snapshot',
      });
    }
    const confirmation = project.pendingTaskCompletion!;
    advanceMicrotask(project, task.id, confirmation.reason, confirmation.assessment!);
    expect(select({ records: [...records, snapshot(project, 3)] })).toMatchObject({
      source: 'runtime',
    });
    delete task.internalAssessment;
    expect(select({ records: [...records, snapshot(project, 3)] })).toMatchObject({
      reason: 'regressed_snapshot',
    });
  });

  it('carries the staged assessment through the clear and completion records', () => {
    const project = structuredClone(design);
    const milestone = project.milestones[0];
    const task = milestone.microtasks[0];
    const decision = setPendingTaskCompletion(project, {
      milestoneId: milestone.id,
      microtaskId: task.id,
      reason: 'passed',
      assessment: { performance: 'revised' },
    });
    const pending = snapshot(project);
    const start = project.runtimeEvents!.length;
    advanceMicrotask(project, task.id, decision.reason, decision.assessment!);
    const [clear, complete] = project.runtimeEvents!.slice(start);
    const record = (event: typeof clear, seq: number) => ({
      ...snapshot(project, seq),
      payload: enrichPBLRuntimeEvent(project, event),
    });
    const other = record({ ...clear, microtaskId: 'other-task' }, 1);
    expect(select({ records: [pending, other] })).toMatchObject({ reason: 'regressed_snapshot' });
    const records = [pending, record(clear, 1)];
    expect(select({ records })).toMatchObject({ source: 'runtime' });
    expect(select({ records: [...records, { ...pending, seq: 2 }] })).toMatchObject({
      reason: 'regressed_snapshot',
    });
    expect(
      select({ records: [...records, record(complete, 2), snapshot(project, 3)] }),
    ).toMatchObject({
      source: 'runtime',
    });
    task.completionReason = 'old decision';
    expect(select({ records: [...records, record(complete, 2)] })).toMatchObject({
      reason: 'regressed_snapshot',
    });
    delete task.internalAssessment;
    delete task.completionReason;
    for (const last of [record(complete, 2), snapshot(project, 2)]) {
      expect(select({ records: [...records, last] })).toEqual({
        source: 'conflict',
        reason: 'regressed_snapshot',
      });
    }
    const reset = resetProjectProgress(project);
    expect(select({ records: [...records, snapshot(reset, 2)] })).toMatchObject({
      source: 'runtime',
    });
  });

  it('allows a scenario action to advance independently of a pending submission', () => {
    const project = structuredClone(design);
    project.scenario = { setting: 'A garden', characters: [] };
    const milestone = project.milestones[0];
    milestone.scenarioStage = 'prep';
    const task = milestone.microtasks[0];
    setPendingTaskCompletion(project, {
      milestoneId: milestone.id,
      microtaskId: task.id,
      reason: 'passed',
      assessment: { performance: 'good' },
    });
    const pending = snapshot(project);
    const start = project.runtimeEvents!.length;
    advanceMicrotask(project, task.id, 'entered_scenario', {});
    const events = project.runtimeEvents!.slice(start).map((event, index) => ({
      ...snapshot(project, index + 1),
      payload: enrichPBLRuntimeEvent(project, event),
    }));
    const records = [pending, ...events, snapshot(project, events.length + 1)];
    expect(select({ records, project: stripToDesignTemplate(project) })).toMatchObject({
      source: 'runtime',
    });
    expect(select({ records })).toMatchObject({ reason: 'regressed_snapshot' });
  });

  it.each(['internalAssessment', 'completionReason', 'engagement'] as const)(
    'preserves task %s through snapshots and late status events until reset',
    (field) => {
      const project = structuredClone(design);
      const task = project.milestones[0].microtasks[0];
      expect(
        advanceMicrotask(project, task.id, 'finished', { performance: 'independent' }).ok,
      ).toBe(true);
      const before = snapshot(project);
      const stale = structuredClone(project);
      delete stale.milestones[0].microtasks[0][field];
      const completed = stale.runtimeEvents!.find(
        (e) => e.kind === 'status_changed' && e.entityId === task.id && e.to === 'completed',
      )!;
      const late = { ...snapshot(stale, 1), payload: enrichPBLRuntimeEvent(stale, completed) };
      for (const records of [
        [before, snapshot(stale, 1)],
        [before, late, snapshot(stale, 2)],
      ]) {
        expect(select({ records })).toEqual({ source: 'conflict', reason: 'regressed_snapshot' });
        expect(
          select({ records: [...records, snapshot(resetProjectProgress(project), 3)] }),
        ).toMatchObject({ source: 'runtime', learnerState: { runtimeResetEpoch: 1 } });
      }
    },
  );

  it('allows a first assessment but refuses edits to recorded task or milestone evidence', () => {
    const project = legacyProject();
    const milestone = project.milestones[0];
    const task = milestone.microtasks[0];
    const unassessed = snapshot(project);
    milestone.internalAssessment = { performance: 'independent' };
    task.internalAssessment = { problems: 'iteration' };
    expect(select({ records: [unassessed, snapshot(project, 1)] })).toMatchObject({
      source: 'runtime',
    });
    const before = snapshot(project);
    for (const target of [task, milestone]) {
      const saved = target.internalAssessment;
      target.internalAssessment = { performance: 'changed' };
      expect(select({ records: [before, snapshot(project, 1)] })).toEqual({
        source: 'conflict',
        reason: 'regressed_snapshot',
      });
      target.internalAssessment = saved;
    }
  });

  it('protects proficiency through late events and project resets, including a reset snapshot', () => {
    const project = structuredClone(design);
    project.proficiencyAssessment = explicitAssessment('beginner', 'self-report');
    const stale = structuredClone(project);
    applyProficiencyDirective(project, { kind: 'absolute', tier: 'advanced' });
    applyProficiencyDirective(stale, { kind: 'absolute', tier: 'intermediate' });
    const before = snapshot(project);
    const late = {
      ...snapshot(stale, 1),
      payload: enrichPBLRuntimeEvent(
        stale,
        stale.runtimeEvents!.find((e) => e.kind === 'proficiency_updated')!,
      ),
    };
    const reset = resetProjectProgress(project);
    const resetEvent = {
      ...snapshot(reset, 3),
      payload: reset.runtimeEvents!.find((e) => e.kind === 'project_reset')!,
    };
    for (const records of [
      [before, snapshot(design, 1)],
      [before, snapshot(stale, 1)],
      [before, late, snapshot(stale, 2)],
      [before, snapshot(design, 1), resetEvent],
      [before, snapshot(resetProjectProgress(design), 1)],
    ]) {
      expect(select({ records })).toEqual({ source: 'conflict', reason: 'regressed_snapshot' });
    }
    expect(select({ records: [before, resetEvent, snapshot(reset, 4)] })).toMatchObject({
      source: 'runtime',
      learnerState: { proficiencyAssessment: project.proficiencyAssessment },
    });
  });

  it('accepts forward proficiency updates, including a lower tier, rolling signals and self-report', () => {
    const project = structuredClone(design);
    project.proficiencyAssessment = explicitAssessment('advanced', 'self-report');
    const records = [snapshot(project)];
    applyProficiencyDirective(project, { kind: 'absolute', tier: 'beginner' });
    records.push(snapshot(project, 1));
    tickTurnOnProject(project);
    records.push(snapshot(project, 2));
    for (let i = 0; i < 51; i++) {
      trackSubmissionScore(project, 15);
      records.push(snapshot(project, records.length));
    }
    expect(project.proficiencyAssessment.signals).toHaveLength(50);
    const stale = records.at(-2)!;
    expect(select({ records: [...records, { ...stale, seq: records.length }] })).toMatchObject({
      source: 'conflict',
      reason: 'regressed_snapshot',
    });
    applyProficiencyDirective(project, { kind: 'absolute', tier: 'beginner' });
    records.push(snapshot(project, records.length));
    expect(select({ records })).toMatchObject({
      source: 'runtime',
      learnerState: { proficiencyAssessment: project.proficiencyAssessment },
    });
  });

  it('does not reopen completed tasks or import a late completion into a new attempt', () => {
    const project = structuredClone(design);
    const task = project.milestones[0].microtasks[0];
    startMicrotask(project, task.id);
    advanceMicrotask(project, task.id, 'finished', { performance: 'independent' });
    const changes = project.runtimeEvents!.filter(
      (event) => event.kind === 'status_changed' && event.entityId === task.id,
    );
    const late = (index: number) => ({
      ...snapshot(project, 1),
      payload: enrichPBLRuntimeEvent(project, changes[index]),
    });
    for (const records of [
      [snapshot(project), late(0)],
      [snapshot(resetProjectProgress(project)), late(1), snapshot(project, 2)],
    ]) {
      expect(select({ records })).toEqual({ source: 'conflict', reason: 'regressed_snapshot' });
    }
  });

  it('preserves messages by thread and only evicts the oldest engagement evidence', () => {
    const project = legacyProject();
    const before = snapshot(project);
    project.threads[0].messages[0].content = 'different answer';
    expect(select({ records: [before, snapshot(project, 1)] })).toMatchObject({
      reason: 'regressed_snapshot',
    });
    const rolling = structuredClone(design);
    for (let i = 0; i < MAX_ENGAGEMENT_EVENTS; i++) recordEvent(rolling, 'learner_turn');
    const older = snapshot(rolling);
    recordEvent(rolling, 'learner_turn');
    expect(select({ records: [older, snapshot(rolling, 1)] })).toMatchObject({ source: 'runtime' });
    expect(select({ records: [snapshot(rolling), { ...older, seq: 1 }] })).toMatchObject({
      reason: 'regressed_snapshot',
    });
  });

  it('compares successive self-reports independently of the browser clock', () => {
    const project = structuredClone(design);
    const report = (ts: string) => {
      const assessment = explicitAssessment('intermediate', 'self-report');
      assessment.lastUpdatedAt = assessment.signals[0].ts = ts;
      return assessment;
    };
    project.proficiencyAssessment = report(timestamp);
    trackSubmissionScore(project, 90);
    project.proficiencyAssessment.lastUpdatedAt = '2026-01-01T00:00:05.000Z';
    const before = snapshot(project);
    project.proficiencyAssessment = report('2026-01-01T00:00:03.000Z');
    expect(select({ records: [before, snapshot(project, 1)] })).toMatchObject({
      source: 'runtime',
    });
    project.proficiencyAssessment = report(timestamp);
    expect(select({ records: [before, snapshot(project, 1)] })).toMatchObject({
      reason: 'regressed_snapshot',
    });
  });

  it('blocks an obsolete task identity before normalization can silently drop it', () => {
    const project = structuredClone(design);
    project.milestones[0].microtasks[0].id = 'new-task';
    expect(select({ project, records: [snapshot()] })).toEqual({
      source: 'conflict',
      reason: 'design_mismatch',
    });
    const stale = legacyProject();
    addSubmission(stale, { microtaskId: 'missing', kind: 'text', content: 'orphan' });
    expect(select({ records: [snapshot(stale)] })).toEqual({
      source: 'conflict',
      reason: 'design_mismatch',
    });
  });

  it('does not reopen a consumed handover from a stale copy of the same card', () => {
    const project = legacyProject();
    project.pendingHandover = {
      completedMilestoneId: project.milestones[0].id,
      completedMilestoneTitle: 'one',
      nextMilestoneId: project.milestones[1].id,
      nextMilestoneTitle: 'two',
      consumed: true,
    };
    const consumed = snapshot(project);
    project.pendingHandover.consumed = false;
    expect(select({ records: [consumed, snapshot(project, 1)] })).toEqual({
      source: 'conflict',
      reason: 'regressed_snapshot',
    });
    const stale = enrichPBLRuntimeEvent(project, {
      kind: 'handover_staged',
      id: 'old-card',
      ts: timestamp,
      actorType: 'system',
      completedMilestoneId: project.pendingHandover.completedMilestoneId,
      nextMilestoneId: project.pendingHandover.nextMilestoneId,
    });
    expect(
      select({
        records: [consumed, { ...snapshot(project, 1), payload: stale }, snapshot(project, 2)],
      }),
    ).toMatchObject({ reason: 'regressed_snapshot' });
    project.pendingHandover.consumed = true;
    expect(select({ records: [snapshot(legacyProject()), snapshot(project, 1)] })).toMatchObject({
      source: 'runtime',
    });
  });

  it('does not turn unreadable payloads or unresolvable attachment gaps into fresh studies', () => {
    for (const payload of [
      null,
      { kind: 'pbl_snapshot', learnerState: extractLearnerState(legacyProject()), anchor: {} },
      {
        kind: 'pbl_snapshot',
        learnerState: { ...extractLearnerState(design), runtimeResetEpoch: 2 },
        epoch: 0,
        anchor: {},
      },
      { kind: 'pbl_snapshot', learnerState: {}, epoch: 0 },
      {
        id: 'event',
        kind: 'submission_created',
        submissionId: 'lost',
        actorType: 'user',
        ts: timestamp,
      },
    ]) {
      expect(select({ records: [{ ...snapshot(), payload }] })).toMatchObject({
        source: 'conflict',
        reason: 'incomplete_history',
      });
    }
  });

  it('preserves the role-play transcript and an unconsumed handoff', () => {
    const project = legacyProject();
    project.scenario = {
      setting: 'A garden',
      characters: [{ id: 'guide', name: 'Guide', persona: 'Guide' }],
    };
    project.threads.push({
      agentId: 'actor',
      messages: [
        { id: 'msg', roleType: 'simulator', characterId: 'guide', content: 'Hello', ts: timestamp },
      ],
    });
    project.pendingHandover = {
      completedMilestoneId: project.milestones[0].id,
      completedMilestoneTitle: 'one',
      nextMilestoneId: project.milestones[1].id,
      nextMilestoneTitle: 'two',
    };
    expect(
      select({ project: stripToDesignTemplate(project), records: [snapshot(project)] }),
    ).toEqual({
      source: 'runtime',
      sessionId: 'one',
      lastSeq: 0,
      learnerState: extractLearnerState(project),
    });
  });
});
