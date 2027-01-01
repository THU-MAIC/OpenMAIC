import 'server-only';
import { isStudyWorker } from '@/lib/server/runtime/study-work';
import { subscribeAgentEventWakeup } from '@/lib/server/agent-runtime/event-notify-bus';

import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { runFailureCode } from '@/lib/server/generation/run/failure-code';
import { ERROR_CODES, type ErrorCode } from '@/runtime/contract/schema/error-codes';
import { authorizeStudyWorker } from '@/lib/server/pbl-v3/study-access';
import { withServiceCaller } from '@/lib/server/service-calls/scope';
import { SandboxError } from '@/lib/sandbox/errors';
import {
  canStoreStudyText,
  getGuidedStudy,
  saveGuidedStudyIn,
  listPendingGuidedStudies,
  type GuidedStudy,
} from './store';
import { runTeachingStep, type TeachingStep, type TeachingResult } from './teaching';
import { releaseDeletedStudyFiles } from './attachments';

interface Work {
  status: 'pending' | 'failed';
  step: TeachingStep;
  until?: number;
  failureCode?: ErrorCode;
}

export function pendingWork(step?: TeachingStep): Work | undefined {
  return step && { status: 'pending', step };
}

export function studyWork(study: GuidedStudy) {
  return study.work as Work | undefined;
}

type Speaker = 'narration' | 'character';
interface Draft {
  revision: number;
  version: number;
  text: string;
  speaker?: Speaker;
  previous?: { speaker: Speaker; text: string };
}

const drafts = new Map<string, Draft>();
export function currentDraft(study: GuidedStudy) {
  const draft = drafts.get(study.id);
  return draft?.revision === study.seq ? draft : undefined;
}

const stepTimeout = 5 * 60_000;

function teachingStepId(step: TeachingStep) {
  switch (step.kind) {
    case 'instructor':
    case 'simulator':
      // Each message starts a new turn, even on the same task.
      return `${step.kind}:${step.phase}:${step.messageId ?? step.microtaskId}`;
    case 'eval-task':
      return `eval-task:${step.submissionId}`;
    case 'eval-milestone':
      return `eval-milestone:${step.milestoneId}`;
    case 'eval-final':
      return step.kind;
  }
}

/** The claimed revision fences late results. No connection or transaction
 * stays open during a model call. A crash leaves the accepted step recoverable. */
export async function continueTeaching(storedOwnerId: string, id: string) {
  // Sign-in can move the study before a claim or while a model is answering.
  const write = <T>(body: (tx: OwnerTransaction) => Promise<T>) =>
    withOwnerTransaction({ source: 'background', ownerId: storedOwnerId }, body, {
      followClaims: true,
    });
  for (;;) {
    const claimed = await write(async (tx) => {
      const { ownerId } = tx.actor;
      const study = await getGuidedStudy(tx.db, ownerId, id, true);
      const work = study && studyWork(study);
      if (!study || work?.status !== 'pending' || (work.until ?? 0) > Date.now()) return;
      try {
        await authorizeStudyWorker(tx.db, ownerId, study.courseId);
      } catch (error) {
        if (!(error instanceof SandboxError)) throw error;
        await saveGuidedStudyIn(tx, { ...study, work: { status: 'failed', step: work.step } });
        return;
      }
      const current = await saveGuidedStudyIn(tx, {
        ...study,
        work: { ...work, until: Date.now() + stepTimeout + 30_000 },
      });
      return { current, step: work.step, ownerId };
    });
    if (!claimed) return;
    const { current, step, ownerId } = claimed;
    let result: TeachingResult | undefined;
    let failureCode: ErrorCode | undefined;
    const draft: Draft = { revision: current.seq, version: 0, text: '' };
    drafts.set(id, draft);
    try {
      // A recovered claim may run without a request or under another caller.
      const stepId = teachingStepId(step);
      // Restarting keeps the study and task IDs but starts a new set of steps.
      const epoch = current.project.runtimeResetEpoch;
      const caller = {
        ownerId,
        courseId: current.courseId,
        pbl: {
          studyId: current.id,
          stepId: epoch ? `restart:${epoch}:${stepId}` : stepId,
          attemptId: String(current.seq),
        },
      };
      result = await withServiceCaller(caller, () =>
        runTeachingStep(current.project, step, {
          workspaceId: ownerId,
          signal: AbortSignal.timeout(stepTimeout),
          onEvent(event) {
            if (event.type === 'token') draft.text += event.delta;
            else if (event.type === 'reset_draft') draft.text = '';
            else if (event.type === 'sim_phase') {
              if (draft.speaker && draft.text) {
                draft.previous = { speaker: draft.speaker, text: draft.text };
              }
              draft.speaker = event.phase;
              draft.text = '';
            } else if (
              draft.speaker === 'narration' &&
              event.type === 'project_patch' &&
              event.patch.kind === 'message' &&
              event.patch.message.roleType === 'system'
            ) {
              // Opening narration arrives as finished paragraphs, without tokens.
              draft.text = [draft.text, event.patch.message.content].filter(Boolean).join('\n\n');
            } else return;
            draft.version++;
          },
        }),
      );
      if (!canStoreStudyText(result)) result = undefined;
    } catch (error) {
      // A model failure is explicit. Retrying resumes only this step, never
      // another submission, another advance, or a previously committed score.
      result = undefined;
      const code = runFailureCode(error).errorCode as ErrorCode;
      if (ERROR_CODES[code] === 'copy') failureCode = code;
    } finally {
      if (drafts.get(id) === draft) drafts.delete(id);
    }
    const more = await write(async (tx) => {
      const { ownerId } = tx.actor;
      const latest = await getGuidedStudy(tx.db, ownerId, id, true);
      if (!latest || latest.seq !== current.seq) return false;
      try {
        await authorizeStudyWorker(tx.db, ownerId, latest.courseId);
      } catch (error) {
        if (!(error instanceof SandboxError)) throw error;
        result = undefined;
        failureCode = undefined;
      }
      await saveGuidedStudyIn(tx, {
        ...latest,
        project: result?.project ?? latest.project,
        work: result ? pendingWork(result.next) : { status: 'failed', step, failureCode },
      });
      return !!result?.next;
    });
    if (!more) return;
  }
}

export function wakeTeaching(ownerId: string, id: string) {
  return continueTeaching(ownerId, id).catch(() => {
    console.warn(
      '[project-study] Could not finish a teaching step. Recovery will check its claim.',
    );
  });
}

const MAX_CONCURRENT_STUDIES = 8;

export async function recoverTeaching(limit = MAX_CONCURRENT_STUDIES, launch = wakeTeaching) {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const next = await listPendingGuidedStudies(pool, limit);
  await Promise.all(next.map(({ ownerId, id }) => launch(ownerId, id)));
  await releaseDeletedStudyFiles(pool);
}

/** Normal commands wake the worker after commit. This pass covers lost wakes
 * and expired attempts, including when all clients have disconnected. */
export function startGuidedRecovery(run = wakeTeaching) {
  if (!process.env.DATABASE_URL) return;
  let pending: Promise<void> | undefined;
  let requested = false;
  let stopped = false;
  const running = new Set<string>();
  const pass = () => {
    if (stopped) return;
    const available = MAX_CONCURRENT_STUDIES - running.size;
    if (pending || !available) {
      requested = true;
      return;
    }
    requested = false;
    // Only serialize scans. Each study claims its own revision before calling the model.
    pending = recoverTeaching(available, async (ownerId, id) => {
      if (stopped || running.has(id)) return;
      running.add(id);
      if (running.size === MAX_CONCURRENT_STUDIES) requested = true;
      void run(ownerId, id).finally(() => {
        running.delete(id);
        if (requested) pass();
      });
    })
      .catch(() => {
        console.warn('[project-study] Pending work scan unavailable.');
      })
      .finally(() => {
        pending = undefined;
        if (requested) pass();
      });
  };
  const unsubscribe = isStudyWorker()
    ? subscribeAgentEventWakeup({ kind: 'guided-teaching' }, pass)
    : undefined;
  const timer = setInterval(pass, 30_000);
  timer.unref();
  pass();
  return {
    async stop() {
      stopped = true;
      requested = false;
      unsubscribe?.();
      clearInterval(timer);
    },
  };
}
