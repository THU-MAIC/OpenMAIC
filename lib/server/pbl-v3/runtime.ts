import { studyExplainBoard } from './whiteboard';
import { readInterruptedReply } from './interrupted-reply';
import { pausedOpening, stopFourStageTurn, unfinishedFourStageOpening } from './opening-recovery';
import { applicationChoices } from '@/lib/pbl/v3/application-choices';
import { completedProjectFiles } from './completed-files';
import { recordLearningEvidence } from './evidence';
import {
  mentorQuizClosing,
  projectConversation,
  learningRunFailure,
  boundConversation,
  latestMessagePartIds,
} from './conversation';
import { executionFailureCode } from '@/lib/agent/runtime/request-failure';
import {
  readConversationHistory,
  readConversationSources,
  CONVERSATION_BYTES,
} from './conversation-history';
import 'server-only';
import { isTeachingLocale, responseLanguage } from './communication';
import type { QuizAttempt } from '@/lib/pbl/v3/domain/orchestration/types';
import { quizClosingText } from './ui-labels';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { projectEditAccess } from '@/lib/pbl/v3/edit-access';
import { learnerActions } from '@/lib/pbl/v3/learner-actions';
import { handoffEchoes, deduplicateHandoffs } from '@/lib/pbl/v3/conversation';
import type { ReplyDisplayCursor } from '@/lib/pbl/v3/conversation';
import { reviewQuestions } from './review-question';
import { createHash, randomUUID } from 'node:crypto';
import {
  checkpointFailure,
  checkpointIO,
  checkpointStep,
} from '@/lib/server/sandbox/checkpoint-errors';
import { CHECKPOINT_TIMEOUT_MS } from '@/lib/server/sandbox/checkpoint-policy';
import type { PoolClient } from 'pg';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { writeSessionGrant } from '@/lib/server/sandbox/store';
import { fenceOwnerWrite } from '@/lib/persistence/owner-merges';
import { hashRequest } from '@/lib/persistence/runtime-commands';
import { studyTransaction, type StudyAdmission } from './commands';
import { authorizeStudyWorker } from './study-access';
import { findStudyScene, type StudyScene } from './study-scene';
import { SandboxService } from '@/lib/server/sandbox/service';
import { SandboxError, sandboxConflict, sandboxInvalid } from '@/lib/sandbox/errors';
import { MAX_ASSESSMENT_SCRIPT_BYTES, MAX_COMMAND_BYTES } from '@/lib/sandbox/types';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { assertWorkspaceModelsAuthorized } from '@/lib/server/model-config/runtime';
import { milestoneOverview, stageStep } from '@/lib/pbl/v3/presentation';
import type { LearningView, TeachingTurnReference } from '@/lib/pbl/v3/types';
import {
  agentRoleSchema,
  isFourStageMilestone,
  type AgentRole,
} from '@/lib/pbl/v3/domain/project/project-schema';
import { currentStage, currentMilestone } from '@/lib/pbl/v3/domain/orchestration/state';
import * as transitions from '@/lib/pbl/v3/domain/orchestration/transition';
import { isCompleteQuizSubmission, judgeQuiz } from '@/lib/pbl/v3/domain/orchestration/quiz';
import { quizQuestions } from './quiz-feedback';
import {
  DECISION_RESPONSE_MAX_LENGTH,
  decisionResponseLabel,
  isDecisionResponseValid,
  isDecisionResponseWithinLimits,
  isDecisionResponseStorable,
} from '@/lib/pbl/v3/domain/orchestration/decisions';
import type { EngineTransition } from '@/lib/pbl/v3/domain/orchestration/events';
import { assertProjectSource, projectFiles } from './workspace-files';
import { assertLearningPlan } from './plan';
import {
  startBuild,
  collectBuild,
  executionCommand,
  executionSnapshot,
  FORMAL_TEST_TIMEOUT_MS,
} from './compilation';
import { evaluationCommand, evaluationFor, evaluationOutcome } from './evaluation';
import {
  lastImplementationTest,
  submissionFor,
  readSubmissionHash,
  testedVersion,
  repairInputs,
  staleRepair,
  REPAIR_INPUT,
} from './implementation-test';
import { installedProject } from './catalog';
import { LearningStore, type Study, type RoleBinding } from './store';
import { canViewProjectReport, isFinalProjectRecap } from './stage-progress';
import { assertArtifactExit, recordStageArtifact } from './stage-exit';
import { fourStageStudyProject } from './project-package';
import { planBaseline } from './stage-artifact';
import {
  learningWorkspaceId,
  withLearningWorkspaceAccess,
  type WorkspaceMutation,
} from '@/lib/server/sandbox/managed-workspace';
import {
  touchEnvironment,
  assertEnvironmentReady,
  environmentReleaseCommitted,
  recoveredProgress,
  renewPreparationLease,
} from './environment';

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
export function stageKey(row: Study) {
  return `${row.state.position.milestoneId}:${row.state.position.stageIndex}`;
}
export function projectFor(row: Study) {
  if (!row.project && row.project_reference?.assetId)
    throw sandboxConflict(
      'Pinned project resources have not been resolved. Reopen the learning session.',
    );
  const source =
    row.project ?? installedProject({ id: row.project_id, version: row.project_version });
  // The stored position belongs to the journey admitted at creation, including on restore.
  return row.state.journey === 'four-stage' ? fourStageStudyProject(source) : source;
}
export function stageFor(row: Study) {
  const project = projectFor(row).definition;
  return currentStage(project, row.state)!;
}
export function roleFor(row: Study): AgentRole | null {
  const stage = stageFor(row);
  if ('agent' in stage) return stage.agent;
  if (
    stage.kind === 'check' &&
    stage.checker === 'tests' &&
    row.state.collected[row.state.position.milestoneId!]?.remediation
  )
    return 'coder';
  return stage.kind === 'check' ? 'mentor' : null;
}
/** A decision is the only learner submission that can coexist with a teaching turn. */
async function teachingActivity(store: LearningStore, row: Study, exitTransaction?: PoolClient) {
  const { rows } = await (exitTransaction ?? store.pool).query<{
    session_id: string;
    role: AgentRole;
    stage_key: string;
    status: string;
    turn_seq: number | null;
    decision_input: boolean | null;
    repair_evaluation_id: string | null;
  }>(
    `SELECT r.session_id,r.role,r.stage_key,s.status,
            GREATEST(input.seq, (SELECT max(seq) FROM agent_session_events
                                 WHERE session_id=s.id AND seq>input.seq AND type='pbl_turn_retried')) AS turn_seq,
            input.data->>'pblRepairEvaluationId' AS repair_evaluation_id,
            ((input.data->>'pblOpening'='true' OR input.data ? 'pblCommandId')
              AND NOT input.data ? 'pblRepairEvaluationId') AS decision_input
       FROM pbl_v3_roles r JOIN agent_sessions s ON s.id=r.session_id
       LEFT JOIN LATERAL (SELECT seq,data FROM agent_session_events
                          WHERE s.status IN ('queued','running') AND session_id=s.id AND type='user_message'
                          ORDER BY seq DESC LIMIT 1) input ON true
       WHERE r.study_id=$1 AND s.owner_id=$2 AND s.deleted_at IS NULL
       ${exitTransaction ? 'ORDER BY s.id FOR UPDATE OF s' : "AND s.status IN ('queued','running')"}`,
    [row.id, row.owner_id],
  );
  // At exit, lock even idle roles: an independent worker may be recovering or claiming a turn.
  const active = rows.filter(({ status }) => status === 'queued' || status === 'running');
  const turn = active.length === 1 ? active[0] : undefined;
  const current = turn?.stage_key === stageKey(row) && turn.role === roleFor(row) ? turn : null;
  // Retrying the same learner input creates a new stoppable turn without a new user_message.
  const activeTurn =
    current?.turn_seq != null
      ? { sessionId: current.session_id, inputSeq: current.turn_seq }
      : null;
  const canSubmitDecisionDuringReply =
    !!current?.decision_input &&
    row.state.journey === 'four-stage' &&
    stageFor(row).kind === 'dialogue';
  // The first repair edit invalidates the verdict, but its remediation lasts until the next test.
  const remediation = row.state.collected[row.state.position.milestoneId ?? '']?.remediation;
  const repairingTest =
    !!current?.repair_evaluation_id &&
    remediation?.kind === 'implementation_repair' &&
    current.repair_evaluation_id === remediation.evaluationId;
  return { busy: active.length > 0, activeTurn, canSubmitDecisionDuringReply, repairingTest };
}

function teachingBusy() {
  return sandboxConflict(
    'Wait for the teaching response, or cancel it first.',
    'PBL_TEACHING_BUSY',
  );
}

/** Recheck under session row locks: a recovering worker may have requeued during workspace I/O. */
async function assertTeachingIdle(db: PoolClient, store: LearningStore, row: Study) {
  if ((await teachingActivity(store, row, db)).busy) throw teachingBusy();
}
export async function busy(store: LearningStore, row: Study) {
  const agents = await getAgentSessionStore();
  for (const role of await store.roles(row.id)) {
    const meta = await agents.getSession(role.session_id);
    if (meta && ['queued', 'running'].includes(meta.status)) return true;
  }
  return false;
}
export function requireEnvironment(row: Study): string {
  if (!row.environment_id) throw sandboxConflict('Prepare the project environment first.');
  return row.environment_id;
}
export async function readFiles(
  service: SandboxService,
  row: Study,
  project = projectFor(row),
  signal?: AbortSignal,
  options: { allowApplications?: boolean } = {},
) {
  signal?.throwIfAborted();
  const result: Record<string, string> = {};
  const environmentId = requireEnvironment(row);
  // Durable evidence uses a quiesced snapshot by default. Read-only teaching
  // version observations, detached assessments and the periodic fallback
  // backup may leave applications running. Durable evidence and release retain
  // the strict default.
  await service.assertWorkspaceIdle(environmentId, signal, options);
  let bytes = 0;
  const paths = await checkpointIO(
    () => projectFiles(service, environmentId, project, signal),
    signal,
  );
  let snapshot: Record<string, string>;
  try {
    snapshot = await checkpointIO(() => service.readTexts(environmentId, paths, signal), signal);
  } catch (error) {
    if (error instanceof SandboxError && error.code === 'SANDBOX_FILE_TOO_LARGE')
      throw sandboxInvalid('Project source snapshots are limited to 1 MiB.', 'PBL_SOURCE_SIZE');
    throw error;
  }
  for (const path of paths) {
    signal?.throwIfAborted();
    const text = snapshot[path];
    if (typeof text !== 'string') throw sandboxInvalid('Project source snapshot is incomplete.');
    bytes += Buffer.byteLength(text);
    if (bytes > 1_048_576)
      throw sandboxInvalid('Project source snapshots are limited to 1 MiB.', 'PBL_SOURCE_SIZE');
    Object.defineProperty(result, path, {
      value: text,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}
export function filesFingerprint(files: Record<string, string>) {
  return digest(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))));
}
export async function fileSnapshot(
  service: SandboxService,
  row: Study,
  signal?: AbortSignal,
  options: { allowApplications?: boolean } = {},
) {
  const files = await readFiles(service, row, projectFor(row), signal, options);
  return { files, fingerprint: filesFingerprint(files) };
}
export async function saveStudyCheckpoint(
  service: SandboxService,
  row: Study,
  // A strict snapshot already taken by this operation under the same study lock.
  snapshotForTransition?: Awaited<ReturnType<typeof fileSnapshot>>,
  allowApplications = false,
) {
  const signal = AbortSignal.timeout(CHECKPOINT_TIMEOUT_MS);
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const current = (
    await pool.query<Pick<Study, 'idle_turn_cleanup' | 'archive_discard'> & { now: Date }>(
      'SELECT clock_timestamp() AS now,idle_turn_cleanup,archive_discard FROM pbl_v3_studies WHERE id=$1 AND owner_id=$2 AND environment_id=$3',
      [row.id, row.owner_id, row.environment_id],
    )
  ).rows[0];
  if (
    !current ||
    current.archive_discard?.environmentId === row.environment_id ||
    current.idle_turn_cleanup?.releasing
  )
    throw new SandboxError('CHECKPOINT_CHANGED', 409, 'Workspace was released.');
  const renew = !(
    current.idle_turn_cleanup?.environmentId === row.environment_id &&
    current.now.getTime() >= Date.parse(current.idle_turn_cleanup.releaseAt)
  );
  const snapshot = await checkpointStep('snapshot', async () => {
    if (renew) await service.renewForCheckpoint(requireEnvironment(row), signal);
    return snapshotForTransition ?? fileSnapshot(service, row, signal, { allowApplications });
  });
  const previous = await service.checkpoint(requireEnvironment(row));
  const prepare = (live: boolean) =>
    checkpointStep('archive', () =>
      service.prepareWorkspaceCheckpoint(requireEnvironment(row), previous?.revision ?? 0, signal, {
        renew: false,
        allowApplications: live,
      }),
    );
  let prepared: Awaited<ReturnType<typeof prepare>>;
  try {
    prepared = await prepare(allowApplications);
  } catch (error) {
    if (!allowApplications || checkpointFailure(error).reason !== 'workspace-changed') throw error;
    // A live app can write its own data during an archive. Quiesce it only
    // after that conflict, and never publish a different version of the source.
    const settled = await fileSnapshot(service, row, signal);
    if (settled.fingerprint !== snapshot.fingerprint) throw error;
    prepared = await prepare(false);
  }
  try {
    if (allowApplications) {
      // The study lock excludes teaching writes. Recheck the exact evidence
      // before publishing an archive captured with the application still live.
      const current = await fileSnapshot(service, row, signal, { allowApplications });
      if (current.fingerprint !== snapshot.fingerprint)
        throw new SandboxError(
          'CHECKPOINT_CHANGED',
          409,
          'Source files changed during checkpoint.',
        );
    }
    await prepared.commit(async (db) => {
      const valid = await db.query(
        `SELECT id FROM pbl_v3_studies WHERE id=$1 AND owner_id=$2 AND environment_id=$3
         AND (archive_discard IS NULL OR archive_discard->>'environmentId'<>$3)
         AND idle_turn_cleanup->>'releasing' IS DISTINCT FROM 'true' FOR SHARE`,
        [row.id, row.owner_id, row.environment_id],
      );
      if (!valid.rows.length)
        throw new SandboxError('CHECKPOINT_CHANGED', 409, 'Workspace was released.');
    });
    checkpointRecovery(row, prepared.checkpoint.revision, snapshot.fingerprint);
  } finally {
    await prepared.discard().catch(() => {});
  }
}

export function checkpointRecovery(row: Study, revision: number, fingerprint: string) {
  row.environment_recovery = {
    ...row.environment_recovery,
    requestId: row.environment_id!,
    savedPosition: {
      revision,
      milestoneIndex: row.state.position.milestoneIndex,
      stageIndex: row.state.position.stageIndex,
      fingerprint,
    },
  };
  row.workspace_dirty_at = null;
  row.lifecycle_error = null;
}
export function invalidateWorkspace(row: Study, changedPath?: string): EngineTransition {
  row.workspace_dirty_at ??= new Date();
  const state = structuredClone(row.state);
  const collected = state.collected[state.position.milestoneId ?? ''];
  if (collected) {
    if (!changedPath || changedPath === 'PLAN.md') collected.planReviewCompleted = false;
    collected.codeReviewCompleted = false;
    collected.tests = null;
    collected.quiz = null;
    collected.recapCompleted = false;
  }
  return { state, events: [] };
}
/** Off unless the deployment asks for it: starting a project over is a testing aid for now. */
function pblProgressResetEnabled() {
  return ['true', '1'].includes(process.env.OPENMAIC_PBL_V3_PROGRESS_RESET ?? '');
}
/**
 * Starts the learner over on this scene: the running turn is asked to stop, the study leaves
 * the scene (its records are kept), and its environment is released so it holds no quota.
 */
export async function resetStudy(
  principal: OwnerPrincipal,
  id: string,
  admission?: StudyAdmission,
) {
  if (!pblProgressResetEnabled())
    throw new SandboxError('PBL_NOT_FOUND', 404, 'Progress reset is unavailable.');
  const store = await LearningStore.open(principal);
  await store.get(id, principal.ownerId);
  const row = await store.waitForExclusive(id, () =>
    store.retireStudy(id, principal.ownerId, admission),
  );
  const environments = [row.environment_id, row.environment_recovery?.requestId].filter(
    (value): value is string => typeof value === 'string' && !!value,
  );
  if (environments.length) {
    // Best effort: an environment that outlives this call is still released by idle upkeep.
    try {
      for (const environmentId of new Set(environments)) {
        const service = await SandboxService.forLearningMaintenance(
          id,
          principal.ownerId,
          environmentId,
        );
        await withLearningWorkspaceAccess(
          {
            ownerId: principal.ownerId,
            workspaceId: learningWorkspaceId(id),
            environmentIds: () => [environmentId],
            operations: ['destroy'],
          },
          () => service.destroy(environmentId),
        );
      }
    } catch (error) {
      console.warn('[pbl] Reset left an environment to idle release', {
        studyId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { reset: true };
}
export async function openStudy(principal: OwnerPrincipal, stageId: string, sceneId: string) {
  const entry = await findStudyScene(principal, stageId, sceneId);
  if (!entry) {
    // Keep the original web error order when sandboxes are disabled.
    await SandboxService.forOwner(principal);
    throw new SandboxError('PBL_NOT_FOUND', 404, 'Learning session is unavailable.');
  }
  return openStudyFromScene(entry);
}

export async function openStudyFromScene(entry: StudyScene, admission?: StudyAdmission) {
  const { principal, stageId, sceneId } = entry;
  const existing = await entry.findStudy();
  // Completing an already-delivered recap and reading a finished work both use
  // the accepted implementation archive, including when reopening the classroom.
  if (
    existing &&
    (existing.state.status === 'completed' ||
      (existing.state.journey === 'four-stage' &&
        stageFor(existing).kind === 'mentor_say' &&
        transitions.stageOpened(existing.state)))
  )
    return existing;
  await SandboxService.forOwner(principal);
  if (existing) return existing;
  const project = await entry.loadProject();
  return entry.store.create(
    {
      ownerId: principal.ownerId,
      authorId: entry.authorId,
      stageId,
      sceneId,
      projectId: project.ref.id,
      version: project.ref.version,
      projectRef: project.ref,
    },
    transitions.startOrchestration(fourStageStudyProject(project).definition),
    admission,
  );
}
const STAGE_ENTRY =
  'System stage entry: the learner has just entered this step. Open it as the step guidance describes. This is a host event, not a learner message.';

export async function queueRole(
  store: LearningStore,
  db: PoolClient,
  row: Study,
  text: string,
  hostTurn: boolean | { repairEvaluationId: string } = false,
  commandId?: string,
  uiLocale?: string,
) {
  await fenceOwnerWrite(db, row.owner_id);
  const role = roleFor(row);
  if (!role) throw sandboxConflict('This stage does not accept a teaching message.');
  const context = role === 'mentor' ? 'project' : row.state.position.milestoneId!;
  let binding: RoleBinding | undefined = (
    await db.query<RoleBinding>(
      'SELECT * FROM pbl_v3_roles WHERE study_id=$1 AND role=$2 AND context_key=$3',
      [row.id, role, context],
    )
  ).rows[0];
  const agents = store.agentStore(db);
  if (binding && !(await agents.getSession(binding.session_id))) {
    // Repair old/deleted bindings without resetting learning progress or resurrecting a deleted chat.
    await db.query('DELETE FROM sandbox_session_grants WHERE session_id=$1', [binding.session_id]);
    await db.query('DELETE FROM pbl_v3_roles WHERE session_id=$1', [binding.session_id]);
    binding = undefined;
  }
  if (!binding) {
    const id = `pbl-role-${randomUUID()}`;
    await agents.createSession({
      id,
      ownerId: row.owner_id,
      stageId: row.stage_id,
      prompt: 'PBL teaching session',
      existingCourse: true,
      status: 'succeeded',
    });
    binding = (
      await db.query<RoleBinding>(
        'INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key) VALUES($1,$2,$3,$4,$5) RETURNING *',
        [id, row.id, role, context, stageKey(row)],
      )
    ).rows[0]!;
  }
  // The initial activity check precedes this transaction; a failed run may be requeued while
  // admission awaits configuration or environment I/O. Serialize with claim
  // and recovery before changing the role or its next input. PBL does
  // not admit fresh inputs into an already claimed teaching run.
  const session = (
    await db.query<{ status: string }>(
      'SELECT status FROM agent_sessions WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR UPDATE',
      [binding.session_id, row.owner_id],
    )
  ).rows[0];
  if (!session) throw sandboxConflict('Teaching session binding is missing.');
  if (['queued', 'running'].includes(session.status)) throw teachingBusy();
  if (row.state.journey === 'four-stage' && session.status === 'cancelled') {
    // A fresh input supersedes the turn the learner stopped, even before its first claim.
    // A deliberate retry goes through requeueSession and can still deliver that original input.
    await db.query(
      `UPDATE agent_sessions SET delivered_user_message_seq=GREATEST(delivered_user_message_seq,
         (SELECT max(seq) FROM agent_session_events WHERE session_id=$1 AND type='user_message'))
       WHERE id=$1`,
      [binding.session_id],
    );
  }
  await db.query(
    'UPDATE pbl_v3_roles SET feedback_seq=CASE WHEN stage_key=$2 THEN feedback_seq+1 ELSE 1 END,stage_key=$2,turn_started_at=clock_timestamp(),execution_progress_at=clock_timestamp() WHERE session_id=$1',
    [binding.session_id, stageKey(row)],
  );
  if (row.environment_id)
    await writeSessionGrant(
      db,
      { owner_id: row.owner_id, id: row.environment_id },
      binding.session_id,
      randomUUID(),
      role === 'planner' || role === 'coder',
      false,
    );
  if (binding.stage_key !== stageKey(row) || binding.feedback_seq === 0) {
    const milestone = currentMilestone(projectFor(row).definition, row.state)!;
    await agents.appendControlEvent(binding.session_id, {
      ts: Date.now(),
      type: 'pbl_stage_entered',
      data: {
        milestoneId: milestone.id,
        milestoneTitle: milestone.title,
        milestoneIndex: row.state.position.milestoneIndex,
        stageIndex: row.state.position.stageIndex,
        step: stageStep(stageFor(row), isFourStageMilestone(milestone)),
        total: milestone.stages.length,
      },
    });
  }
  if (hostTurn) {
    // A transport wakeup explicitly marked as system-originated. PBL never treats it as feedback.
    await agents.appendControlEvent(binding.session_id, {
      ts: Date.now(),
      type: 'user_message',
      data: {
        text,
        delivery: 'queued',
        ...(hostTurn === true
          ? { pblOpening: true }
          : { pblRepairEvaluationId: hostTurn.repairEvaluationId }),
        ...(commandId ? { pblRetryCommandId: commandId } : {}),
        ...(uiLocale ? { pblUiLocale: uiLocale } : {}),
      },
    });
    if (!(await agents.requeueSession(binding.session_id)))
      throw sandboxConflict('The teaching session could not be queued.');
  } else {
    const input = await agents.postUserMessage(
      binding.session_id,
      { text },
      { expectedOwnerId: row.owner_id },
    );
    // Annotate the staged input in this same transaction, before either the input
    // or its wakeup becomes visible. No historical events are rewritten.
    if (commandId || uiLocale || row.state.journey === 'four-stage')
      await db.query(
        `UPDATE agent_session_events SET data=data || $3::jsonb
         WHERE session_id=$1 AND seq=$2`,
        [
          binding.session_id,
          input.seq,
          JSON.stringify({
            ...(commandId ? { pblCommandId: commandId } : {}),
            ...(row.state.journey === 'four-stage' && { pblTaskSequence: row.state.lastSequence }),
            ...(uiLocale ? { pblUiLocale: uiLocale } : {}),
          }),
        ],
      );
  }
  return binding.session_id;
}
export interface LearningCommand {
  id: string;
  revision: number;
  type: string;
  text?: string;
  path?: string;
  expectedHash?: string;
  decisionId?: string;
  chosen?: string;
  rationale?: string;
  answers?: number[];
  evaluationId?: string;
  resumeOpening?: true;
  expectedTurn?: TeachingTurnReference;
  /** A guarded chat may explicitly stop before the first visible part of this attempt. */
  displayCursor?: ReplyDisplayCursor | null;
  uiLocale?: string;
}
function validateCommand(command: LearningCommand) {
  if (
    !command ||
    typeof command !== 'object' ||
    typeof command.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(command.id) ||
    !Number.isSafeInteger(command.revision) ||
    command.revision < 0
  )
    throw sandboxInvalid('A request ID and progress revision are required.');
  if (command.displayCursor !== undefined && (command.type !== 'chat' || !command.expectedTurn))
    throw sandboxInvalid('A display position requires a question replacing the observed reply.');
  if (
    command.text !== undefined &&
    (typeof command.text !== 'string' || command.text.length > 64_000)
  )
    throw sandboxInvalid('Text is limited to 64000 characters.');
  if (
    command.expectedTurn !== undefined &&
    (!['cancel', 'retry', 'chat'].includes(command.type) ||
      !command.expectedTurn ||
      typeof command.expectedTurn.sessionId !== 'string' ||
      !Number.isSafeInteger(command.expectedTurn.inputSeq) ||
      command.expectedTurn.inputSeq <= 0)
  )
    throw sandboxInvalid('A valid teaching turn is required.');
  if (
    command.resumeOpening !== undefined &&
    (command.type !== 'begin' || command.resumeOpening !== true)
  )
    throw sandboxInvalid('Only an opening can be resumed.');
  if (command.uiLocale !== undefined && !isTeachingLocale(command.uiLocale))
    throw sandboxInvalid('Select a supported interface language.');
  if (command.type === 'decide' && !isDecisionResponseStorable(command))
    throw sandboxInvalid(
      'Decision responses must contain valid Unicode text without null characters.',
    );
  if (command.type === 'decide' && !isDecisionResponseWithinLimits(command))
    throw sandboxInvalid(
      `Decision responses and rationales are limited to ${DECISION_RESPONSE_MAX_LENGTH} characters each and must fit the combined encoded response budget.`,
    );
  if (
    command.evaluationId !== undefined &&
    (typeof command.evaluationId !== 'string' || !/^[a-f0-9-]{36}$/.test(command.evaluationId))
  )
    throw sandboxInvalid('A valid evaluation ID is required.');
}

function gradeStudyQuiz(row: Study, command: LearningCommand): QuizAttempt {
  const { definition } = projectFor(row);
  const milestone = currentMilestone(definition, row.state)!;
  if (!isCompleteQuizSubmission(milestone.quiz, command.answers))
    throw sandboxInvalid('Provide one answer per question.');
  const judged = judgeQuiz(milestone.quiz, command.answers);
  return {
    id: command.id,
    attempt: (row.state.collected[milestone.id]!.quiz?.attempt ?? 0) + 1,
    passed: judged.ok,
    score: judged.score,
    total: judged.total,
    wrong: judged.wrong,
    answers: [...command.answers],
  };
}
/** Caller holds the study lock. The browser and lifecycle worker commit the same verdict. */
export async function collectStudyExecution(
  store: LearningStore,
  row: Study,
  service: SandboxService,
): Promise<{ result: Record<string, unknown>; transition: EngineTransition }> {
  if (!row.evaluation) throw sandboxConflict('No test is awaiting collection.');
  const unchanged = { state: row.state, events: [] };
  if (row.evaluation.purpose === 'compile') {
    const result = await collectBuild(store, row, service);
    return { result, transition: { state: row.state, events: [] } };
  }
  const project = projectFor(row),
    definition = project.definition;
  let transition: EngineTransition = unchanged;
  let result: Record<string, unknown> = { collected: true };
  const evaluation = row.evaluation;
  const observed = await executionCommand(store, row, service);
  if (observed && ['starting', 'running', 'unknown'].includes(observed.state))
    return { result: { pending: true, state: observed.state }, transition };
  const snapshot = observed ? await executionSnapshot(service, row) : null;
  if (
    stageKey(row) !== evaluation.stageKey ||
    (snapshot && snapshot.fingerprint !== evaluation.fingerprint)
  ) {
    row.evaluation = null;
    transition = invalidateWorkspace(row);
    result = { stale: true };
  } else {
    if (!snapshot || !observed) {
      row.workspace_dirty_at ??= await store.now();
      result = { collected: true, interrupted: true };
    }
    const milestone = currentMilestone(definition, row.state)!;
    const collected = row.state.collected[milestone.id]!;
    transition = transitions.recordEvaluation(
      definition,
      row.state,
      {
        id: evaluation.id,
        ...(evaluation.submissionHash && { submissionHash: evaluation.submissionHash }),
        ...evaluationOutcome(
          evaluationFor(project, milestone.id, [], collected.decisions),
          evaluation.id,
          snapshot && observed
            ? observed
            : {
                id: evaluation.id,
                state: 'failed',
                exitCode: null,
                stdout: '',
                stderr: '',
                truncated: false,
              },
          snapshot ? Object.keys(snapshot.files) : [],
        ),
        evaluator: 'sandbox-command',
        milestoneId: milestone.id,
        stageIndex: row.state.position.stageIndex,
        revision: {
          id: snapshot?.fingerprint ?? evaluation.fingerprint,
          provider: 'sandbox',
          createdAt: new Date().toISOString(),
        },
        decisionRecordIds: Object.values(collected.decisionRecordIds),
        planArtifactId: collected.plan?.id,
        codeArtifactId: collected.code?.id,
        startedAt: evaluation.startedAt,
        completedAt: new Date().toISOString(),
      },
      { remediationId: randomUUID() },
    );
    row.evaluation = null;
  }
  return { result, transition };
}

async function executionRecorded(store: LearningStore, studyId: string, id: string) {
  const result = await store.pool.query(
    `SELECT 1 FROM pbl_v3_commands WHERE study_id=$1 AND id=$3 AND result IS NOT NULL
     UNION ALL
     SELECT 1 FROM pbl_v3_events WHERE study_id=$1 AND event->>'type'='evaluation.recorded'
       AND event->'evaluation'->>'id'=$2 LIMIT 1`,
    [studyId, id, `build:${id}`],
  );
  return result.rows.length > 0;
}

export async function commandStudy(
  principal: OwnerPrincipal,
  id: string,
  command: LearningCommand,
  admission?: StudyAdmission,
) {
  validateCommand(command);
  const store = await LearningStore.open(principal);
  // Check ownership before admitting a lock, including read/retry paths.
  let row = await store.get(id, principal.ownerId);
  const apply = <T>(change: (db: PoolClient) => Promise<T>) =>
    studyTransaction(store, admission, change);
  if (command.type === 'cancel') {
    // Control traffic must not wait behind the remote tool it is trying to stop.
    return apply(async (db) => {
      const roles = await store.roles(id, db);
      if (row.state.journey === 'four-stage') {
        const current = roles.find(
          (role) => role.stage_key === stageKey(row) && role.role === roleFor(row),
        );
        if (current) await stopFourStageTurn(store, row, current, command, db);
      } else {
        const agents = store.agentStore(db);
        for (const role of roles) await agents.requestCancel(role.session_id);
      }
      return { cancelRequested: true };
    });
  }
  const operations: WorkspaceMutation[] =
    command.type === 'prepare'
      ? ['create', 'restore', 'write', 'destroy']
      : command.type === 'save'
        ? ['write']
        : command.type === 'evaluate' || command.type === 'compile'
          ? ['command']
          : command.type === 'checkpoint' || command.type === 'next'
            ? ['checkpoint']
            : [];
  const execute = async () => {
    row = await store.get(id, principal.ownerId);
    const project = projectFor(row),
      definition = project.definition;
    const agents = await getAgentSessionStore();
    let alreadyStarted = false;
    let stageStarted = false;
    let mayReplaceOpening = false;
    let reconnectOpening = false;
    let boundSessionId: string | undefined;
    let paused: Awaited<ReturnType<typeof pausedOpening>> = undefined;
    const decisionBeforeOpening =
      command.type === 'decide' &&
      stageFor(row).kind === 'dialogue' &&
      unfinishedFourStageOpening(row);
    if (
      command.type === 'begin' ||
      decisionBeforeOpening ||
      (['chat', 'retry'].includes(command.type) && unfinishedFourStageOpening(row))
    ) {
      const bound = (await store.roles(id)).find(
        (b) => b.role === roleFor(row) && b.stage_key === stageKey(row),
      );
      stageStarted = !!bound;
      const session = bound && (await agents.getSession(bound.session_id));
      boundSessionId = session ? bound?.session_id : undefined;
      mayReplaceOpening = !!(
        command.type === 'chat' &&
        command.expectedTurn &&
        session &&
        ['queued', 'running', 'succeeded'].includes(session.status) &&
        unfinishedFourStageOpening(row)
      );
      if (
        session &&
        unfinishedFourStageOpening(row) &&
        (command.resumeOpening || command.type === 'chat' || command.type === 'retry')
      )
        paused = await pausedOpening(store, bound.session_id);
      if (command.type === 'begin') {
        reconnectOpening = !!bound && !session && unfinishedFourStageOpening(row);
        alreadyStarted =
          (!!session &&
            (!command.resumeOpening ||
              !paused ||
              ['queued', 'running'].includes(session.status))) ||
          (row.state.journey === 'four-stage' && transitions.stageOpened(row.state));
      }
    }
    // Refreshes and multiple tabs may observe the same terminal run. Its durable
    // result is the idempotence receipt; never collect a newer run by accident.
    const replacement = command.type === 'chat' ? command.expectedTurn : undefined;
    if (replacement && row.state.journey !== 'four-stage') throw teachingBusy();
    const collecting = command.type === 'collect' && !!command.evaluationId;
    if (collecting) {
      const saved = row.state.collected[row.state.position.milestoneId ?? '']?.tests;
      if (!row.evaluation && saved?.id === command.evaluationId) return { collected: true };
      if (!row.evaluation && (await executionRecorded(store, id, command.evaluationId!)))
        return { collected: true };
      if (row.evaluation?.id !== command.evaluationId)
        throw sandboxConflict('The pending evaluation changed. Refresh before collecting.');
    }
    const hash = hashRequest(command);
    const receipt = (
      await store.pool.query<{ hash: string; result: unknown; stage_key: string }>(
        'SELECT hash,result,stage_key FROM pbl_v3_commands WHERE study_id=$1 AND id=$2',
        [id, command.id],
      )
    ).rows[0];
    if (receipt) {
      // Legacy receipts hashed the original field order.
      if (receipt.hash !== hash && receipt.hash !== digest(JSON.stringify(command)))
        throw sandboxConflict('This request ID was already used for a different operation.');
      if (receipt.result !== null) return receipt.result;
      if (command.type === 'evaluate' || command.type === 'compile') {
        // A lost dispatch response can leave this receipt empty. Never bind
        // the sandbox's original exit code to a newer version of the files.
        if (row.evaluation?.id === command.id) return { id: command.id, pending: true };
        if (await executionRecorded(store, id, command.id))
          return { id: command.id, collected: true };
        if (row.revision !== command.revision)
          throw sandboxConflict('Progress changed. Refresh before submitting.', 'PROGRESS_CHANGED');
      }
      if (receipt.stage_key !== stageKey(row))
        throw sandboxConflict('This unfinished request belongs to an earlier learning stage.');
    }
    // Older versions also left empty rows for refused actions. Only operations
    // that reserved a workspace change or an execution can resume across revisions.
    const resuming =
      receipt &&
      (command.type === 'prepare' ||
        command.type === 'save' ||
        ((command.type === 'compile' || command.type === 'evaluate') &&
          row.evaluation?.id === command.id));
    if (
      !resuming &&
      row.revision !== command.revision &&
      !alreadyStarted &&
      !collecting &&
      !replacement
    )
      throw sandboxConflict('Progress changed. Refresh before submitting.', 'PROGRESS_CHANGED');
    if (row.state.status === 'completed' && !['prepare', 'checkpoint'].includes(command.type))
      throw sandboxConflict('This project is completed.');
    // Under the study lock, write the legacy receipt in the transaction that
    // changes the study. Only reserve it early when committing intent before I/O.
    const originalStage = stageKey(row);
    const recordCommand = async (db: PoolClient, value?: unknown) => {
      await db.query(
        `INSERT INTO pbl_v3_commands(study_id,id,hash,result,stage_key) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(study_id,id) DO UPDATE SET result=EXCLUDED.result`,
        [id, command.id, hash, value === undefined ? null : JSON.stringify(value), originalStage],
      );
    };
    if (alreadyStarted)
      return apply(async (db) => {
        const result = { alreadyStarted: true };
        await recordCommand(db, result);
        return result;
      });
    if (command.resumeOpening && !paused)
      throw sandboxConflict('There is no paused opening to resume.');
    const activity = await teachingActivity(store, row);
    const replaces = (turn: TeachingTurnReference | null) =>
      !!(
        replacement &&
        turn &&
        turn.sessionId === replacement.sessionId &&
        turn.inputSeq === replacement.inputSeq
      );
    if (replacement && (row.evaluation || activity.repairingTest)) throw teachingBusy();
    if (
      activity.busy &&
      !replaces(activity.activeTurn) &&
      !(command.type === 'decide' && activity.canSubmitDecisionDuringReply)
    )
      throw teachingBusy();
    // Browsers collect finished runs automatically; a manual collect click is already reported
    // as frame input. Completion is not learner activity, as with background collection.
    if (command.type !== 'collect')
      row = { ...row, ...(await store.recordActivity(id, row.owner_id)) };
    const stage = stageFor(row);
    const compact = isFourStageMilestone(currentMilestone(definition, row.state)!);
    const decisionAccess = {
      decisionStageStarted: stageStarted,
      // A lost acknowledgement must reuse the command already admitted under the lock.
      submissionChanged: !!(
        row.evaluation?.submissionHash &&
        row.evaluation.id === command.id &&
        row.evaluation.evaluationCommand
      ),
    };
    let allowed = transitions.allowedStudentActions(definition, row.state, decisionAccess);
    const check = (action: Parameters<typeof transitions.assertStudentActionAllowed>[2]) => {
      if (!allowed.includes(action))
        throw sandboxConflict('This action is not available at the current stage.');
    };
    let transition: EngineTransition = { state: row.state, events: [] };
    let result: unknown = { accepted: true };
    let fileEditEvidence: Record<string, unknown> | undefined;
    // What the learner accepted when leaving a step, saved with that step's position.
    let artifactEvidence: Record<string, unknown> | undefined;
    // Only an explicit next command authorizes the following opening. A read,
    // a quiz result, the initial start and a paused opening never queue it.
    let enterNext =
      admission &&
      command.type === 'next' &&
      !!row.environment_id &&
      !isFinalProjectRecap(definition, row.state.position, stage) &&
      isAgentRuntimeConfigured();
    // A frozen recap can advance without a live workspace. All other steps
    // check readiness below before they can advance.
    if (enterNext && compact && stage.kind === 'mentor_say') {
      const environmentId = requireEnvironment(row);
      // A failed health probe cannot authorize an opening or block the
      // archived transition. Preparation will reconcile before allocating.
      const env = environmentReleaseCommitted(row, environmentId)
        ? null
        : await SandboxService.forOwner(principal)
            .then((service) => service.reconcile(environmentId, false))
            .catch(() => null);
      enterNext = env?.state === 'running' && env.workspaceReady;
    }
    if (
      row.project_author &&
      row.project_author !== row.owner_id &&
      (enterNext ||
        ['begin', 'chat', 'retry', 'repair', 'compile', 'evaluate'].includes(command.type))
    ) {
      await authorizeStudyWorker(store.pool, row.owner_id, row.stage_id);
    }
    if (enterNext) await assertWorkspaceModelsAuthorized(principal.ownerId, ['agent']);
    const persist = async (db: PoolClient) => {
      if (enterNext && transition.state.status !== 'completed') {
        const next = { ...row, state: transition.state };
        const role = roleFor(next);
        if (stageKey(next) !== stageKey(row) && role && !transitions.stageOpened(next.state)) {
          const bound = (await store.roles(id, db)).some(
            (binding) => binding.role === role && binding.stage_key === stageKey(next),
          );
          if (!bound)
            await queueRole(store, db, next, STAGE_ENTRY, true, undefined, command.uiLocale);
        }
      }
      row = await store.commit(db, row, transition);
      await recordCommand(db, result);
    };
    if (
      compact &&
      stage.kind === 'mentor_say' &&
      (command.type === 'quiz' || command.type === 'next')
    ) {
      check(command.type);
      const milestoneId = row.state.position.milestoneId!;
      const quiz = command.type === 'quiz' ? gradeStudyQuiz(row, command) : null;
      const final = isFinalProjectRecap(definition, row.state.position, stage);
      return apply(async (db) => {
        await assertTeachingIdle(db, store, row);
        if (quiz) {
          if (quiz.passed) {
            const language = await responseLanguage(db, id);
            quiz.closing = {
              at: Date.now(),
              text: quizClosingText(language?.locale ?? command.uiLocale, quiz, final),
            };
          }
          transition = transitions.recordQuiz(definition, row.state, quiz);
          if (!quiz.passed) {
            await persist(db);
            return result;
          }
        }
        const collected = transition.state.collected[milestoneId]!;
        // Code was frozen when the learner entered this read-only recap. A quiz can
        // finish against the accepted files even if their preview environment has expired.
        const fingerprint = transitions.passedImplementationRevision(collected);
        if (!fingerprint)
          throw sandboxConflict(
            'The reviewed implementation has no passing tests.',
            'PBL_EXIT_TESTS_STALE',
          );
        if (quiz?.closing) {
          // A grading receipt belongs to the mentor transcript. It creates no learner input,
          // model turn or assessment attempt and commits atomically with the grade.
          const mentor = (await store.roles(id, db)).find(
            (binding) => binding.role === 'mentor' && binding.stage_key === stageKey(row),
          );
          const sessions = store.agentStore(db);
          if (mentor && (await sessions.getSession(mentor.session_id))) {
            await sessions.appendControlEvent(mentor.session_id, {
              ts: quiz.closing.at,
              type: 'pbl_quiz_passed',
              data: { quizId: quiz.id, text: quiz.closing.text },
            });
          }
          if (!final) {
            // Keep the result and feedback on screen until the learner enters the next milestone.
            await persist(db);
            return result;
          }
        }
        if (final) {
          const copied = await db.query(
            `INSERT INTO pbl_v3_evidence(study_id,milestone_id,stage_index,kind,actor,detail)
               SELECT study_id,milestone_id,$3,'artifact','mentor',detail || '{"artifactKind":"final"}'::jsonb
               FROM pbl_v3_evidence WHERE study_id=$1 AND milestone_id=$2 AND kind='artifact'
                 AND detail->>'artifactKind'='code' AND detail->>'fingerprint'=$4 ORDER BY id DESC LIMIT 1`,
            [id, milestoneId, row.state.position.stageIndex, fingerprint],
          );
          if (!copied.rowCount)
            throw sandboxConflict(
              'The reviewed implementation snapshot is missing.',
              'PBL_EXIT_TESTS_STALE',
            );
        }
        const completed = transitions.completeTutorStage(definition, transition.state);
        transition = {
          state: completed.state,
          events: [...transition.events, ...completed.events],
        };
        const saved = row.environment_recovery?.savedPosition;
        if (saved?.fingerprint === fingerprint && completed.state.status !== 'completed') {
          // The next milestone starts from the identical archived implementation.
          saved.milestoneIndex = completed.state.position.milestoneIndex;
          saved.stageIndex = completed.state.position.stageIndex;
        }
        await persist(db);
        return result;
      });
    }
    const service = await SandboxService.forOwner(principal, {
      offline: project.coursePackage?.descriptor.runtime.offline,
      ...(project.coursePackage?.descriptor.runtime.model && { model: true }),
    });
    if (command.type !== 'prepare')
      assertEnvironmentReady(await touchEnvironment(store, row, service));
    const implementation = compact && stage.kind === 'produce' && stage.writes === 'code';
    let redispatchRepair = false;
    let implementationSnapshot: Awaited<ReturnType<typeof fileSnapshot>> | undefined;
    let submissionHash: string | undefined;
    let repairingSubmission = false;
    if (implementation && ['evaluate', 'next', 'retry', 'repair'].includes(command.type)) {
      const last = await lastImplementationTest(store, row);
      const inputs =
        command.type === 'retry' || command.type === 'repair'
          ? await repairInputs(store, row, last?.id)
          : undefined;
      redispatchRepair =
        command.type === 'retry' && !!command.evaluationId && !!inputs?.interruptedBeforeFollowup;
      const repairing =
        command.type === 'repair' ||
        (command.type === 'retry' && (inputs?.latest || command.evaluationId));
      if (
        repairing &&
        (!transitions.stageOpened(row.state) ||
          row.evaluation ||
          !last ||
          last.status !== 'failed' ||
          row.state.collected[row.state.position.milestoneId!]?.remediation?.evaluationId !==
            last.id ||
          (command.evaluationId !== undefined && last.id !== command.evaluationId) ||
          (command.type === 'repair'
            ? !command.evaluationId || inputs?.dispatched
            : inputs?.latest !== last.id && !redispatchRepair))
      )
        throw staleRepair();
      if (
        last &&
        !row.evaluation &&
        (repairing || command.type === 'evaluate' || command.type === 'next')
      ) {
        implementationSnapshot = await fileSnapshot(service, row, undefined, {
          allowApplications: true,
        });
        const current = testedVersion(row, last, implementationSnapshot.fingerprint) === 'current';
        if (repairing && !current) throw staleRepair();
        const result = submissionFor(project, row.state.position.milestoneId!, last);
        repairingSubmission = !!result;
        if (command.type === 'evaluate' && current && last.status !== 'error') {
          if (result)
            submissionHash = await readSubmissionHash(
              service,
              requireEnvironment(row),
              result.path,
            );
          if (!submissionHash || submissionHash === last.submissionHash)
            throw sandboxConflict(
              'This saved version already has a test result.',
              'PBL_TEST_ALREADY_RECORDED',
            );
          decisionAccess.submissionChanged = true;
        }
        if (command.type === 'next' && last.status === 'passed' && !current)
          throw sandboxConflict(
            'Test the current files before continuing.',
            'PBL_EXIT_TESTS_STALE',
          );
        row.state.collected[row.state.position.milestoneId!]!.tests = current ? last : null;
        allowed = transitions.allowedStudentActions(definition, row.state, decisionAccess);
      }
    } else if (command.type === 'repair' || (command.type === 'retry' && command.evaluationId)) {
      throw staleRepair();
    }
    if (command.expectedTurn && redispatchRepair)
      throw sandboxConflict('The paused teaching turn changed. Refresh before continuing.');
    if (command.type === 'repair' || redispatchRepair) {
      if (!isAgentRuntimeConfigured())
        throw new SandboxError(
          'PBL_RUNNER_DISABLED',
          503,
          'Enable the existing Agent runtime to use project teaching.',
        );
      await assertWorkspaceModelsAuthorized(principal.ownerId, ['agent']);
      return apply(async (db) => {
        await assertTeachingIdle(db, store, row);
        const sessionId = await queueRole(
          store,
          db,
          row,
          repairingSubmission
            ? 'Help the learner with the failed submission check. Follow the course guidance. Edit source only for an identified implementation defect.'
            : REPAIR_INPUT,
          {
            repairEvaluationId: command.evaluationId!,
          },
          redispatchRepair ? command.id : undefined,
          command.uiLocale,
        );
        result = { sessionId };
        await persist(db);
        return result;
      });
    }
    if (command.type === 'chat' || command.type === 'retry' || command.type === 'begin') {
      if (!isAgentRuntimeConfigured())
        throw new SandboxError(
          'PBL_RUNNER_DISABLED',
          503,
          'Enable the existing Agent runtime to use project teaching.',
        );
      if (command.type === 'chat' && !paused && !mayReplaceOpening) check('chat');
      requireEnvironment(row);
      if (command.type === 'chat' && !command.text?.trim())
        throw sandboxInvalid('A learning message is required.');
      await assertWorkspaceModelsAuthorized(principal.ownerId, ['agent']);
      return apply(async (db) => {
        await fenceOwnerWrite(db, row.owner_id);
        if (replacement) {
          // Admission, lease retirement, the new input and its receipt are atomic.
          // A late click must never interrupt a newer input, role or retry.
          const locked = await teachingActivity(store, row, db);
          const binding = (await store.roles(id, db)).find(
            (role) => role.role === roleFor(row) && role.stage_key === stageKey(row),
          );
          if (
            locked.repairingTest ||
            (locked.busy && !replaces(locked.activeTurn)) ||
            !binding ||
            !(await stopFourStageTurn(store, row, binding, command, db))
          )
            throw sandboxConflict(
              'The teaching reply changed. Refresh before sending.',
              'PROGRESS_CHANGED',
            );
        }
        let resumedSessionId = boundSessionId;
        const resumed =
          reconnectOpening ||
          command.resumeOpening ||
          (command.type === 'retry' && paused?.latest_is_opening);
        if (paused?.legacy && command.type === 'chat' && boundSessionId)
          await store.agentStore(db).appendControlEvent(boundSessionId, {
            ts: Date.now(),
            type: 'pbl_opening_paused',
            data: { inputSeq: paused.input_seq },
          });
        if (command.type === 'retry' || (command.resumeOpening && paused?.latest_is_opening)) {
          const binding = (await store.roles(id, db)).find(
            (binding) => binding.role === roleFor(row) && binding.stage_key === stageKey(row),
          );
          const sessionStore = store.agentStore(db);
          const meta = binding ? await sessionStore.getSession(binding.session_id) : null;
          if (!binding || !meta || !['failed', 'cancelled'].includes(meta.status))
            throw sandboxConflict('Only a failed or cancelled teaching turn can be retried.');
          await writeSessionGrant(
            db,
            { owner_id: row.owner_id, id: requireEnvironment(row) },
            binding.session_id,
            randomUUID(),
            binding.role === 'planner' || binding.role === 'coder',
            false,
          );
          if (!(await sessionStore.requeueSession(binding.session_id)))
            throw sandboxConflict('The teaching turn changed. Refresh before retrying.');
          // The requeue owns the session row until commit. A delayed resume must not wake
          // a newer stop, even on another attempt answering the very same learner input.
          if (command.expectedTurn) {
            const latest = (
              await db.query<{ type: string; turn: string }>(
                `SELECT type,data->>'turnSeq' AS turn FROM agent_session_events WHERE session_id=$1
               AND type IN ('pbl_turn_paused','pbl_turn_retried','user_message','pbl_stage_entered')
               ORDER BY seq DESC LIMIT 1`,
                [binding.session_id],
              )
            ).rows[0];
            if (
              meta.status !== 'cancelled' ||
              binding.session_id !== command.expectedTurn.sessionId ||
              latest?.type !== 'pbl_turn_paused' ||
              latest.turn !== String(command.expectedTurn.inputSeq)
            )
              throw sandboxConflict('The paused teaching turn changed. Refresh before continuing.');
          }
          const interrupted =
            row.state.journey === 'four-stage'
              ? await readInterruptedReply(
                  db,
                  binding.session_id,
                  binding.role,
                  await sessionStore.lastEventSeq(binding.session_id),
                  meta.status === 'cancelled' ? 'cancelled' : 'failed',
                )
              : undefined;
          await db.query(
            'UPDATE pbl_v3_roles SET turn_started_at=clock_timestamp(),execution_progress_at=clock_timestamp() WHERE session_id=$1',
            [binding.session_id],
          );
          await sessionStore.appendControlEvent(binding.session_id, {
            ts: Date.now(),
            type: 'pbl_turn_retried',
            data: {
              pblRetryCommandId: command.id,
              ...(interrupted && {
                pblContinueInputId: interrupted.inputId,
                pblContinueReplyId: interrupted.replyId,
                ...(interrupted.displayCursor && { displayCursor: interrupted.displayCursor }),
              }),
              previousStatus: meta.status,
              pblUiLocale: command.uiLocale,
            },
          });
          // Reuse the actual student turn: retrying is not new feedback or approval.
          result = { sessionId: binding.session_id };
        } else {
          const sessionId = await queueRole(
            store,
            db,
            row,
            command.resumeOpening || reconnectOpening
              ? 'Host task: resume the interrupted opening from where the learner stopped. Read the current files and conversation. Keep existing work and learner edits, answer only the remaining opening requirements and summarize the saved result. Do not restart the lesson or repeat material already delivered.'
              : command.type === 'begin'
                ? STAGE_ENTRY
                : command.text!,
            command.type === 'begin',
            command.type === 'chat' || command.resumeOpening ? command.id : undefined,
            command.uiLocale,
          );
          result = { sessionId };
          resumedSessionId = sessionId;
        }
        if (resumed && resumedSessionId) {
          await store.agentStore(db).appendControlEvent(resumedSessionId, {
            ts: Date.now(),
            type: 'pbl_opening_resumed',
            data: reconnectOpening ? { reconnected: true } : {},
          });
        }
        // Participation belongs to the milestone even if its role session later needs replacing.
        if (
          compact &&
          command.type === 'chat' &&
          (stage.kind === 'dialogue' || stage.kind === 'mentor_say')
        ) {
          const milestoneId = row.state.position.milestoneId!;
          const collected = row.state.collected[milestoneId]!;
          transition = {
            state: {
              ...row.state,
              collected: {
                ...row.state.collected,
                [milestoneId]: {
                  ...collected,
                  ...(stage.kind === 'dialogue'
                    ? { discussionParticipated: true }
                    : { recapParticipated: true }),
                },
              },
            },
            events: [],
          };
        }
        await persist(db);
        return result;
      });
    }
    if (command.type === 'prepare') {
      const previousId = row.environment_id;
      if (
        previousId &&
        (row.archive_discard?.environmentId === previousId ||
          (row.idle_turn_cleanup?.environmentId === previousId && row.idle_turn_cleanup.releasing))
      )
        await service.destroy(previousId);
      const previous = previousId ? await service.reconcile(previousId) : null;
      if (previous?.state === 'running' && previous.workspaceReady) {
        assertEnvironmentReady(await touchEnvironment(store, row, service));
      } else {
        if (previous && previous.state !== 'destroyed')
          throw sandboxConflict(
            'The environment is not confirmed missing. Refresh or retry preparation.',
          );
        // Store allocation identity before network I/O. Reloads and lost acknowledgements reuse it.
        const reserveAllocation = () =>
          store.transaction(async (db) => {
            await recordCommand(db);
            return store.commit(db, row, { state: row.state, events: [] });
          });
        if (!row.environment_recovery || row.environment_recovery.requestId === previousId) {
          row.environment_recovery = {
            ...row.environment_recovery,
            requestId: previousId ? randomUUID() : row.id,
          };
          row = await reserveAllocation();
        }
        let env = await service.create(
          row.environment_recovery!.requestId,
          learningWorkspaceId(row.id),
        );
        env = await service.reconcile(env.id);
        for (let replacements = 0; env.state === 'destroyed'; replacements++) {
          // Only confirmed expiry permits a new allocation. Continue the same
          // preparation instead of requiring another learner click, but do not
          // loop indefinitely if replacements themselves keep expiring.
          const requestId = randomUUID();
          row.environment_recovery = { ...row.environment_recovery, requestId };
          row = await reserveAllocation();
          if (replacements >= 1)
            throw sandboxConflict(
              'The replacement expired before preparation completed. Retry preparation.',
            );
          env = await service.create(requestId, learningWorkspaceId(row.id));
          env = await service.reconcile(env.id);
        }
        assertEnvironmentReady(env);
        // Pending allocations are not renewed by background maintenance. The
        // foreground preparation protects its own I/O, including retries of an
        // already-initialized allocation and larger starter packages.
        let renewedAt = 0;
        const renewPreparation = async (force = false) => {
          if (!force && Date.now() - renewedAt < 20_000) return;
          await renewPreparationLease(service, env.id);
          renewedAt = Date.now();
        };
        await renewPreparation(true);
        const checkpoint = await service.checkpoint(env.id);
        // Seed only a new workspace. A restored checkpoint must never be silently patched with starters.
        if (!checkpoint) {
          const existing = new Set((await service.listFiles(env.id)).map((file) => file.path));
          for (const [path, text] of Object.entries(project.files)) {
            if (existing.has(path)) continue;
            await renewPreparation();
            await service.writeText(env.id, path, text);
          }
        }
        await renewPreparation(true);
        row.environment_id = env.id;
        row.lifecycle_error = null;
        // Old dirty edits belonged to the lost resource; restored bytes are the durable version.
        row.workspace_dirty_at = null;
        const restored = recoveredProgress(
          row,
          project,
          await readFiles(service, row, project, AbortSignal.timeout(CHECKPOINT_TIMEOUT_MS)),
          checkpoint?.revision ?? 0,
        );
        transition = { state: restored.state, events: [] };
        row.evaluation = null;
        row.environment_recovery = {
          ...row.environment_recovery,
          requestId: env.id,
          checkpointRevision: checkpoint?.revision ?? 0,
          progressReset: restored.reset,
          // Database time, comparable with role turn starts; earlier turns keep their verdict.
          ...(restored.reset ? { progressResetAt: (await store.now()).toISOString() } : {}),
        };
        // No role may keep a grant to the old environment.
        await apply(async (db) => {
          await db.query(
            'DELETE FROM sandbox_session_grants WHERE session_id IN (SELECT session_id FROM pbl_v3_roles WHERE study_id=$1)',
            [row.id],
          );
          // The step the learner stands at is entered again (progress moved back, or the
          // restored files lost its work), so no role still counts as having been woken.
          if (restored.reentered)
            await db.query("UPDATE pbl_v3_roles SET stage_key='' WHERE study_id=$1", [row.id]);
          await persist(db);
        });
        return result;
      }
    } else if (command.type === 'save') {
      check('edit');
      if (
        !projectEditAccess(
          { state: row.state, stage, actions: allowed, busy: false, evaluation: row.evaluation },
          command.path,
        ).canEdit
      )
        throw sandboxConflict(
          'Project files are read-only at this time.',
          'WORKBENCH_ACCESS_DENIED',
        );
      if (!command.path || command.text === undefined || typeof command.expectedHash !== 'string')
        throw sandboxInvalid('A project file, text and observed file hash are required.');
      assertProjectSource(project, command.path);
      if (command.path === 'PLAN.md') await assertLearningPlan(store, row, command.text);
      const resumePendingWrite = !!resuming && command.expectedHash !== digest(command.text);
      const changed = await service.compareAndWriteText(
        requireEnvironment(row),
        command.path,
        command.text,
        command.expectedHash,
        async () => {
          row = await store.transaction(async (db) => {
            await recordCommand(db);
            return store.commit(db, row, invalidateWorkspace(row, command.path));
          });
        },
        { resumePendingWrite },
      );
      if (changed || resumePendingWrite)
        fileEditEvidence = {
          path: command.path,
          text: command.text,
          previousHash: command.expectedHash,
        };
      transition = { state: row.state, events: [] };
    } else if (command.type === 'checkpoint') {
      await saveStudyCheckpoint(service, row);
    } else if (command.type === 'decide') {
      check('decide');
      const decision = definition.decisions.find((d) => d.id === command.decisionId);
      if (!decision || !isDecisionResponseValid(decision, command))
        throw sandboxInvalid('Provide a valid decision response and its required rationale.');
      transition = transitions.submitDecision(
        definition,
        row.state,
        {
          decisionId: decision.id,
          chosen: command.chosen!,
          ...(command.rationale === undefined ? {} : { rationale: command.rationale }),
          recordId: command.id,
        },
        decisionAccess,
      );
    } else if (command.type === 'quiz') {
      check('quiz');
      transition = transitions.recordQuiz(definition, row.state, gradeStudyQuiz(row, command));
    } else if (command.type === 'compile') {
      check('edit');
      result = await startBuild(store, row, service, command.id, recordCommand, admission);
      transition = { state: row.state, events: [] };
    } else if (command.type === 'evaluate') {
      check('evaluate');
      if (row.evaluation && row.evaluation.id !== command.id)
        throw sandboxConflict('Collect the existing test result before starting another run.');
      let testCommand = row.evaluation?.evaluationCommand;
      let testedWorkspace: EngineTransition = { state: row.state, events: [] };
      if (testCommand && row.evaluation?.isolatedSources !== true) await fileSnapshot(service, row);
      if (!testCommand) {
        const milestoneId = row.state.position.milestoneId!;
        const collected = row.state.collected[milestoneId]!;
        // New runs follow the assessment resources. An old receipt without a frozen
        // command must reproduce its original runner and workspace.
        const isolatedSources = row.evaluation
          ? row.evaluation.isolatedSources === true
          : project.assessmentWorkspace === 'snapshot';
        const snapshot =
          (isolatedSources ? implementationSnapshot : undefined) ??
          (await fileSnapshot(service, row, undefined, {
            allowApplications: isolatedSources,
          }));
        // Bind the exact bytes to the existing isolated runner. The result does not
        // become editable source, change the build, or invalidate an accepted pass.
        const input =
          implementation && isolatedSources && !row.evaluation
            ? submissionFor(project, milestoneId)
            : undefined;
        if (input && !submissionHash)
          submissionHash = await readSubmissionHash(service, requireEnvironment(row), input.path);
        testCommand = evaluationCommand(
          evaluationFor(
            project,
            milestoneId,
            row.evaluation ? [] : Object.keys(snapshot.files),
            collected.decisions,
          ),
          command.id,
          isolatedSources ? snapshot.files : undefined,
          'learner',
          submissionHash,
        );
        row.evaluation ??= {
          id: command.id,
          fingerprint: snapshot.fingerprint,
          stageKey: stageKey(row),
          startedAt: new Date().toISOString(),
          evaluationCommand: testCommand,
          ...(submissionHash && { submissionHash }),
          ...(isolatedSources ? { isolatedSources: true as const } : {}),
        };
        const planText = snapshot.files['PLAN.md'];
        if (compact && stage.kind === 'produce' && stage.writes === 'code') {
          // The test receipt must identify exactly the implementation that was run, including
          // after a repair. A repeated run of the same saved version keeps its artifact identity.
          if (!collected.plan || digest(planText ?? '') !== collected.plan.contentHash)
            throw sandboxConflict(
              'The approved plan changed. Restore it before testing.',
              'PBL_EXIT_PLAN_CHANGED',
            );
          if (collected.code?.workspaceRevisionId !== snapshot.fingerprint)
            testedWorkspace = await recordStageArtifact(store, row, project, stage, snapshot);
        } else if (collected.remediation && collected.plan && planText !== undefined) {
          const contentHash = digest(planText);
          if (contentHash !== collected.plan.contentHash) {
            await assertLearningPlan(store, row, planText);
            // The test receipt must refer to the amended plan, while the original
            // reviewed version stays in the event history.
            testedWorkspace = transitions.recordArtifact(
              definition,
              row.state,
              {
                kind: 'plan',
                id: randomUUID(),
                milestoneId,
                revision: collected.plan.revision + 1,
                contentHash,
                contentLength: planText.length,
                workspaceRevisionId: snapshot.fingerprint,
              },
              { allowPlanFileUpdate: true, evidence: { content: planText } },
            );
          }
        }
      }
      const testCommandBytes = Buffer.byteLength(testCommand);
      const assessmentFile =
        row.evaluation?.isolatedSources && testCommandBytes > MAX_COMMAND_BYTES;
      if (testCommandBytes > (assessmentFile ? MAX_ASSESSMENT_SCRIPT_BYTES : MAX_COMMAND_BYTES))
        throw sandboxInvalid(
          'The generated assessment exceeds the sandbox transport budget.',
          'PBL_COMMAND_SIZE',
        );
      row = await apply(async (db) => {
        await recordCommand(db);
        if (compact) await assertTeachingIdle(db, store, row);
        // Make a new test eligible on the first worker pass, even if the
        // environment was just checked before admission and the runtime exits.
        await db.query(
          'UPDATE sandbox_environments SET maintenance_checked_at=NULL WHERE id=$1 AND owner_id=$2',
          [requireEnvironment(row), row.owner_id],
        );
        return store.commit(db, row, testedWorkspace);
      });
      const environmentId = requireEnvironment(row);
      const input = {
        requestId: command.id,
        command: testCommand,
        timeoutMs: FORMAL_TEST_TIMEOUT_MS,
      };
      result = assessmentFile
        ? await service.startAssessmentCommand(environmentId, input)
        : await service.startCommand(environmentId, input);
      transition = { state: row.state, events: [] };
    } else if (command.type === 'collect') {
      const collected = await collectStudyExecution(store, row, service);
      if ('pending' in collected.result) return collected.result;
      transition = collected.transition;
      result = collected.result;
    } else if (command.type !== 'next') throw sandboxInvalid('Unknown learning action.');
    if (command.type === 'next') {
      if (row.evaluation)
        throw sandboxConflict('Collect the pending test result before continuing.');
      check('next');
      const milestone = currentMilestone(definition, row.state)!;
      const collected = row.state.collected[milestone.id]!;
      const endingMilestone = row.state.position.stageIndex === milestone.stages.length - 1;
      const finalRecap = isFinalProjectRecap(definition, row.state.position, stage);
      // A version check only reads source. A milestone boundary also captures the
      // final workspace, including mutable application data, under the strict fence.
      const allowApplications = !endingMilestone;
      let verifiedSnapshot: Awaited<ReturnType<typeof fileSnapshot>> | undefined;
      let keepRepairedPlan = false;
      if (
        stage.kind === 'produce' ||
        (stage.kind === 'check' && stage.checker === 'tests') ||
        finalRecap
      )
        verifiedSnapshot =
          (allowApplications ? implementationSnapshot : undefined) ??
          (await fileSnapshot(service, row, undefined, { allowApplications }));
      if (stage.kind === 'produce' && verifiedSnapshot) {
        // The learner accepts the version on disk, and the host records exactly that version.
        const { files, fingerprint } = verifiedSnapshot;
        await assertArtifactExit(store, row, project, stage, verifiedSnapshot);
        if (
          compact &&
          stage.writes === 'plan' &&
          command.expectedHash !== digest(files['PLAN.md'] ?? '')
        )
          throw sandboxConflict(
            'The plan changed. Review the current plan before continuing.',
            'PBL_EXIT_PLAN_CHANGED',
          );
        artifactEvidence = { files, fingerprint, artifactKind: stage.writes };
        // The accepted plan is unchanged on disk, so its review stands for this code.
        const reviewed =
          stage.writes === 'code' && collected.plan && !collected.planReviewCompleted
            ? {
                ...row.state,
                collected: {
                  ...row.state.collected,
                  [milestone.id]: { ...collected, planReviewCompleted: true },
                },
              }
            : row.state;
        if (compact && stage.writes === 'code') {
          transition = { state: reviewed, events: [] };
        } else {
          transition = await recordStageArtifact(
            store,
            { ...row, state: reviewed },
            project,
            stage,
            verifiedSnapshot,
          );
        }
        if (stage.reviewRequired) {
          const approved = transitions.completeArtifactReview(
            definition,
            transition.state,
            stage.writes,
          );
          transition = {
            state: approved.state,
            events: [...transition.events, ...approved.events],
          };
        }
      } else if (stage.kind === 'check' && verifiedSnapshot && !finalRecap) {
        if (collected.tests?.revision.id !== verifiedSnapshot.fingerprint)
          throw sandboxConflict(
            'Files changed after testing. Test the current files first.',
            'PBL_EXIT_TESTS_STALE',
          );
        keepRepairedPlan = !!collected.plan && !collected.planReviewCompleted;
      }
      // The finished work is kept exactly as it stood when the learner completed the project.
      if (finalRecap && verifiedSnapshot)
        artifactEvidence = { ...verifiedSnapshot, artifactKind: 'final' };
      if (stage.kind === 'produce' || endingMilestone || keepRepairedPlan) {
        // Establish a durable artifact before acknowledging the student's stage confirmation.
        await saveStudyCheckpoint(service, row, verifiedSnapshot, allowApplications);
      }
      const completed =
        stage.kind === 'mentor_say'
          ? transitions.completeTutorStage(definition, transition.state)
          : transitions.completeCurrentStage(definition, transition.state);
      transition = {
        state: completed.state,
        events: [...transition.events, ...completed.events],
      };
    }
    return apply(async (db) => {
      if (compact && command.type === 'next') await assertTeachingIdle(db, store, row);
      if (fileEditEvidence)
        await recordLearningEvidence(db, row, 'learner', 'file-edit', fileEditEvidence);
      if (artifactEvidence)
        await recordLearningEvidence(
          db,
          row,
          roleFor(row) ?? 'learner',
          'artifact',
          artifactEvidence,
        );
      await persist(db);
      return result;
    });
  };
  return store.waitForExclusive(id, () =>
    withLearningWorkspaceAccess(
      {
        ownerId: principal.ownerId,
        workspaceId: learningWorkspaceId(id),
        environmentIds: () => [row.environment_id, row.environment_recovery?.requestId],
        operations,
        preserveApplications: command.type === 'save' && command.path === 'PLAN.md',
      },
      execute,
    ),
  );
}

export type LearningObservation = Pick<
  LearningView,
  'environment' | 'files' | 'evaluation' | 'planApprovalHash' | 'testedVersion' | 'submissionInput'
> & {
  revision: number;
  environmentId: string | null;
};
export async function learningView(
  principal: OwnerPrincipal,
  id: string,
  options: { passive?: boolean; checkHealth?: boolean; observation?: LearningObservation } = {},
): Promise<LearningView> {
  const store = await LearningStore.open(principal),
    row = await store.get(id, principal.ownerId);
  const project = projectFor(row),
    stage = stageFor(row),
    role = roleFor(row),
    milestone = currentMilestone(project.definition, row.state)!;
  const bindings = await store.roles(id);
  const binding = bindings.find((b) => b.role === role && b.stage_key === stageKey(row));
  const messages: Array<
    LearningView['messages'][number] & {
      scope: string;
      inputId?: number;
      messageId?: number;
      spokenAt?: number;
      handoff: boolean;
      canonical?: boolean;
    }
  > = [];
  let conversation: LearningView['conversation'] = [];
  let suggestionTurn: LearningView['suggestionTurn'];
  const conversationHistory = await readConversationSources(
    store.pool,
    id,
    principal.ownerId,
    binding?.session_id,
  );
  const historyThrough = new Map(
    conversationHistory.map(({ sessionId, through }) => [sessionId, through]),
  );
  let activitySequence = 0;
  let roleRun: LearningView['roleRun'] = null;
  if (binding) {
    // A requeue publishes its command marker and status together. Read that status and
    // the event ceiling together, so a new claim never paints an earlier turn as queued.
    const {
      rows: [meta],
    } = await store.pool.query<{
      status: NonNullable<LearningView['roleRun']>['status'];
      error: string | null;
      last: number;
      input: number | null;
      turn: number | null;
      start: number | null;
    }>(
      `SELECT s.status,s.error,
         (SELECT COALESCE(max(seq),0) FROM agent_session_events WHERE session_id=$1) AS last,
         (SELECT max(seq) FROM agent_session_events WHERE session_id=$1 AND type='user_message') AS input,
         (SELECT max(seq) FROM agent_session_events WHERE session_id=$1 AND type IN ('user_message','pbl_turn_retried')) AS turn,
         (SELECT CASE WHEN data->>'milestoneId'=$3 AND data->>'stageIndex'=$4 THEN seq END
          FROM agent_session_events WHERE session_id=$1 AND type='pbl_stage_entered'
          ORDER BY seq DESC LIMIT 1) AS start
       FROM agent_sessions s WHERE s.id=$1 AND s.owner_id=$2 AND s.deleted_at IS NULL`,
      [
        binding.session_id,
        row.owner_id,
        row.state.position.milestoneId,
        String(row.state.position.stageIndex),
      ],
    );
    roleRun = {
      status: meta?.status ?? 'missing',
      ...(row.state.journey === 'four-stage' &&
        meta?.start != null &&
        meta.turn != null &&
        meta.turn > meta.start && {
          turn: { sessionId: binding.session_id, inputSeq: meta.turn },
        }),
      canRetry: !!meta && ['failed', 'cancelled'].includes(meta.status),
      failureCode: meta?.status === 'failed' ? executionFailureCode(meta.error) : null,
      // Never expose raw provider errors, URLs, or credentials to the browser.
      failure: meta?.status === 'failed' ? learningRunFailure(meta.error) : null,
    };
    // Bounded transcript projection; durable role history remains in the runner's entry tree.
    const last = meta?.last ?? 0;
    const currentSource = conversationHistory.find(
      (source) => source.sessionId === binding.session_id,
    );
    if (currentSource) currentSource.through = last;
    activitySequence = last;
    const events = await readConversationHistory(store.pool, binding.session_id, last, 1000);
    const lastInput = events.at(-1)?.data as
      | { pblInputId?: number; pblPausedTurn?: number }
      | undefined;
    if (
      roleRun.status === 'cancelled' &&
      meta?.start != null &&
      meta.input != null &&
      lastInput?.pblInputId === meta.input &&
      meta.input > meta.start &&
      typeof lastInput.pblPausedTurn === 'number'
    ) {
      roleRun.pausedByLearner = true;
      roleRun.pausedTurn = { sessionId: binding.session_id, inputSeq: lastInput.pblPausedTurn };
    }
    if (row.state.journey === 'four-stage' && meta?.start != null) {
      // The latest input survives transcript pagination. feedback_seq counts admitted inputs in
      // this role and stage (retrying one does not create another); participation survives a rebind.
      const progress = row.state.collected[milestone.id];
      const input = events.findLast((event) => event.type === 'user_message');
      if (input && input.id > meta.start) {
        const data = input.data as { pblOpening?: boolean; pblTaskSequence?: number };
        if (
          data.pblOpening &&
          stage.kind === 'dialogue' &&
          binding.feedback_seq === 1 &&
          !progress?.discussionParticipated &&
          !progress?.decisions.length
        ) {
          suggestionTurn = { kind: 'guided-start', inputId: input.id };
        } else if (data.pblTaskSequence === row.state.lastSequence) {
          suggestionTurn = { kind: 'follow-up', inputId: input.id };
        }
      }
    }
    conversation = projectConversation(
      events,
      binding.role,
      meta?.status === 'running' || meta?.status === 'queued',
      roleRun.status,
    ).map((entry) =>
      meta?.start != null && entry.inputId != null && entry.inputId > meta.start
        ? { ...entry, currentStage: true as const }
        : entry,
    );
    const questions = reviewQuestions(events);
    for (const event of events) {
      const data = event.data as {
        text?: string;
        pblOpening?: boolean;
        pblRepairEvaluationId?: string;
        toolName?: string;
        isError?: boolean;
        result?: { content?: { type: string; text?: string }[] };
        message?: { role?: string; timestamp?: number; content?: unknown };
        pblInputId?: number;
        pblMessageId?: number;
      };
      const receipt = questions.get(event.id);
      if (receipt) {
        const question = receipt.text;
        messages.push({
          role: 'assistant',
          text: question,
          scope: binding.session_id,
          inputId: data.pblInputId,
          handoff: true,
          canonical: receipt.canonical,
          spokenAt: receipt.spokenAt,
        });
      }
      if (
        event.type === 'user_message' &&
        !data.pblOpening &&
        !data.pblRepairEvaluationId &&
        typeof data.text === 'string'
      ) {
        messages.push({ role: 'user', text: data.text, scope: binding.session_id, handoff: false });
      }
      if (
        event.type === 'message_end' &&
        data.message?.role === 'assistant' &&
        Array.isArray(data.message.content)
      ) {
        const text = data.message.content
          .filter(
            (p): p is { type: 'text'; text: string } =>
              p?.type === 'text' && typeof p.text === 'string',
          )
          .map((p) => p.text)
          .join('\n');
        if (text)
          messages.push({
            role: 'assistant',
            text,
            scope: binding.session_id,
            inputId: data.pblInputId,
            messageId: data.pblMessageId ?? event.id,
            spokenAt: data.message.timestamp,
            handoff: false,
          });
      }
    }
  }
  // The live transcript covers the current milestone and the project mentor.
  // Older milestones are loaded only through the history dialog.
  conversation = conversation.map((entry) => ({
    ...entry,
    id: `${binding?.session_id}:${entry.id}`,
  }));
  // Capture identity before merging other roles and the pending-question fallback.
  // Display order alone does not identify the current assistant response.
  const currentPartIds = latestMessagePartIds(conversation);
  for (const previous of bindings.filter(
    (item) =>
      item.session_id !== binding?.session_id &&
      (item.context_key === milestone.id || item.context_key === 'project'),
  )) {
    const last = historyThrough.get(previous.session_id);
    if (!last) continue;
    activitySequence += last;
    const events = await readConversationHistory(store.pool, previous.session_id, last, 500, false);
    conversation.push(
      ...projectConversation(events, previous.role, false).map((entry) => ({
        ...entry,
        id: `${previous.session_id}:${entry.id}`,
      })),
    );
  }
  // A verified grade outlives its role session. A missing/deleted binding must not erase it
  // or cause the recap to open again. The session history normally supplies this same entry.
  const currentQuiz = stage.kind === 'mentor_say' ? row.state.collected[milestone.id]?.quiz : null;
  if (row.state.journey === 'four-stage') {
    const receipts = new Map(
      conversation
        .filter((entry) => entry.quizClosingId)
        .map((entry) => [entry.quizClosingId, entry]),
    );
    for (const { quiz } of Object.values(row.state.collected)) {
      if (!quiz?.passed || !quiz.closing) continue;
      const saved = receipts.get(quiz.id);
      const entry = saved ?? mentorQuizClosing(quiz.id, quiz.closing.at, quiz.closing.text);
      if (quiz.id === currentQuiz?.id) entry.currentStage = true;
      if (!saved) conversation.push(entry);
    }
  }
  conversation.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  conversation = conversation.slice(-60);
  conversation = boundConversation(
    deduplicateHandoffs(conversation),
    4 * CONVERSATION_BYTES,
    currentPartIds,
  );
  const cached =
    options.observation?.revision === row.revision &&
    options.observation.environmentId === row.environment_id
      ? options.observation
      : undefined;
  // A committed release fences new work before the provider confirms deletion. Passive views
  // must not offer it as ready, or retry is enabled only to fail and the next input cannot restore.
  const released = !!row.environment_id && environmentReleaseCommitted(row, row.environment_id);
  let environment: LearningView['environment'] = cached?.environment
    ? {
        ...cached.environment,
        ready: cached.environment.ready && !released,
        ...(row.idle_turn_cleanup?.environmentId === row.environment_id &&
        row.idle_turn_cleanup.releasing &&
        cached.environment.state !== 'destroyed'
          ? { releasing: true }
          : { releasing: false }),
      }
    : null;
  let environmentService: SandboxService | undefined;
  const completedFiles = await completedProjectFiles(store.pool, row, project);
  let files = completedFiles
    ? Object.keys(completedFiles).sort()
    : (cached?.files ?? Object.keys(project.files));
  if (row.environment_id && !cached) {
    try {
      environmentService = await SandboxService.forOwner(principal);
      const observed = options.passive
        ? options.checkHealth === false
          ? await environmentService.get(row.environment_id)
          : await environmentService.reconcile(row.environment_id, false)
        : await touchEnvironment(store, row, environmentService, false);
      environment = observed
        ? {
            state: observed.state,
            ...(row.idle_turn_cleanup?.environmentId === row.environment_id &&
            row.idle_turn_cleanup.releasing &&
            observed.state !== 'destroyed'
              ? { releasing: true }
              : {}),
            ready: !released && observed.state === 'running' && observed.workspaceReady,
          }
        : null;
      if (environment?.ready && !completedFiles)
        files = await projectFiles(environmentService, row.environment_id, project);
    } catch (error) {
      if (
        error instanceof SandboxError &&
        (error.reason === 'PBL_SOURCE_COUNT' || error.reason === 'PBL_SOURCE_PATH')
      )
        throw error;
      // Provider uncertainty must not hide durable teaching progress or cause another allocation.
      environment = { state: 'unknown', ready: false };
    }
  }
  let evaluation: LearningView['evaluation'] = cached?.evaluation ?? null;
  if (row.evaluation && row.environment_id && !cached) {
    try {
      const observed = await environmentService?.command(row.environment_id, row.evaluation.id);
      if (observed)
        evaluation = {
          id: observed.id,
          state: observed.state,
          ...(row.evaluation.purpose ? { purpose: row.evaluation.purpose } : {}),
          ...(row.evaluation.isolatedSources ? { isolatedSources: true as const } : {}),
          stdout: row.evaluation.purpose === 'compile' ? observed.stdout.slice(0, 8000) : '',
          stderr: row.evaluation.purpose === 'compile' ? observed.stderr.slice(0, 8000) : '',
        };
    } catch {
      evaluation = {
        id: row.evaluation.id,
        state: 'unavailable',
        stdout: '',
        stderr: '',
        ...(row.evaluation.purpose ? { purpose: row.evaluation.purpose } : {}),
        ...(row.evaluation.isolatedSources ? { isolatedSources: true as const } : {}),
      };
      // A missing command observation does not contradict the workspace health probe.
      // Keep the execution lock until collection confirms that its writer has stopped.
    }
  }

  let version: LearningView['testedVersion'];
  let submissionInput: LearningView['submissionInput'];
  let lastTestResult: LearningView['lastTestResult'];
  let repairAction: LearningView['repairAction'];
  if (row.state.journey === 'four-stage' && stage.kind === 'produce' && stage.writes === 'code') {
    const last = await lastImplementationTest(store, row);
    const inputs =
      last && (last.status === 'failed' || roleRun?.canRetry)
        ? await repairInputs(store, row, last.id)
        : undefined;
    if (last) {
      let fingerprint: string | undefined;
      if (!cached && !row.evaluation && environment?.ready && environmentService) {
        // Reading a status must leave the learner's preview running. Commands that depend
        // on the exact saved version take their own snapshot under the study lock.
        const snapshot = await fileSnapshot(environmentService, row, undefined, {
          allowApplications: true,
        }).catch(() => undefined);
        fingerprint = snapshot?.fingerprint;
      }
      version = cached?.testedVersion ?? testedVersion(row, last, fingerprint);
      const check =
        version === 'current' && !row.evaluation && submissionFor(project, milestone.id, last);
      if (check) {
        submissionInput = cached?.submissionInput;
        if (!cached && environmentService) {
          const hash = await readSubmissionHash(
            environmentService,
            requireEnvironment(row),
            check.path,
          ).catch(() => undefined);
          submissionInput = {
            hint: check.hint,
            changed: !!hash && hash !== last.submissionHash,
          };
        }
      }
      // A read failure cannot undo a recorded test. Keep it available for display,
      // independently of the verified receipt used to compute eligible actions.
      if (version === 'unavailable' && !row.evaluation) {
        const { id, status, failureKind, publicFeedback, publicDiagnostics } = last;
        lastTestResult = { id, status, failureKind, publicFeedback, publicDiagnostics };
      }
      row.state.collected[milestone.id]!.tests = version === 'current' ? last : null;
      if (
        version === 'current' &&
        last.status === 'failed' &&
        !row.evaluation &&
        row.state.collected[milestone.id]?.remediation?.evaluationId === last.id &&
        transitions.stageOpened(row.state)
      ) {
        if (!inputs?.dispatched) repairAction = { type: 'repair', evaluationId: last.id };
        else if (
          inputs.interruptedBeforeFollowup ||
          (inputs.latest === last.id && roleRun?.canRetry)
        )
          repairAction = { type: 'retry', evaluationId: last.id };
      }
      if (inputs?.latest && roleRun?.canRetry && repairAction?.type !== 'retry')
        roleRun.canRetry = false;
    }
  }
  const actions = learnerActions({
    definition: project.definition,
    state: row.state,
    stage,
    evaluation: row.evaluation,
    buildAvailable: !!project.buildCommand,
    decisionStageStarted: !!binding,
    submissionChanged: submissionInput?.changed,
  });
  if (version === 'unavailable' && actions.includes('evaluate'))
    actions.splice(actions.indexOf('evaluate'), 1);
  const openingPaused = !!(
    binding &&
    roleRun?.status !== 'missing' &&
    unfinishedFourStageOpening(row) &&
    (await pausedOpening(store, binding.session_id))
  );
  if (openingPaused && !actions.includes('chat')) actions.push('chat');
  let planApprovalHash = cached?.planApprovalHash;
  const compact = isFourStageMilestone(milestone);
  if (compact && stage.kind === 'produce' && stage.writes === 'plan' && actions.includes('next')) {
    if (!cached && environmentService && row.environment_id && environment?.ready) {
      // Like the workspace probe above, a lost file read must leave the conversation available.
      const text = await environmentService
        .readText(row.environment_id, 'PLAN.md')
        .catch((error) =>
          error instanceof SandboxError && error.code === 'SANDBOX_FILE_NOT_FOUND' ? '' : null,
        );
      if (text === null) planApprovalHash = null;
      if (text?.trim() && digest(text) !== planBaseline(project, row.state)) {
        try {
          await assertLearningPlan(store, row, text, true);
          planApprovalHash = digest(text);
        } catch (error) {
          if (!(error instanceof SandboxError && error.reason === 'PBL_PLAN_EARLIER_CHANGED'))
            throw error;
        }
      }
    }
    if (!planApprovalHash) actions.splice(actions.indexOf('next'), 1);
  }
  const activity = await teachingActivity(store, row);
  const isTeachingBusy =
    activity.busy || roleRun?.status === 'running' || roleRun?.status === 'queued';
  const duplicateMessages = handoffEchoes(messages);
  const roleVoices: NonNullable<LearningView['roleVoices']> = {};
  for (const speaker of agentRoleSchema.options) {
    const voice = project.definition.agents[speaker].voiceConfig;
    if (voice) roleVoices[speaker] = voice;
  }
  return {
    id,
    revision: row.revision,
    ...(planApprovalHash !== undefined && { planApprovalHash }),
    onboardingCompleted: await store.hasSeenOnboarding(principal.ownerId),
    title: project.definition.title,
    ...(Object.keys(roleVoices).length ? { roleVoices } : {}),
    ...(project.application
      ? {
          application: {
            title: project.application.title,
            description: project.application.description,
            ...(project.application.frontendPath ? { standaloneFrontend: true as const } : {}),
            choices: applicationChoices(
              project.definition,
              row.state,
              project.application.decisionIds,
            ),
          },
        }
      : {}),
    reportAvailable: canViewProjectReport(row.state),
    completedFilesAvailable: completedFiles !== null,
    lifecycleError: row.lifecycle_error ?? null,
    checkpointFailure: row.checkpoint_failure ?? null,
    archiveDiscard: row.archive_discard ?? null,
    environmentId: row.environment_id,
    environment,
    recovery:
      row.environment_recovery?.requestId === row.environment_id && row.environment_id !== row.id
        ? {
            checkpointRevision: row.environment_recovery.checkpointRevision ?? 0,
            progressReset: row.environment_recovery.progressReset ?? false,
          }
        : null,
    state: row.state,
    stage,
    role,
    milestones: project.definition.milestones.map((m) => ({
      ...milestoneOverview(m),
      concepts: m.teaching?.concepts,
      optional: !!m.optional,
      stages: m.stages.map((step) => stageStep(step, isFourStageMilestone(m))),
    })),
    actions,
    files,
    busy: isTeachingBusy,
    ...(row.state.journey === 'four-stage' && activity.activeTurn
      ? { activeTeachingTurn: activity.activeTurn }
      : {}),
    ...(activity.canSubmitDecisionDuringReply ? { canSubmitDecisionDuringReply: true } : {}),
    ...(activity.repairingTest ? { repairingTest: true } : {}),
    ...(version && { testedVersion: version }),
    ...(submissionInput && { submissionInput }),
    ...(lastTestResult && { lastTestResult }),
    ...(repairAction && { repairAction }),
    messages: messages
      .filter((message) => !duplicateMessages.has(message))
      .slice(-60)
      .map(({ role, text }) => ({ role, text })),
    conversation,
    conversationHistory,
    ...(suggestionTurn && { suggestionTurn }),
    activitySequence,
    ...(await studyExplainBoard(row, conversation)),
    ...(pblProgressResetEnabled() ? { canReset: true } : {}),
    task: { title: milestone.title, goal: milestone.goal ?? milestone.title },
    roleRun,
    // A running worker can still be acknowledging the stop that paused this opening.
    ...(openingPaused && !isTeachingBusy && { canResumeOpening: true }),
    ...(roleRun?.status === 'missing' &&
      unfinishedFourStageOpening(row) && { canReconnectOpening: true }),
    needsOpening:
      !!role &&
      !binding &&
      row.state.status !== 'completed' &&
      !(compact && transitions.stageOpened(row.state)),
    evaluation,
    decisionSummary:
      stage.kind === 'produce'
        ? (row.state.collected[milestone.id]?.decisions ?? []).map((selected) => {
            const definition = project.definition.decisions.find((d) => d.id === selected.id);
            return {
              id: selected.id,
              prompt: definition?.desc ?? selected.id,
              choice: decisionResponseLabel(definition, selected.chosen),
              ...(selected.rationale === undefined ? {} : { rationale: selected.rationale }),
            };
          })
        : [],
    decisions:
      stage.kind === 'dialogue' && (!compact || actions.includes('decide'))
        ? project.definition.decisions
            .filter((d) => milestone.decisions.includes(d.id))
            .map((d) => ({
              id: d.id,
              prompt: d.decisionPrompt,
              ...(d.responseType === undefined ? {} : { responseType: d.responseType }),
              ...(d.responseLabel && { responseLabel: d.responseLabel }),
              ...(d.requiresRationale === undefined
                ? {}
                : { requiresRationale: d.requiresRationale }),
              ...(d.rationaleLabel && { rationaleLabel: d.rationaleLabel }),
              options: d.options.map((o) => ({ id: o.id, label: o.label })),
            }))
        : [],
    questions:
      (stage.kind === 'check' && stage.checker === 'quiz') ||
      (compact && stage.kind === 'mentor_say' && transitions.stageOpened(row.state))
        ? quizQuestions(milestone.quiz, row.state.collected[milestone.id]?.quiz)
        : [],
  };
}
