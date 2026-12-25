import 'server-only';

import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { withOwnerTransaction } from '@/lib/persistence/owner-transaction';
import { authorizeStudyWorker } from '@/lib/server/pbl-v3/study-access';
import { SandboxError } from '@/lib/sandbox/errors';
import {
  canStoreStudyText,
  getGuidedStudy,
  saveGuidedStudyIn,
  listPendingGuidedStudies,
  type GuidedStudy,
} from './store';
import { runTeachingStep, type TeachingStep, type TeachingResult } from './teaching';

interface Work {
  status: 'pending' | 'failed';
  step: TeachingStep;
  until?: number;
}

export function pendingWork(step?: TeachingStep): Work | undefined {
  return step && { status: 'pending', step };
}

export function studyWork(study: GuidedStudy) {
  return study.work as Work | undefined;
}

interface Draft {
  revision: number;
  version: number;
  text: string;
  speaker?: 'narration' | 'character';
}

const drafts = new Map<string, Draft>();
export function currentDraft(study: GuidedStudy) {
  const draft = drafts.get(study.id);
  return draft?.revision === study.seq ? draft : undefined;
}

const stepTimeout = 5 * 60_000;

/** The claimed revision fences late results. No connection or transaction
 * stays open during a model call. A crash leaves the accepted step recoverable. */
export async function continueTeaching(ownerId: string, id: string) {
  const actor = { source: 'background', ownerId } as const;
  for (;;) {
    const claimed = await withOwnerTransaction(actor, async (tx) => {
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
      return { current, step: work.step };
    });
    if (!claimed) return;
    const { current, step } = claimed;
    let result: TeachingResult | undefined;
    const draft: Draft = { revision: current.seq, version: 0, text: '' };
    drafts.set(id, draft);
    try {
      result = await runTeachingStep(current.project, step, {
        workspaceId: ownerId,
        signal: AbortSignal.timeout(stepTimeout),
        onEvent(event) {
          if (event.type === 'token') draft.text += event.delta;
          else if (event.type === 'reset_draft') draft.text = '';
          else if (event.type === 'sim_phase') draft.speaker = event.phase;
          else return;
          draft.version++;
        },
      });
      if (!canStoreStudyText(result)) result = undefined;
    } catch {
      // A model failure is explicit. Retrying resumes only this step, never
      // another submission, another advance, or a previously committed score.
      result = undefined;
    } finally {
      if (drafts.get(id) === draft) drafts.delete(id);
    }
    const more = await withOwnerTransaction(actor, async (tx) => {
      const latest = await getGuidedStudy(tx.db, ownerId, id, true);
      if (!latest || latest.seq !== current.seq) return false;
      try {
        await authorizeStudyWorker(tx.db, ownerId, latest.courseId);
      } catch (error) {
        if (!(error instanceof SandboxError)) throw error;
        result = undefined;
      }
      await saveGuidedStudyIn(tx, {
        ...latest,
        project: result?.project ?? latest.project,
        work: result ? pendingWork(result.next) : { status: 'failed', step },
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

export async function recoverTeaching() {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const next = await listPendingGuidedStudies(pool, 8);
  await Promise.all(next.map(({ ownerId, id }) => wakeTeaching(ownerId, id)));
}

/** Normal commands wake the worker after commit. This pass covers lost wakes
 * and expired attempts, including when all clients have disconnected. */
export function startGuidedRecovery() {
  if (!process.env.DATABASE_URL) return;
  let pending: Promise<void> | undefined;
  const pass = () => {
    pending ??= recoverTeaching()
      .catch(() => {
        console.warn('[project-study] Pending work scan unavailable.');
      })
      .finally(() => {
        pending = undefined;
      });
  };
  const timer = setInterval(pass, 30_000);
  timer.unref();
  pass();
  return {
    async stop() {
      clearInterval(timer);
    },
  };
}
