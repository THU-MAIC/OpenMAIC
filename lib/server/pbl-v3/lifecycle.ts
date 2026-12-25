import 'server-only';
import { LearningStore, type Study } from './store';
import { FORMAL_TEST_TIMEOUT_MS } from './compilation';
import { SandboxService } from '@/lib/server/sandbox/service';
import { SandboxStore } from '@/lib/server/sandbox/store';
import { recordExpiredWorkspace } from './environment';
import {
  withLearningWorkspaceAccess,
  learningWorkspaceId,
} from '@/lib/server/sandbox/managed-workspace';
import { SandboxError } from '@/lib/sandbox/errors';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  collectStudyExecution,
  saveStudyCheckpoint,
  fileSnapshot,
  checkpointRecovery,
} from './runtime';
import {
  checkpointBusy,
  checkpointFailure,
  CheckpointAttemptError,
  sandboxAdmissionBusy,
  type CheckpointStage,
  checkpointStep,
} from '@/lib/server/sandbox/checkpoint-errors';
import { CHECKPOINT_TIMEOUT_MS } from '@/lib/server/sandbox/checkpoint-policy';
import {
  pblIdleTimeoutMs,
  pblArchiveFailureGraceMs,
  PBL_DIRTY_CHECKPOINT_MS,
  PBL_LIFECYCLE_INTERVAL_MS,
  PBL_MAX_COMMAND_MS,
} from './lifecycle-config';

async function activeStudyTurns(store: LearningStore, id: string, ownerId: string) {
  return store.pool.query<{ id: string }>(
    `SELECT a.id
 FROM pbl_v3_roles r JOIN agent_sessions a ON a.id=r.session_id
 WHERE r.study_id=$1 AND a.owner_id=$2 AND a.status IN ('queued','running')`,
    [id, ownerId],
  );
}

async function maintenanceStudy(
  store: LearningStore,
  id: string,
  ownerId: string,
): Promise<{ row: Study; access: 'readable' | 'unlisted' | 'deleted' }> {
  try {
    return { row: await store.get(id, ownerId), access: 'readable' };
  } catch (error) {
    if (
      !(
        error instanceof SandboxError &&
        (error.code === 'PBL_NOT_FOUND' || error.code === 'PBL_PROJECT_UNAVAILABLE')
      )
    )
      throw error;
    // A deleted course or revoked share still has a workspace to release.
    // Load only its own cleanup state, never the withdrawn package.
    const { rows } = await store.pool.query<Study & { deleted: boolean }>(
      `SELECT s.*,m.deleted_at IS NOT NULL AS deleted
       FROM pbl_v3_studies s JOIN stage_meta m ON m.stage_id=s.stage_id
       WHERE s.id=$1 AND s.owner_id=$2 AND NOT s.is_reset AND
         (m.deleted_at IS NOT NULL OR (m.owner_id<>s.owner_id AND $3))`,
      [id, ownerId, error.code === 'PBL_NOT_FOUND'],
    );
    if (!rows[0]) throw error;
    return { row: rows[0], access: rows[0].deleted ? 'deleted' : 'unlisted' };
  }
}

async function renewForMaintenance(
  store: LearningStore,
  service: SandboxService,
  id: string,
  environmentId: string,
) {
  const latest = (await store.pool.query<Study>('SELECT * FROM pbl_v3_studies WHERE id=$1', [id]))
    .rows[0];
  // A pending allocation belongs to the preparation holding the study lock.
  // Renewing it here races initialization/starter writes under the environment
  // lock. Preparation owns its lease until the binding is committed.
  if (!latest || latest.is_reset || latest.environment_id !== environmentId) return;
  const now = await store.now();
  if (
    latest.archive_discard?.environmentId === environmentId ||
    (latest.idle_turn_cleanup?.environmentId === environmentId &&
      latest.idle_turn_cleanup.releasing) ||
    archiveGraceExpired(latest, now, environmentId)
  )
    return;
  if (
    latest.idle_turn_cleanup?.environmentId === environmentId &&
    now.getTime() >= Date.parse(latest.idle_turn_cleanup.releaseAt)
  )
    return;
  // Do not endlessly renew compute when the control database cannot persist writes.
  await store.pool.query(
    'UPDATE pbl_v3_studies SET environment_checked_at=NULL WHERE id=$1 AND environment_id=$2',
    [id, environmentId],
  );
  await service.renewForCheckpoint(environmentId);
  await store.pool.query(
    'UPDATE pbl_v3_studies SET environment_checked_at=clock_timestamp() WHERE id=$1 AND environment_id=$2',
    [id, environmentId],
  );
}

function archiveGraceExpired(row: Study, now: Date, environmentId = row.environment_id) {
  if (
    row.idle_turn_cleanup?.environmentId === environmentId &&
    now.getTime() >= Date.parse(row.idle_turn_cleanup.releaseAt)
  )
    return true;
  const failed = row.checkpoint_failure;
  return (
    failed?.environmentId === environmentId &&
    !!failed.firstIdleFailureAt &&
    now.getTime() - row.last_used_at.getTime() >= pblIdleTimeoutMs() &&
    now.getTime() - Date.parse(failed.firstIdleFailureAt) >= pblArchiveFailureGraceMs()
  );
}

/** Keep live use leased when a slow checkpoint occupies maintenance admission. */
async function renewDeferredStudy(
  store: LearningStore,
  id: string,
  ownerId: string,
  environmentId: string,
) {
  const { row } = await maintenanceStudy(store, id, ownerId);
  const now = await store.now();
  if (
    row.archive_discard?.environmentId === environmentId ||
    archiveGraceExpired(row, now, environmentId)
  )
    return;
  if (
    row.idle_turn_cleanup?.environmentId === environmentId &&
    now.getTime() >= Date.parse(row.idle_turn_cleanup.releaseAt)
  )
    return;
  const withinRetention =
    now.getTime() - row.last_used_at.getTime() < pblIdleTimeoutMs() + pblArchiveFailureGraceMs();
  if (!withinRetention) {
    // Recent completion is not learner activity: it only keeps the lease until the deferred
    // checkpoint/release obtains admission, so unarchived turn output outlives congestion.
    // It never moves the inactivity clock.
    const work = await store.pool.query(
      `SELECT 1 FROM sandbox_commands WHERE environment_id=$1 AND purpose IS DISTINCT FROM 'application' AND (
         ((result_json IS NULL OR result_json->>'state' IN ('starting','running','unknown'))
           AND created_at >= $2)
         OR (result_json->>'state' IN ('exited','failed','cancelled','timed_out') AND updated_at >= $3))
       UNION ALL
       SELECT 1 FROM pbl_v3_roles r JOIN agent_sessions a ON a.id=r.session_id
         WHERE r.study_id=$4 AND a.status IN ('succeeded','failed','cancelled') AND a.updated_at >= $3
       LIMIT 1`,
      [
        environmentId,
        new Date(now.getTime() - PBL_MAX_COMMAND_MS),
        new Date(now.getTime() - pblIdleTimeoutMs()),
        id,
      ],
    );
    if (!work.rows.length && !(await activeStudyTurns(store, id, ownerId)).rows.length) return;
  }
  const service = await SandboxService.forLearningMaintenance(id, ownerId, environmentId);
  await renewForMaintenance(store, service, id, environmentId);
}

async function releaseWithoutArchive(store: LearningStore, row: Study, service: SandboxService) {
  const environmentId = row.environment_id!;
  const saved = await service.checkpoint(environmentId);
  // This durable intent also fences edits if deletion is uncertain.
  const recorded = await store.recordArchiveDiscard(
    row,
    {
      environmentId,
      at: new Date().toISOString(),
      checkpointRevision: saved?.revision ?? 0,
      checkpointAt: saved?.createdAt ?? null,
      reason: row.checkpoint_failure?.reason ?? 'execution-unsettled',
    },
    false,
    row.last_used_at,
  );
  if (recorded) await service.destroy(environmentId);
}

async function handleUnsettledWriter(
  store: LearningStore,
  row: Study,
  stage: 'execution' | 'terminal',
  releaseAfterFailure: () => Promise<void>,
) {
  const now = await store.now();
  if (now.getTime() - row.last_used_at.getTime() < pblIdleTimeoutMs()) return;
  if (archiveGraceExpired(row, now)) return releaseAfterFailure();
  await store.recordCheckpointFailure(row, {
    environmentId: row.environment_id!,
    reason: 'execution-unsettled',
    stage,
    retryable: true,
    firstIdleFailureAt: row.checkpoint_failure?.firstIdleFailureAt ?? now.toISOString(),
    dirtyAt: row.workspace_dirty_at?.toISOString() ?? null,
  });
}

type MaintenanceOperation =
  | 'reconcile'
  | 'release'
  | 'renew'
  | 'execution'
  | 'collection'
  | 'terminal'
  | 'checkpoint';

const maintenanceErrorClasses = new Set([
  'AbortError',
  'TimeoutError',
  'AuthenticationError',
  'RateLimitError',
  'SandboxNotFoundError',
]);

function maintenanceDiagnostic(error: unknown) {
  let errorClass = 'unknown';
  if (error instanceof SandboxError) errorClass = 'SandboxError';
  else if (error instanceof Error) {
    const name = error.name;
    errorClass = maintenanceErrorClasses.has(name) ? name : 'Error';
  }
  const fields = (error && typeof error === 'object' ? error : {}) as {
    status?: unknown;
    statusCode?: unknown;
  };
  const httpStatus = [fields.status, fields.statusCode].find(
    (value): value is number =>
      typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599,
  );
  return { errorClass, reason: checkpointFailure(error).reason, ...(httpStatus && { httpStatus }) };
}

type MaintenanceOutcome = 'local-admission-deferred' | 'execution-pending' | void;

function localMaintenanceAdmissionBusy(error: unknown) {
  return (
    sandboxAdmissionBusy(error) ||
    (error instanceof SandboxError &&
      error.code === 'PBL_BUSY' &&
      error.status === 429 &&
      error.reason === 'STUDY_BUSY')
  );
}

/** No browser timers, per-tab counts, or independently maintained busy flags. */
export async function maintainStudy(
  store: LearningStore,
  id: string,
  ownerId: string,
  pendingEnvironmentId?: string,
  executionsOnly = false,
): Promise<MaintenanceOutcome> {
  let periodic: Study | undefined;
  let periodicBesideApplication = false;
  const control = await store.reconcileIdleTurns({ id, owner_id: ownerId });
  const initial = control.row;
  const currentEnvironmentId =
    pendingEnvironmentId ?? initial.environment_id ?? initial.environment_recovery?.requestId;
  if (
    currentEnvironmentId &&
    (initial.is_reset || (control.release && currentEnvironmentId === initial.environment_id))
  ) {
    const service = await SandboxService.forLearningMaintenance(id, ownerId, currentEnvironmentId);
    await withLearningWorkspaceAccess(
      {
        ownerId,
        workspaceId: learningWorkspaceId(id),
        environmentIds: () => [currentEnvironmentId],
        operations: ['destroy'],
      },
      () => service.destroy(currentEnvironmentId),
    );
    return;
  }
  if (currentEnvironmentId && control.active) {
    // Model generation has no study lock. Keep its resource alive without taking that lock,
    // so skill reads and writes never lose a teaching turn to background maintenance.
    try {
      const service = await SandboxService.forLearningMaintenance(
        id,
        ownerId,
        currentEnvironmentId,
      );
      await renewForMaintenance(store, service, id, currentEnvironmentId);
    } catch (error) {
      if (sandboxAdmissionBusy(error)) return 'local-admission-deferred';
      if (!(error instanceof SandboxError && error.reason === 'ENVIRONMENT_BUSY'))
        console.warn('[pbl-lifecycle] Active task renewal deferred', {
          studyId: id,
          environmentId: currentEnvironmentId,
        });
    }
    return;
  }
  const maintain = async () => {
    const loaded = await maintenanceStudy(store, id, ownerId);
    // Withdrawn from the worker's view does not imply the course was deleted.
    const withdrawn = loaded.access !== 'readable';
    let { row } = loaded;
    const environmentId =
      pendingEnvironmentId ?? row.environment_id ?? row.environment_recovery?.requestId;
    if (!environmentId) return;
    if (executionsOnly && (!row.evaluation || row.environment_id !== environmentId)) return;
    // Claiming this environment also consumes its ordinary maintenance turn.
    // A withdrawn course still needs lease renewal and idle cleanup, never grading.
    const polling = executionsOnly && !withdrawn;
    const service = await SandboxService.forLearningMaintenance(id, ownerId, environmentId);
    return withLearningWorkspaceAccess(
      {
        ownerId,
        workspaceId: learningWorkspaceId(id),
        environmentIds: () => [environmentId],
        operations: ['checkpoint', 'destroy'],
      },
      async (): Promise<MaintenanceOutcome> => {
        let operation: MaintenanceOperation = 'reconcile';
        const releaseAfterFailure = () => {
          operation = 'release';
          return releaseWithoutArchive(store, row, service);
        };
        const handleCheckpointContention = async (error: unknown): Promise<MaintenanceOutcome> => {
          if (row.idle_turn_cleanup && archiveGraceExpired(row, await store.now()))
            return releaseAfterFailure();
          if (sandboxAdmissionBusy(error)) return 'local-admission-deferred';
        };
        try {
          // A command observation does not need a provider inspection and
          // lease extension every second. Keep the ordinary renewal cadence.
          const recent =
            polling &&
            row.environment_checked_at &&
            (await store.now()).getTime() - row.environment_checked_at.getTime() <
              PBL_LIFECYCLE_INTERVAL_MS;
          const env = recent
            ? await service.get(environmentId)
            : await service.reconcile(environmentId, false);
          operation = 'release';
          if (env.state === 'destroyed') {
            if (environmentId === row.environment_id)
              await recordExpiredWorkspace(store, row, service);
            return;
          }
          if (row.archive_discard?.environmentId === environmentId) {
            await service.destroy(environmentId);
            return;
          }
          if (env.state === 'destroying') {
            await service.destroy(environmentId);
            return;
          }
          if (env.state !== 'running') return;
          // An interrupted allocation/restore has acknowledged no new learner work.
          // Keep its identity for retry, and reclaim it even if an older environment is still bound.
          if (!env.workspaceReady || row.environment_id !== environmentId) {
            if ((await store.now()).getTime() - row.last_used_at.getTime() >= pblIdleTimeoutMs())
              await service.destroy(environmentId);
            return;
          }
          // Cover collection/export with a fresh provider lease, even after the last tab closes.
          operation = 'renew';
          if (!recent && !archiveGraceExpired(row, await store.now()))
            await renewForMaintenance(store, service, id, environmentId);
          // A course the worker cannot read still protects its writers until the inactivity
          // deadline. Renew their provider lease before skipping package-dependent work.
          if (
            withdrawn &&
            (await store.now()).getTime() - row.last_used_at.getTime() < pblIdleTimeoutMs()
          )
            return;
          operation = 'execution';
          const agents = await activeStudyTurns(store, id, ownerId);
          // Idle release quiesces applications. A periodic backup must instead
          // leave an active application running: stopping it discards in-memory work.
          if (
            !agents.rows.length &&
            (await store.now()).getTime() - row.last_used_at.getTime() >= pblIdleTimeoutMs()
          ) {
            try {
              await service.stopApplications(environmentId);
            } catch {
              await handleUnsettledWriter(store, row, 'execution', releaseAfterFailure);
              return;
            }
          }
          // A terminal result is persisted once by SandboxService.command, including lost start acknowledgements.
          const commands = await store.pool.query<{
            id: string;
            created_at: Date;
            purpose: string | null;
          }>(
            `SELECT id,created_at,purpose FROM sandbox_commands WHERE environment_id=$1
           AND (result_json IS NULL OR result_json->>'state' IN ('starting','running','unknown'))`,
            [environmentId],
          );
          let applicationsBusy = false;
          let executionPending = false;
          let commandsBusy = 0,
            overdueCommands = 0;
          const commandNow = await store.now();
          for (const command of commands.rows) {
            // A supervised application is not an overdue one-shot build/test. It is
            // quiesced above for idle release and by explicit source/checkpoint admission.
            if (command.purpose === 'application') {
              const result = await service.command(environmentId, command.id).catch(() => null);
              if (!result || ['starting', 'running', 'unknown'].includes(result.state))
                applicationsBusy = true;
              continue;
            }
            const observed = await service
              .command(environmentId, command.id, undefined, {
                settleUnclaimed:
                  command.id === row.evaluation?.id &&
                  row.evaluation.purpose !== 'compile' &&
                  commandNow.getTime() - command.created_at.getTime() >= FORMAL_TEST_TIMEOUT_MS,
              })
              .catch(() => ({ state: 'unknown' }));
            if (['starting', 'running', 'unknown'].includes(observed.state)) {
              commandsBusy++;
              if (
                commandNow.getTime() - command.created_at.getTime() > PBL_MAX_COMMAND_MS ||
                (row.idle_turn_cleanup && archiveGraceExpired(row, commandNow))
              ) {
                overdueCommands++;
                // Failure to acknowledge cancellation is still an unresolved writer, not a terminal result.
                await service.cancelCommand(environmentId, command.id).catch(() => {});
              } else if (
                !withdrawn &&
                command.id === row.evaluation?.id &&
                observed.state !== 'unknown'
              )
                executionPending = true;
            }
          }
          if (agents.rows.length) return;
          if (commandsBusy) {
            if (overdueCommands === commandsBusy)
              await handleUnsettledWriter(store, row, 'execution', releaseAfterFailure);
            if (executionPending) return 'execution-pending';
            return;
          }
          // Inactivity counts from the learner's last real input. Settled writers and finished
          // Agent turns end their protection only; they do not start another idle interval.
          if (!row.idle_turn_cleanup && row.checkpoint_failure?.stage === 'execution') {
            await store.clearCheckpointFailure(row, 'execution');
            row = (await maintenanceStudy(store, id, ownerId)).row;
          }
          if (row.evaluation && !withdrawn) {
            if (archiveGraceExpired(row, await store.now())) {
              await releaseAfterFailure();
              return;
            }
            operation = 'collection';
            let collected;
            try {
              collected = await collectStudyExecution(store, row, service);
            } catch (error) {
              if (checkpointBusy(error)) return await handleCheckpointContention(error);
              const failedAt = await store.now();
              await store.recordCheckpointFailure(row, {
                environmentId,
                ...checkpointFailure(error),
                stage: 'collection',
                dirtyAt: row.workspace_dirty_at?.toISOString() ?? null,
                firstIdleFailureAt:
                  row.checkpoint_failure?.firstIdleFailureAt ??
                  (failedAt.getTime() - row.last_used_at.getTime() >= pblIdleTimeoutMs()
                    ? failedAt.toISOString()
                    : null),
              });
              return;
            }
            if ('pending' in collected.result) return;
            row = await store.transaction((db) => store.commit(db, row, collected.transition));
            if (!row.idle_turn_cleanup && row.checkpoint_failure?.stage === 'collection')
              await store.clearCheckpointFailure(row, 'collection');
            row = await store.get(id, ownerId);
          }
          operation = 'checkpoint';
          const now = await store.now();
          const idle = now.getTime() - row.last_used_at.getTime() >= pblIdleTimeoutMs();
          if (
            idle ||
            (row.workspace_dirty_at &&
              now.getTime() - row.workspace_dirty_at.getTime() >= PBL_DIRTY_CHECKPOINT_MS)
          ) {
            if (idle) {
              operation = 'terminal';
              // An abandoned shell is a writer, not learner activity. Close it before taking
              // a file snapshot; failed discovery/cleanup uses the same finite failure grace.
              let terminalsClosed = true;
              try {
                for (const terminal of await service.listTerminals(environmentId)) {
                  if (terminal.state === 'closed') continue;
                  if (
                    (await service.closeTerminal(environmentId, terminal.id)).state !== 'closed'
                  ) {
                    terminalsClosed = false;
                    break;
                  }
                }
              } catch (error) {
                if (sandboxAdmissionBusy(error)) {
                  if (archiveGraceExpired(row, await store.now()))
                    return await releaseAfterFailure();
                  return 'local-admission-deferred';
                }
                terminalsClosed = false;
              }
              if (!terminalsClosed) {
                await handleUnsettledWriter(store, row, 'terminal', releaseAfterFailure);
                return;
              }
            }
            operation = 'release';
            if (loaded.access === 'deleted') {
              // Keep the last checkpoint of a deleted course.
              if (idle && (await store.claimIdleRelease(row))) await service.destroy(environmentId);
              return;
            }
            const failure =
              row.checkpoint_failure?.environmentId === environmentId
                ? row.checkpoint_failure
                : null;
            if (archiveGraceExpired(row, now) && failure) {
              await releaseAfterFailure();
              return;
            }
            operation = 'checkpoint';
            const dirtyAt = row.workspace_dirty_at?.toISOString() ?? null;
            // A file/configuration limit is not repaired by repeatedly uploading the same workspace.
            // What failed beside a running application (a socket, say) may have gone with it, so
            // the application stopped above earns idle release one strict attempt.
            if (
              failure &&
              !failure.retryable &&
              failure.dirtyAt === dirtyAt &&
              !(idle && failure.besideApplication)
            ) {
              if (idle && !failure.firstIdleFailureAt)
                await store.recordCheckpointFailure(row, {
                  ...failure,
                  firstIdleFailureAt: (await store.now()).toISOString(),
                });
              return;
            }
            if (!idle) {
              periodic = row;
              periodicBesideApplication = applicationsBusy;
              return;
            }
            let stage: CheckpointStage = 'archive';
            try {
              if (loaded.access === 'unlisted') {
                // A share missing from the worker's library may still be visible
                // on the next signed-in request. Archive only the learner's own
                // workspace. Do not open the author's package or certify progress.
                const previous = await service.checkpoint(environmentId);
                await service.saveWorkspace(environmentId, previous?.revision ?? 0);
                row.workspace_dirty_at = null;
              } else {
                await saveStudyCheckpoint(service, row);
              }
              stage = 'recovery';
              // Persist recovery position BEFORE deletion. A lost delete acknowledgement is retried by identity.
              await store.saveEnvironmentRecovery(row);
            } catch (error) {
              const { row: latest } = await maintenanceStudy(store, id, ownerId);
              if (
                latest.last_used_at.getTime() !== row.last_used_at.getTime() ||
                (row.idle_turn_cleanup && !latest.idle_turn_cleanup)
              )
                return;
              if (checkpointBusy(error)) return await handleCheckpointContention(error);
              const cause = checkpointFailure(error);
              const failureStage = error instanceof CheckpointAttemptError ? error.stage : stage;
              await store.recordCheckpointFailure(row, {
                environmentId,
                ...cause,
                stage: failureStage,
                dirtyAt,
                firstIdleFailureAt:
                  failure?.firstIdleFailureAt ?? (idle ? (await store.now()).toISOString() : null),
              });
              console.warn('[pbl-lifecycle] Checkpoint deferred', {
                studyId: id,
                environmentId,
                ...cause,
                stage: failureStage,
              });
              if (row.idle_turn_cleanup && archiveGraceExpired(row, await store.now()))
                await releaseAfterFailure();
              return;
            }
            operation = 'release';
            if (idle && (await store.claimIdleRelease(row))) await service.destroy(environmentId);
          }
        } catch (error) {
          if (localMaintenanceAdmissionBusy(error)) return 'local-admission-deferred';
          if (checkpointBusy(error)) return;
          console.warn('[pbl-lifecycle] Workspace maintenance deferred', {
            studyId: id,
            environmentId,
            operation,
            ...maintenanceDiagnostic(error),
          });
          await store.recordLifecycleError(id, ownerId, 'checkpoint-unavailable');
        }
      },
    );
  };
  const outcome = await store
    .exclusive(id, maintain, 'maintenance')
    .catch(async (error: unknown) => {
      if (error instanceof SandboxError && error.reason === 'STUDY_BUSY' && currentEnvironmentId) {
        // Dispatch can still hold the lock, or another study can be using the
        // local slot. Keep the execution eligible for the next shared wake.
        if (
          initial.evaluation &&
          initial.environment_id === currentEnvironmentId &&
          (error.status === 409 || localMaintenanceAdmissionBusy(error))
        )
          return 'execution-pending' as const;
        try {
          await renewDeferredStudy(store, id, ownerId, currentEnvironmentId);
        } catch (renewalError) {
          // A lease attempt blocked by another environment operation does not change
          // the local admission refusal that a healthy maintenance worker can take over.
          if (
            localMaintenanceAdmissionBusy(error) &&
            renewalError instanceof SandboxError &&
            renewalError.status === 409 &&
            renewalError.reason === 'ENVIRONMENT_BUSY'
          )
            throw error;
          throw renewalError;
        }
      }
      throw error;
    });
  if (periodic) return checkpointDirtyStudy(store, periodic, periodicBesideApplication);
  return outcome;
}

/**
 * Slow read/upload work owns a separate checkpoint lock; only publication needs the study lock.
 * This fallback copy tolerates running applications and records no evidence: recovery
 * fingerprints whatever sources it restores, so nothing here can pass a stage.
 */
async function checkpointDirtyStudy(
  store: LearningStore,
  captured: Study,
  besideApplication: boolean,
): Promise<MaintenanceOutcome> {
  const environmentId = captured.environment_id!;
  const unchanged = (current: Study) =>
    current.environment_id === environmentId &&
    current.revision === captured.revision &&
    current.workspace_dirty_at?.getTime() === captured.workspace_dirty_at?.getTime() &&
    current.archive_discard?.environmentId !== environmentId &&
    !current.idle_turn_cleanup &&
    !current.evaluation &&
    (!current.environment_recovery || current.environment_recovery.requestId === environmentId);
  try {
    await store.periodicCheckpoint(captured.id, async (publish) => {
      const current = await store.get(captured.id, captured.owner_id);
      if (
        !unchanged(current) ||
        (await activeStudyTurns(store, current.id, current.owner_id)).rows.length
      )
        return;
      const service = await SandboxService.forLearningMaintenance(
        current.id,
        current.owner_id,
        environmentId,
      );
      await withLearningWorkspaceAccess(
        {
          ownerId: current.owner_id,
          workspaceId: learningWorkspaceId(current.id),
          environmentIds: () => [environmentId],
          operations: ['checkpoint'],
        },
        async () => {
          const signal = AbortSignal.timeout(CHECKPOINT_TIMEOUT_MS);
          await service.renewForCheckpoint(environmentId, signal);
          await service.assertRecordedWorkspaceIdle(environmentId, { allowApplications: true });
          const snapshot = await checkpointStep('snapshot', () =>
            fileSnapshot(service, current, signal, { allowApplications: true }),
          );
          const previous = await service.checkpoint(environmentId);
          const prepared = await checkpointStep('archive', () =>
            service.prepareWorkspaceCheckpoint(environmentId, previous?.revision ?? 0, signal, {
              renew: false,
              allowApplications: true,
            }),
          );
          try {
            await publish(async () => {
              const latest = await store.get(current.id, current.owner_id);
              if (
                !unchanged(latest) ||
                (await activeStudyTurns(store, latest.id, latest.owner_id)).rows.length
              )
                throw new SandboxError(
                  'CHECKPOINT_CHANGED',
                  409,
                  'Workspace changed during checkpoint.',
                );
              checkpointRecovery(latest, prepared.checkpoint.revision, snapshot.fingerprint);
              await prepared.commit((tx) => store.saveEnvironmentRecovery(latest, tx));
            });
          } finally {
            await prepared.discard().catch(() => {});
          }
        },
      );
    });
  } catch (error) {
    if (localMaintenanceAdmissionBusy(error)) return 'local-admission-deferred';
    if (
      checkpointBusy(error) ||
      (error instanceof SandboxError &&
        (error.reason === 'STUDY_BUSY' || error.code === 'CHECKPOINT_CHANGED')) ||
      // A running application changed files during export. The next pass retries without a notice.
      (error instanceof CheckpointAttemptError && error.failure.reason === 'workspace-changed')
    )
      return;
    await store.exclusive(captured.id, async () => {
      const latest = await store.get(captured.id, captured.owner_id);
      if (!unchanged(latest)) return;
      await store.recordCheckpointFailure(latest, {
        environmentId,
        ...checkpointFailure(error),
        stage: error instanceof CheckpointAttemptError ? error.stage : 'archive',
        dirtyAt: latest.workspace_dirty_at?.toISOString() ?? null,
        firstIdleFailureAt: latest.checkpoint_failure?.firstIdleFailureAt ?? null,
        ...(besideApplication ? { besideApplication } : {}),
      });
    });
  }
}

async function maintenanceStore() {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const existing = await pool.query<{ ready: boolean }>(
    "SELECT to_regclass('pbl_v3_studies') IS NOT NULL AND to_regclass('sandbox_environments') IS NOT NULL AS ready",
  );
  if (!existing.rows[0]?.ready) return;
  const store = await LearningStore.open();
  await SandboxStore.open();
  return store;
}

interface MaintenanceClaim {
  id: string;
  owner_id: string;
  environment_id: string;
  claimed_at: string;
}

async function maintainClaim(
  store: LearningStore,
  row: MaintenanceClaim,
  maintain: typeof maintainStudy,
  executionsOnly: boolean,
): Promise<MaintenanceOutcome> {
  let outcome: MaintenanceOutcome = undefined;
  try {
    outcome = await maintain(store, row.id, row.owner_id, row.environment_id, executionsOnly);
  } catch (error) {
    if (localMaintenanceAdmissionBusy(error)) outcome = 'local-admission-deferred';
    else if (!(error instanceof SandboxError && [409, 429].includes(error.status)))
      console.warn('[pbl-lifecycle] Study reconciliation deferred', { studyId: row.id });
  }
  if (!outcome) return;
  // The shared wakeup sets the cadence. A running command must already be
  // eligible when it fires, even if another command scheduled it earlier.
  // Never release a newer replica's claim.
  const released = await store.pool.query(
    `UPDATE sandbox_environments
     SET maintenance_checked_at=statement_timestamp() - $3 * interval '1 millisecond'
     WHERE id=$1 AND maintenance_checked_at=$2::timestamptz`,
    [row.environment_id, row.claimed_at, PBL_LIFECYCLE_INTERVAL_MS],
  );
  if (released.rowCount) return outcome;
}

/** Two local worker slots survive timer ticks. Each tick has its own scan budget. */
export function createLearningLifecyclePass(
  maintain = maintainStudy,
  shutdown?: AbortSignal,
  wake?: () => void,
) {
  const inFlight = new Set<string>();
  let occupied = 0;
  let claimTail = Promise.resolve();
  const nextPass = (previousHandoffs: string[]) => ({
    previousHandoffs,
    handedOff: [] as string[],
    visited: new Set(inFlight),
    remaining: 100,
  });
  let pass = nextPass([]);

  async function claimDue(store: LearningStore, capacity: number, executionsOnly: boolean) {
    // A small pool may only admit one maintenance worker. Let that worker
    // drain the next execution instead of claiming it just to hand it off.
    const limit = Math.min(
      capacity,
      pass.remaining,
      executionsOnly ? store.admissionLimit('maintenance') : capacity,
    );
    // This also runs for claims waiting on claimTail. Work already submitted
    // to PostgreSQL can finish, so each stamped row is actually maintained.
    if (!limit || shutdown?.aborted) return [];
    pass.remaining -= limit;
    const { rows } = await store.pool.query<MaintenanceClaim>(
      `WITH candidates AS (
         SELECT s.id,s.owner_id,e.id AS environment_id FROM sandbox_environments e
         JOIN pbl_v3_studies s ON s.id=substr(e.workspace_id,5) AND s.owner_id=e.owner_id
         WHERE e.workspace_id LIKE 'pbl-%' AND e.state<>'destroyed'
         AND (e.id=s.environment_id OR e.id=s.environment_recovery->>'requestId')
         AND (NOT $5::boolean OR (e.id=s.environment_id AND s.evaluation->>'id' IS NOT NULL))
         AND (e.maintenance_checked_at IS NULL
           OR e.maintenance_checked_at <= statement_timestamp() - $1 * interval '1 millisecond')
         AND e.id <> ALL($2::text[])
         -- Handoffs are backdated one interval. Resume directly after two more intervals.
         AND (e.id <> ALL($4::text[]) OR
           e.maintenance_checked_at <= statement_timestamp() - 3 * ($1 * interval '1 millisecond'))
         ORDER BY e.maintenance_checked_at NULLS FIRST,e.id LIMIT $3 FOR UPDATE OF e SKIP LOCKED)
       UPDATE sandbox_environments e SET maintenance_checked_at=clock_timestamp()
         FROM candidates c WHERE e.id=c.environment_id
         RETURNING c.id,c.owner_id,e.id AS environment_id,e.maintenance_checked_at::text AS claimed_at`,
      [PBL_LIFECYCLE_INTERVAL_MS, [...pass.visited], limit, pass.previousHandoffs, executionsOnly],
    );
    for (const row of rows) {
      inFlight.add(row.environment_id);
      pass.visited.add(row.environment_id);
    }
    return rows;
  }

  function claim(store: LearningStore, capacity: number, executionsOnly: boolean) {
    // Submit each claim after the preceding result has populated the local
    // exclusion set. Only the short database claim is serialized.
    const result = claimTail.then(() => claimDue(store, capacity, executionsOnly));
    claimTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  return async (executionsOnly = false) => {
    if (shutdown?.aborted) return;
    const capacity = 2 - occupied;
    if (!capacity && executionsOnly) return wake?.();
    pass = nextPass(pass.handedOff);
    if (!capacity) return;
    occupied += capacity;
    // Reserve before opening the store or claiming rows. A tick during either
    // operation can only use genuinely vacant slots.
    const initial = maintenanceStore().then(async (store) =>
      store ? { store, rows: await claim(store, capacity, executionsOnly) } : undefined,
    );
    let executionPending = false;
    const workers = await Promise.allSettled(
      Array.from({ length: capacity }, async (_, slot) => {
        try {
          const batch = await initial;
          if (!batch) return;
          const { store, rows } = batch;
          let row = rows[slot];
          while (row) {
            try {
              const outcome = await maintainClaim(store, row, maintain, executionsOnly);
              if (outcome === 'execution-pending') executionPending = true;
              if (outcome === 'local-admission-deferred') pass.handedOff.push(row.environment_id);
            } finally {
              inFlight.delete(row.environment_id);
            }
            [row] = await claim(store, 1, executionsOnly);
          }
        } finally {
          occupied--;
        }
      }),
    );
    if (executionPending) wake?.();
    for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;
  };
}

export function maintainLearningEnvironments(maintain = maintainStudy) {
  return createLearningLifecyclePass(maintain)();
}
