import 'server-only';
import type { EvaluationResult } from '@/lib/pbl/v3/domain/orchestration/types';
import { createHash } from 'node:crypto';
import { sandboxConflict, SandboxError } from '@/lib/sandbox/errors';
import type { InstalledProject } from './catalog';
import type { SandboxService } from '@/lib/server/sandbox/service';
import type { LearningStore, Study } from './store';

/** One submission can be checked in several ways. It cannot fix a failed code-only check. */
export function submissionFor(
  project: InstalledProject,
  milestone: string,
  last?: EvaluationResult,
) {
  const checks = project.evaluations[milestone]?.cases.filter((c) => c.submissionFile) ?? [];
  const path = checks[0]?.submissionFile;
  if (!path) return;
  const failed = last?.publicDiagnostics?.caseResults?.filter((c) => !c.passed);
  if (
    last &&
    (last.status !== 'failed' ||
      last.failureKind !== 'assertion' ||
      !failed?.length ||
      !failed.every((item) => checks.some((c) => c.id === item.id)))
  )
    return;
  const hints = project.definition.milestones.find((m) => m.id === milestone)!.publicTestFeedback;
  const hint = [...new Set((failed ?? checks).map((c) => hints[c.id]))].join(' ').slice(0, 1000);
  return { path, hint };
}

export async function readSubmissionHash(
  service: Pick<SandboxService, 'readText'>,
  environmentId: string,
  path: string,
  signal?: AbortSignal,
) {
  try {
    const text = await service.readText(environmentId, path, signal);
    // An incomplete write is not a new submission. The course owns the content checks.
    try {
      JSON.parse(text);
    } catch {
      return;
    }
    return createHash('sha256').update(text).digest('hex');
  } catch (error) {
    if (!(error instanceof SandboxError && error.code === 'SANDBOX_FILE_NOT_FOUND')) throw error;
  }
}

/** File operations invalidate the current verdict before a possibly ambiguous write.
 * Its immutable receipt and milestone attempt ID survive, even in older classrooms. */
export async function lastImplementationTest(store: LearningStore, row: Study) {
  const progress = row.state.milestones[row.state.position.milestoneIndex];
  const saved = row.state.collected[row.state.position.milestoneId!]?.tests;
  if (saved) return saved;
  const id = progress?.evaluationIds.at(-1);
  if (!id) return null;
  const receipt = await store.pool.query<{ result: EvaluationResult }>(
    `SELECT event->'evaluation' AS result FROM pbl_v3_events
      WHERE study_id=$1 AND event->>'type'='evaluation.recorded'
        AND event->'evaluation'->>'id'=$2 LIMIT 1`,
    [row.id, id],
  );
  return receipt.rows[0]?.result ?? null;
}

export function testedVersion(
  row: Study,
  result: EvaluationResult,
  fingerprint: string | undefined,
) {
  if (!fingerprint) return 'unavailable';
  const code = row.state.collected[row.state.position.milestoneId!]?.code;
  return result.revision.id === fingerprint &&
    code?.workspaceRevisionId === fingerprint &&
    code.id === result.codeArtifactId
    ? 'current'
    : 'changed';
}

/** Only the learner’s explicit repair action or retry authorizes this turn. */
export const REPAIR_INPUT =
  'The learner requested help repairing this recorded formal test failure. Read the public diagnostics and current source, repair the affected code, then tell the learner what changed and invite them to run the formal tests again.';

export function staleRepair() {
  return sandboxConflict('The failed test or its saved code changed.', 'PBL_REPAIR_STALE');
}

export async function repairInputs(store: LearningStore, row: Study, evaluationId?: string) {
  // A later learner question has its own run status. Only the last terminal frame
  // for this repair (including its retries) can authorize sending a replacement input.
  const result = await store.pool.query<{
    latest: string | null;
    dispatched: boolean;
    interruptedBeforeFollowup: boolean;
  }>(
    `SELECT
       (SELECT data->>'pblRepairEvaluationId' FROM agent_session_events WHERE session_id=s.id
        AND type='user_message' ORDER BY seq DESC LIMIT 1) AS latest,
       repair.seq IS NOT NULL AS dispatched,
       COALESCE((SELECT terminal.data->>'status' IN ('failed','cancelled')
         FROM agent_session_events terminal
         WHERE terminal.session_id=s.id AND terminal.type='session_end'
           AND terminal.seq>repair.seq AND terminal.seq<following.seq
         ORDER BY terminal.seq DESC LIMIT 1), false) AS "interruptedBeforeFollowup"
     FROM pbl_v3_roles r JOIN agent_sessions s ON r.session_id=s.id
     LEFT JOIN LATERAL (SELECT seq FROM agent_session_events WHERE session_id=s.id AND type='user_message'
       AND data->>'pblRepairEvaluationId'=$3 ORDER BY seq DESC LIMIT 1) repair ON true
     LEFT JOIN LATERAL (SELECT seq FROM agent_session_events WHERE session_id=s.id AND type='user_message'
       AND seq>repair.seq ORDER BY seq LIMIT 1) following ON true
     WHERE r.study_id=$1 AND r.role='coder' AND r.context_key=$2
       AND s.deleted_at IS NULL`,
    [row.id, row.state.position.milestoneId, evaluationId ?? null],
  );
  return result.rows[0];
}
