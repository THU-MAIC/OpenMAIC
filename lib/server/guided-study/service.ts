import 'server-only';

import { setTimeout as delay } from 'node:timers/promises';
import { DocumentNotFoundError } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';
import { currentMicrotask, hasStartedProject } from '@/lib/pbl/v2/operations/kernel/progress';
import { summarizeQuizAttempts } from '@/lib/pbl/v2/operations/runtime/quiz-signals';
import { latestSubmissionForMicrotask } from '@/lib/pbl/v2/operations/runtime/submission';
import { withOwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn, findAcceptedCommand } from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { SandboxError } from '@/lib/sandbox/errors';
import { readCourseSnapshot } from '@/lib/server/courses/read';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { authorizeProjectCourse, authorizeStudyWorker } from '@/lib/server/pbl-v3/study-access';
import { readQuizAttempts } from '@/lib/server/quizzes/store';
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
import { inspectSubmissionFile, retainSubmissionFile, releaseSubmissionFiles } from './attachments';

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
  const character = project.scenario?.characters?.[0];
  return {
    hero: {
      title: project.title,
      description: project.description,
      instructorName: project.roles.find((r) => r.type === 'instructor')?.name ?? 'Instructor',
      milestoneCount: project.milestones.length,
      taskCount: project.milestones.reduce((sum, m) => sum + m.microtasks.length, 0),
      gains: project.gains,
      learningObjective: project.learningObjective,
      scenario: character && {
        characterName: character.name,
        roleplayCount: project.milestones.filter((m) => m.scenarioStage === 'roleplay').length,
      },
    },
    started: hasStartedProject(project) || needsInitialOpener(project),
    studyId: id,
    // The final review is in the learner snapshot. There is no separate report endpoint for this study.
    reportAvailable: false,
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

/** Only the first greeting uses prior quizzes. Its retry reuses the saved assessment. */
async function priorQuizzes(db: Queryable, principal: OwnerPrincipal, study: GuidedStudy) {
  if (hasStartedProject(study.project)) return [];
  try {
    const { scenes } = await readCourseSnapshot(db, principal, study.courseId);
    const index = scenes.findIndex((scene) => scene.id === study.sceneId);
    if (index <= 0) return [];
    const quizzes = scenes.slice(0, index).filter((scene) => scene.type === 'quiz');
    if (!quizzes.length) return [];
    const attempts = await readQuizAttempts(db, principal, study.courseId, { inTransaction: true });
    return summarizeQuizAttempts(quizzes, new Map(attempts.map((a) => [a.sceneId, a])));
  } catch (error) {
    if (error instanceof DocumentNotFoundError) throw missing();
    throw error;
  }
}

export async function actOnGuided(
  principal: OwnerPrincipal,
  id: string,
  key: string,
  revision: number,
  action: (GuidedAction & { materialId?: string }) | { action: 'resume' },
) {
  if (!canStoreStudyText(action))
    throw new SandboxError('INVALID_REQUEST', 400, 'The input contains unsupported text.');
  const { ownerId } = principal;
  const request = {
    type: 'pbl_study',
    action: action.action,
    key,
    target: id,
    request: { revision, action },
  };
  // A replay must still return its receipt after a reset has released the original.
  const file =
    action.action === 'submit' &&
    (action.fileAssetId !== undefined || action.materialId !== undefined) &&
    !(await findAcceptedCommand(await studyDatabase(), ownerId, request))
      ? await inspectSubmissionFile(ownerId, action)
      : undefined;
  return withOwnerTransaction({ source: 'request', ownerId, principal }, async (tx) => {
    const receipt = await acceptCommandIn(tx, request, async () => {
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
      // Keep the original request for replay, but store only the retained file.
      let command: GuidedAction = action.action === 'resume' ? { action: 'launch' } : action;
      if (action.action === 'submit' && file) {
        const { materialId: _, ...submission } = action;
        command = {
          ...submission,
          fileAssetId: file.id,
          mimeType: file.mimeType,
          filename: file.filename,
        };
      }
      const result =
        action.action === 'resume' && work
          ? { project: study.project, next: work.step }
          : prepareTeaching(
              study.project,
              command,
              command.action === 'launch' ? await priorQuizzes(tx.db, principal, study) : [],
            );
      if (result.next) {
        // A worker cannot borrow the request's transient credentials.
        await authorizeStudyWorker(tx.db, ownerId, study.courseId);
        tx.afterCommit(() => wakeTeaching(ownerId, id));
      }
      if (file) await retainSubmissionFile(tx, study.id, file);
      if (action.action === 'reset') await releaseSubmissionFiles(tx, study.id);
      return saveGuidedStudyIn(tx, {
        ...study,
        project: result.project,
        work: pendingWork(result.next),
      });
    });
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
  const review = current && latestSubmissionForMicrotask(project, current.microtask.id)?.review;
  const needsCaption =
    review &&
    typeof review === 'object' &&
    'failureCode' in review &&
    review.failureCode === 'IMAGE_NEEDS_CAPTION';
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
  delete visible.proficiencyAssessment;
  delete visible.pendingOpenTaskPriorQuizResults;
  // The report reads the stage synthesis quality. Other events can include
  // the instructor's private observations and tool arguments.
  visible.engagementEvents = visible.engagementEvents
    .filter((event) => event.kind === 'stage_synthesis_check')
    .map((event) => ({ ...event, payload: { quality: event.payload?.quality } }));
  for (const m of visible.milestones) {
    delete m.internalAssessment;
    for (const task of m.microtasks) {
      delete task.internalAssessment;
      if (task.engagement) {
        delete task.engagement.errorSignatures;
        delete task.engagement.struggles;
      }
    }
  }
  if (visible.pendingTaskCompletion) {
    delete visible.pendingTaskCompletion.assessment;
    delete visible.pendingTaskCompletion.evidence;
  }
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
      reportAvailable: false,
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
        failureCode: work ? work.failureCode : needsCaption ? 'IMAGE_NEEDS_CAPTION' : undefined,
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
          draft: {
            revision: sent,
            text: draft.text,
            speaker: draft.speaker,
            previous: draft.previous,
          },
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
