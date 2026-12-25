import 'server-only';

import { setTimeout as delay } from 'node:timers/promises';
import type { Queryable } from '@openmaic/storage/document/pg';
import { currentMicrotask, hasStartedProject } from '@/lib/pbl/v2/operations/kernel/progress';
import { withOwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn } from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { SandboxError } from '@/lib/sandbox/errors';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { authorizeProjectCourse, authorizeStudyWorker } from '@/lib/server/pbl-v3/study-access';
import type { PblStudy } from '@/runtime/contract';
import type { OperationFrame, StreamItem } from '@/runtime/server/handler';
import {
  canStoreStudyText,
  getGuidedRevision,
  getGuidedStudy,
  GuidedStudyConflict,
  isGuidedScene,
  openGuidedStudyIn,
  previewGuidedStudy,
  saveGuidedStudyIn,
  type GuidedStudy,
} from './store';
import {
  allowedGuidedActions,
  needsInitialOpener,
  prepareTeaching,
  teachingPhase,
  type GuidedAction,
} from './teaching';
import { currentDraft, pendingWork, studyWork, wakeTeaching } from './worker';

const missing = () => new SandboxError('PBL_NOT_FOUND', 404, 'Project study unavailable.');

async function studyDatabase(): Promise<Queryable> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  return pool as unknown as Queryable;
}

export async function guidedOverview(principal: OwnerPrincipal, courseId: string, sceneId: string) {
  const db = await studyDatabase();
  const authorId = await authorizeProjectCourse(db, principal, courseId);
  const entry = await previewGuidedStudy(db, principal.ownerId, authorId, courseId, sceneId);
  if (!entry) return;
  const { project, id } = entry;
  return {
    hero: {
      title: project.title,
      description: project.description,
      instructorName: project.roles.find((r) => r.type === 'instructor')?.name ?? 'Instructor',
      milestoneCount: project.milestones.length,
      taskCount: project.milestones.reduce((sum, m) => sum + m.microtasks.length, 0),
      gains: project.gains,
      learningObjective: project.learningObjective,
    },
    started: hasStartedProject(project),
    studyId: id,
    reportAvailable: project.evaluations.some((e) => e.kind === 'final'),
    companions: false,
    journey: project.scenario ? 'rolePlay' : 'guidedProject',
  };
}

export async function tryOpenGuided(
  principal: OwnerPrincipal,
  courseId: string,
  sceneId: string,
  key: string,
) {
  const { ownerId } = principal;
  const db = await studyDatabase();
  await authorizeProjectCourse(db, principal, courseId);
  if (!(await isGuidedScene(db, courseId, sceneId))) return;
  return withOwnerTransaction({ source: 'request', ownerId, principal }, async (tx) => {
    const receipt = await acceptCommandIn(
      tx,
      { type: 'pbl_study', action: 'open', request: { courseId, sceneId }, key },
      async () => {
        const opened = await openGuidedStudyIn(tx, courseId, sceneId);
        if (!opened) throw missing();
        return opened;
      },
    );
    await authorizeProjectCourse(tx.db, principal, courseId);
    if (receipt.duplicate && !(await getGuidedRevision(tx.db, ownerId, receipt.id)))
      throw missing();
    return receipt;
  });
}

export async function readGuided(principal: OwnerPrincipal, id: string) {
  const db = await studyDatabase();
  const study = await getGuidedStudy(db, principal.ownerId, id);
  if (study) await authorizeProjectCourse(db, principal, study.courseId);
  return study;
}

function interruptedOpener(study: GuidedStudy) {
  return study.seq === 1 && needsInitialOpener(study.project);
}

export async function actOnGuided(
  principal: OwnerPrincipal,
  id: string,
  key: string,
  revision: number,
  action: GuidedAction | { action: 'resume' },
) {
  if (!canStoreStudyText(action))
    throw new SandboxError('INVALID_REQUEST', 400, 'The input contains unsupported text.');
  const { ownerId } = principal;
  return withOwnerTransaction({ source: 'request', ownerId, principal }, async (tx) => {
    const receipt = await acceptCommandIn(
      tx,
      { type: 'pbl_study', action: action.action, key, target: id, request: { revision, action } },
      async () => {
        const study = await getGuidedStudy(tx.db, ownerId, id, true);
        if (!study) throw missing();
        await authorizeProjectCourse(tx.db, principal, study.courseId);
        if (study.seq !== revision) throw new GuidedStudyConflict();
        const work = studyWork(study);
        if (work?.status === 'pending')
          throw new SandboxError('PBL_BUSY', 409, 'Teaching is still in progress.');
        const resume = work?.status === 'failed' || interruptedOpener(study);
        if (resume && action.action !== 'resume' && action.action !== 'reset')
          throw new GuidedStudyConflict();
        if (action.action === 'resume' && !resume) throw new GuidedStudyConflict();
        const result =
          action.action === 'resume'
            ? work
              ? { project: study.project, next: work.step }
              : prepareTeaching(study.project, { action: 'launch' })
            : prepareTeaching(study.project, action);
        if (result.next) {
          // A worker cannot borrow the request's transient credentials.
          await authorizeStudyWorker(tx.db, ownerId, study.courseId);
          tx.afterCommit(() => wakeTeaching(ownerId, id));
        }
        return saveGuidedStudyIn(tx, {
          ...study,
          project: result.project,
          work: pendingWork(result.next),
        });
      },
    );
    if (receipt.duplicate) {
      const current = await getGuidedStudy(tx.db, ownerId, id);
      if (!current) throw missing();
      await authorizeProjectCourse(tx.db, principal, current.courseId);
    }
    return receipt;
  });
}

export function guidedSnapshot(study: GuidedStudy): PblStudy {
  const { project, id, seq } = study;
  const current = currentMicrotask(project);
  const work = studyWork(study);
  const retryable = work?.status === 'failed' || interruptedOpener(study);
  const actions = retryable ? ['resume', 'reset'] : work ? [] : allowedGuidedActions(project);
  const milestoneIndex = Math.max(
    0,
    project.milestones.findIndex((m) => m.id === current?.milestone.id),
  );
  const stageIndex = Math.max(
    0,
    current?.milestone.microtasks.findIndex((t) => t.id === current.microtask.id) ?? 0,
  );
  const rolePlay = current?.milestone.scenarioStage === 'roleplay';
  // The client renders the current work, never private notes or tool traces.
  const visible = structuredClone(project);
  delete visible.runtimeEvents;
  for (const m of visible.milestones) {
    delete m.internalAssessment;
    for (const task of m.microtasks) delete task.internalAssessment;
  }
  if (visible.pendingTaskCompletion) delete visible.pendingTaskCompletion.assessment;
  for (const thread of visible.threads) {
    delete thread.earlierSummary;
    for (const message of thread.messages) delete message.toolCalls;
  }
  return {
    seq,
    view: {
      id,
      revision: seq,
      title: project.title,
      actions,
      busy: work?.status === 'pending',
      reportAvailable: project.evaluations.some((e) => e.kind === 'final'),
      state: {
        status: project.status,
        position: { milestoneIndex, stageIndex, milestoneId: current?.milestone.id ?? null },
      },
      stage: { kind: project.scenario ? 'rolePlay' : 'guidedProject' },
      role: rolePlay ? 'simulator' : 'instructor',
      messages: [],
      questions: [],
      decisions: [],
      guided: {
        project: { ...visible },
        currentTaskId: current?.microtask.id,
        phase: work ? teachingPhase(work.step) : undefined,
        retryable,
      },
    },
  };
}

type Frame = OperationFrame<'streamPblStudyEvents'>;

/** Reattach to the latest committed progress. Live text is disposable and
 * never a source of truth for a write, including on a different listener. */
export async function* guidedFrames(
  principal: OwnerPrincipal,
  initial: GuidedStudy,
  signal: AbortSignal,
): AsyncGenerator<StreamItem<Frame>> {
  let study = initial;
  let sent = -1;
  let lastDraft = -1;
  const db = await studyDatabase();
  while (!signal.aborted) {
    if (sent !== study.seq) {
      sent = study.seq;
      lastDraft = -1;
      yield { frame: { type: 'snapshot', ...guidedSnapshot(study) }, cursor: sent };
    }
    const busy = studyWork(study)?.status === 'pending';
    const draft = busy ? currentDraft(study) : undefined;
    if (draft && draft.version !== lastDraft) {
      lastDraft = draft.version;
      yield {
        frame: {
          type: 'observed',
          draft: { revision: sent, text: draft.text, speaker: draft.speaker },
        },
      };
    }
    try {
      await delay(busy ? 250 : 3000, undefined, { signal });
      const seq = await getGuidedRevision(db, principal.ownerId, study.id);
      if (!seq) return;
      if (seq !== sent) {
        const next = await readGuided(principal, study.id);
        if (!next) return;
        study = next;
      } else if (busy) await authorizeProjectCourse(db, principal, study.courseId);
    } catch (error) {
      if (signal.aborted || error instanceof SandboxError || error instanceof GuidedStudyConflict)
        return;
      throw error;
    }
  }
}
