import 'server-only';
import type { PoolClient } from 'pg';
import type { SandboxService } from '@/lib/server/sandbox/service';
import { sandboxConflict } from '@/lib/sandbox/errors';
import { fileSnapshot, projectFor, requireEnvironment, stageFor, stageKey } from './runtime';
import type { LearningStore, Study } from './store';
import { checkpointFailure } from '@/lib/server/sandbox/checkpoint-errors';
import { invalidateWorkspace } from './runtime';
import { currentBuildCommand } from './build-command';
import { studyTransaction, type StudyAdmission } from './commands';

type BuildFence = (db: PoolClient) => Promise<void>;

export const FORMAL_TEST_TIMEOUT_MS = 60_000;

/** Absence of a reservation is definitive; lost start acknowledgements have a command row. */
export async function executionCommand(store: LearningStore, row: Study, service: SandboxService) {
  const evaluation = row.evaluation!;
  const environmentId = requireEnvironment(row);
  const found = await store.pool.query<{ overdue: boolean }>(
    `SELECT created_at + ($3 * interval '1 millisecond') <= clock_timestamp() AS overdue
       FROM sandbox_commands WHERE environment_id=$1 AND id=$2`,
    [environmentId, evaluation.id, FORMAL_TEST_TIMEOUT_MS],
  );
  if (!found.rows.length) return null;
  return service.command(environmentId, evaluation.id, undefined, {
    settleUnclaimed: evaluation.purpose !== 'compile' && found.rows[0].overdue,
  });
}

export async function executionSnapshot(service: SandboxService, row: Study) {
  try {
    // The command has settled. Compare the saved version without disturbing a
    // healthy application; the execution's write fence belonged to dispatch.
    return await fileSnapshot(service, row, undefined, { allowApplications: true });
  } catch (error) {
    if (checkpointFailure(error).reason === 'source-limit') return null;
    throw error;
  }
}

export async function startBuild(
  store: LearningStore,
  row: Study,
  service: SandboxService,
  id: string,
  fence?: BuildFence,
  admission?: StudyAdmission,
) {
  const stage = stageFor(row),
    command = projectFor(row).buildCommand;
  if (
    row.state.status === 'completed' ||
    !(
      (stage.kind === 'produce' && stage.writes === 'code') ||
      (stage.kind === 'check' &&
        stage.checker === 'tests' &&
        row.state.collected[row.state.position.milestoneId!]?.remediation?.target === 'coder')
    ) ||
    !command
  )
    throw sandboxConflict('No build is installed for this stage.');
  if (row.evaluation && (row.evaluation.purpose !== 'compile' || row.evaluation.id !== id))
    throw sandboxConflict('Collect the pending execution before starting another build.');
  if (row.evaluation)
    return service.startCommand(requireEnvironment(row), {
      requestId: id,
      command: row.evaluation.buildCommand ?? command,
      timeoutMs: 60_000,
    });
  const snapshot = await fileSnapshot(service, row);
  const currentCommand = currentBuildCommand(projectFor(row), Object.keys(snapshot.files))!;
  row.evaluation ??= {
    id,
    fingerprint: snapshot.fingerprint,
    stageKey: stageKey(row),
    startedAt: new Date().toISOString(),
    purpose: 'compile',
    buildCommand: currentCommand,
  };
  Object.assign(
    row,
    await studyTransaction(store, admission, async (db) => {
      await fence?.(db);
      await db.query(
        'UPDATE sandbox_environments SET maintenance_checked_at=NULL WHERE id=$1 AND owner_id=$2',
        [requireEnvironment(row), row.owner_id],
      );
      return store.commit(db, row, { state: row.state, events: [] });
    }),
  );
  return service.startCommand(requireEnvironment(row), {
    requestId: id,
    command: currentCommand,
    timeoutMs: 60_000,
  });
}
export async function collectBuild(
  store: LearningStore,
  row: Study,
  service: SandboxService,
  fence?: BuildFence,
) {
  const execution = row.evaluation;
  if (execution?.purpose !== 'compile') throw sandboxConflict('No build is awaiting collection.');
  const result = await executionCommand(store, row, service);
  if (!result) {
    row.evaluation = null;
    Object.assign(
      row,
      await store.transaction(async (db) => {
        await fence?.(db);
        return store.commit(db, row, invalidateWorkspace(row));
      }),
    );
    return { stale: true, interrupted: true };
  }
  if (['starting', 'running', 'unknown'].includes(result.state)) return { pending: true };
  const snapshot = await executionSnapshot(service, row);
  if (!snapshot) {
    row.evaluation = null;
    Object.assign(
      row,
      await store.transaction(async (db) => {
        await fence?.(db);
        return store.commit(db, row, invalidateWorkspace(row));
      }),
    );
    return { stale: true, interrupted: true };
  }
  const evidence = {
    kind: 'compile',
    revision: row.revision,
    commandId: execution.id,
    stageKey: execution.stageKey,
    fingerprint: execution.fingerprint,
    passed:
      result.state === 'exited' &&
      result.exitCode === 0 &&
      snapshot.fingerprint === execution.fingerprint &&
      stageKey(row) === execution.stageKey,
    output: (result.stdout + '\n' + result.stderr).slice(0, 8000),
  };
  row.evaluation = null;
  Object.assign(
    row,
    await store.transaction(async (db) => {
      await fence?.(db);
      await db.query(
        'INSERT INTO pbl_v3_commands(study_id,id,hash,result,stage_key) VALUES($1,$2,$3,$4,$5) ON CONFLICT(study_id,id) DO UPDATE SET result=EXCLUDED.result',
        [
          row.id,
          `build:${execution.id}`,
          execution.fingerprint,
          JSON.stringify(evidence),
          execution.stageKey,
        ],
      );
      return store.commit(db, row, { state: row.state, events: [] });
    }),
  );
  return evidence;
}
export async function assertBuilt(store: LearningStore, row: Study, fingerprint: string) {
  if (!(await isBuilt(store, row, fingerprint)))
    throw sandboxConflict('Run and collect a successful build of the current files before review.');
}

export async function isBuilt(store: LearningStore, row: Study, fingerprint: string) {
  const stage = stageFor(row);
  if (stage.kind !== 'produce' || !stage.compileBeforeReview) return true;
  const result = await store.pool.query<{ passed: string }>(
    "SELECT result->>'passed' AS passed FROM pbl_v3_commands WHERE study_id=$1 AND stage_key=$2 AND result->>'kind'='compile' AND result->>'fingerprint'=$3 ORDER BY (result->>'revision')::integer DESC LIMIT 1",
    [row.id, stageKey(row), fingerprint],
  );
  return result.rows[0]?.passed === 'true' && !row.evaluation;
}
