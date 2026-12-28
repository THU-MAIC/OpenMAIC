import { describe, expect, it } from 'vitest';
import type { RuntimeRecord, RuntimeSession } from '@openmaic/dsl';

import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { resetProjectProgress } from '@/lib/pbl/v2/operations/kernel/progress';
import { addEvaluation } from '@/lib/pbl/v2/operations/runtime/evaluation';
import { addSubmission } from '@/lib/pbl/v2/operations/runtime/submission';
import { extractLearnerState, stripToDesignTemplate } from '@/lib/pbl/v2/runtime/learner-state';
import { pblSnapshotRecordPayload } from '@/lib/pbl/v2/runtime/record-payloads';
import { selectStudyHistory, type StudyHistoryInput } from '@/lib/pbl/v2/runtime/study-history';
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
