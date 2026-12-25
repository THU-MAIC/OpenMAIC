import 'server-only';
import type { WithTransaction } from '@openmaic/storage/document/pg';
import type { PoolClient } from 'pg';
import { notifyDurableAgentEvent } from '@/lib/server/agent-runtime/event-notify-bus';
import { recordLearningEvidence } from './evidence';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { projectEditAccess } from '@/lib/pbl/v3/edit-access';
import type { ApplicationRuntimeSnapshot, LearningWorkbench } from '@/lib/pbl/v3/workbench';
import { allowedStudentActions } from '@/lib/pbl/v3/domain/orchestration/transition';
import { SandboxError, sandboxConflict, sandboxInvalid } from '@/lib/sandbox/errors';
import { SandboxService } from '@/lib/server/sandbox/service';
import type { WorkspaceStopTargets } from '@/lib/server/sandbox/store';
import {
  learningWorkspaceId,
  withLearningWorkspaceAccess,
  type WorkspaceMutation,
} from '@/lib/server/sandbox/managed-workspace';
import { LearningStore, type Study } from './store';
import { studyTransaction, type StudyAdmission } from './commands';
import { authorizeStudy } from './study-access';
import {
  busy,
  digest,
  invalidateWorkspace,
  projectFor,
  requireEnvironment,
  stageFor,
  stageKey,
} from './runtime';
import { applicationCommand, applicationSourceSequence, lastApplicationRun } from './application';
import { assertProjectSource, projectFiles } from './workspace-files';
import { touchEnvironment, assertEnvironmentReady, assertEnvironmentWritable } from './environment';

async function permissions(store: LearningStore, row: Study) {
  const stage = stageFor(row),
    project = projectFor(row);
  const access = projectEditAccess({
    state: row.state,
    stage,
    actions: allowedStudentActions(project.definition, row.state),
    busy: await busy(store, row),
    evaluation: row.evaluation,
  });
  const canEdit = access.canEdit;
  const planning = access.mode === 'plan';
  return {
    canEdit,
    editReason: access.reason,
    planning,
    canManageFiles: canEdit && !planning && !!project.sourceRoots?.length,
    canRun: canEdit && !planning,
  };
}
export async function workbenchView(
  principal: OwnerPrincipal,
  id: string,
  options: { passive?: boolean } = {},
): Promise<LearningWorkbench> {
  const store = await LearningStore.open(principal),
    row = await store.get(id, principal.ownerId),
    service = await SandboxService.forOwner(principal);
  assertEnvironmentReady(
    options.passive
      ? await service.get(requireEnvironment(row))
      : await touchEnvironment(store, row, service, false),
  );
  const environmentId = requireEnvironment(row),
    policy = await permissions(store, row);
  const recorded = await service.listCommands(environmentId);
  const stoppedApplicationRunIds = recorded
    .filter(
      (command) =>
        command.purpose === 'application' &&
        ['exited', 'cancelled', 'timed_out', 'failed'].includes(command.state),
    )
    .map((command) => command.id);
  const commands = [];
  for (const command of recorded
    .filter((command) => command.purpose !== 'application')
    .slice(0, 20))
    commands.push(await service.command(environmentId, command.id));
  const terminals = [];
  for (const terminal of await service.listTerminals(environmentId))
    terminals.push(await service.terminal(environmentId, terminal.id));
  const epoch = await service.workspaceEpoch(environmentId);
  let applicationRuntime: ApplicationRuntimeSnapshot | undefined;
  if (projectFor(row).application) {
    const run = await lastApplicationRun(store, row);
    const current = run?.epoch === epoch ? run : undefined;
    // Observe only the current supervised application. Older command receipts may
    // belong to a retired run, and the absence of a startup reservation is not liveness.
    const stopping = current && (await service.applicationStopping(environmentId));
    // A failed provider read is unknown. Keep the classroom stream available.
    const process =
      current && !stopping
        ? await applicationCommand(store, row, current, service, AbortSignal.timeout(5_000)).catch(
            () => null,
          )
        : null;
    const assessment = row.evaluation;
    let blockedBy: ApplicationRuntimeSnapshot['blockedBy'];
    if (assessment && !assessment.isolatedSources)
      blockedBy = assessment.purpose === 'compile' ? 'command' : 'assessment';
    else if (
      stopping ||
      commands.some(
        (command) =>
          command.id !== assessment?.id &&
          ['starting', 'running', 'unknown'].includes(command.state),
      )
    )
      blockedBy = 'command';
    else if (terminals.some((terminal) => terminal.state !== 'closed')) blockedBy = 'terminal';
    applicationRuntime = {
      sourceSequence: await applicationSourceSequence(store, id),
      ...(current && { runId: current.commandId, runState: process?.state ?? 'unknown' }),
      ...(blockedBy && { blockedBy }),
      launchPaused: !!assessment || !!blockedBy,
    };
  }
  return {
    environmentId,
    revision: row.revision,
    epoch,
    ...(applicationRuntime && { applicationRuntime }),
    ...policy,
    ...(stoppedApplicationRunIds.length ? { stoppedApplicationRunIds } : {}),
    commands,
    terminals,
  };
}
export interface WorkbenchCommand {
  id: string;
  revision: number;
  environmentId: string;
  epoch?: number;
  action: string;
  path?: string;
  destination?: string;
  expectedHash?: string;
  text?: string;
  commandId?: string;
  terminalId?: string;
  data?: string;
  cols?: number;
  rows?: number;
}

/** Only resume the targets of a stop whose owner and request key were verified. */
export async function resumeStudyStop(
  store: LearningStore,
  admission: StudyAdmission,
  id: string,
  request: { environmentId: string; runId?: string },
) {
  const { principal, command } = admission;
  if (command.action === 'application.stop') {
    if (!request.runId) throw sandboxInvalid('An application run is required.');
    const service = await SandboxService.forOwner(principal);
    return service.stopApplications(request.environmentId, undefined, { runId: request.runId });
  }
  const pendingId = 'workspace-stop:' + command.key;
  const { rows } = await store.pool.query<{ result: WorkspaceStopTargets }>(
    'SELECT result FROM pbl_v3_commands WHERE study_id=$1 AND id=$2',
    [id, pendingId],
  );
  if (!rows[0]) return;
  const service = await SandboxService.forOwner(principal);
  await service.resumeWorkspaceStop(request.environmentId, rows[0].result);
  await finishWorkspaceStop(store, id, pendingId);
}

async function finishWorkspaceStop(store: LearningStore, id: string, pendingId?: string) {
  if (pendingId)
    await store.pool.query('DELETE FROM pbl_v3_commands WHERE study_id=$1 AND id=$2', [
      id,
      pendingId,
    ]);
  await notifyDurableAgentEvent(store.pool, { kind: 'session', sessionId: id });
}

/** Uses the same study lock, command receipts and sandbox service as the teaching runtime. */
export async function workbenchCommand(
  principal: OwnerPrincipal,
  id: string,
  command: WorkbenchCommand,
  admission?: StudyAdmission,
) {
  if (
    !command ||
    typeof command !== 'object' ||
    !/^[a-f0-9-]{36}$/.test(command.id ?? '') ||
    !Number.isSafeInteger(command.revision) ||
    command.revision < 0 ||
    typeof command.environmentId !== 'string'
  )
    throw sandboxInvalid('A request ID, environment and revision are required.');
  const store = await LearningStore.open(principal);
  let row = await store.get(id, principal.ownerId);
  const service = await SandboxService.forOwner(principal);
  if (row.environment_id !== command.environmentId)
    throw sandboxConflict(
      'The learning environment changed. Refresh before continuing.',
      'ENVIRONMENT_CHANGED',
    );
  // Closing/cancelling is control traffic; it must not wait behind a stalled writer.
  if (command.action === 'stop') {
    // Commit the original IDs with the epoch and receipt, before contacting the provider.
    const pendingId = admission && 'workspace-stop:' + command.id;
    await service.stopWorkspace(command.environmentId, command.epoch, (apply) =>
      studyTransaction(store, admission, async (db) => {
        const targets = await apply(db);
        if (pendingId)
          await db.query(
            'INSERT INTO pbl_v3_commands(study_id,id,hash,result,stage_key) VALUES($1,$2,$3,$4,$5)',
            [
              id,
              pendingId,
              digest(JSON.stringify(command)),
              JSON.stringify(targets),
              stageKey(row),
            ],
          );
        return targets;
      }),
    );
    await finishWorkspaceStop(store, id, pendingId);
    return { stopped: true };
  }
  if (command.action === 'input') {
    if (typeof command.terminalId !== 'string') throw sandboxInvalid('A terminal is required.');
    return withLearningWorkspaceAccess(
      {
        ownerId: principal.ownerId,
        workspaceId: learningWorkspaceId(id),
        environmentIds: () => [command.environmentId],
        operations: ['terminal'],
      },
      () =>
        service.updateTerminal(
          command.environmentId,
          command.terminalId!,
          command.data !== undefined
            ? { action: 'input', data: command.data }
            : { action: 'resize', cols: command.cols, rows: command.rows },
          async () => {
            const current = await store.get(id, principal.ownerId);
            if (current.environment_id !== command.environmentId)
              throw sandboxConflict('The learning environment changed.', 'ENVIRONMENT_CHANGED');
            if (!(await permissions(store, current)).canRun)
              throw sandboxConflict(
                'Terminal input is unavailable at this stage.',
                'WORKBENCH_ACCESS_DENIED',
              );
            await assertEnvironmentWritable(store, id, principal.ownerId, command.environmentId);
            // A PTY has no replay log. Consume the key immediately before dispatch,
            // without storing keystrokes or holding a transaction over the network.
            if (admission) await studyTransaction(store, admission, async () => undefined);
          },
        ),
    );
  }
  if (
    ['run', 'terminal'].includes(command.action) &&
    (!Number.isSafeInteger(command.epoch) || command.epoch! < 0)
  )
    throw sandboxInvalid('An observed workspace generation is required.');
  return store.exclusive(id, async () => {
    row = await store.get(id, principal.ownerId);
    if (row.environment_id !== command.environmentId)
      throw sandboxConflict('The learning environment changed.', 'ENVIRONMENT_CHANGED');
    const policy = await permissions(store, row),
      project = projectFor(row),
      environmentId = requireEnvironment(row);
    if (
      ['run', 'terminal'].includes(command.action) &&
      (await service.workspaceEpoch(environmentId)) !== command.epoch
    )
      throw sandboxConflict('Workspace was stopped. Retry the operation.', 'WORKSPACE_STOPPED');
    assertEnvironmentReady(await touchEnvironment(store, row, service));
    const receiptId = `workbench:${command.id}`,
      hash = digest(JSON.stringify(command));
    const receipt = (
      await store.pool.query<{ hash: string; result: unknown; stage_key: string }>(
        'SELECT hash,result,stage_key FROM pbl_v3_commands WHERE study_id=$1 AND id=$2',
        [id, receiptId],
      )
    ).rows[0];
    if (receipt) {
      if (receipt.hash !== hash)
        throw sandboxConflict(
          'This request ID was used for another operation.',
          'PROGRESS_CHANGED',
        );
      if (receipt.result !== null) return receipt.result;
      if (receipt.stage_key !== stageKey(row))
        throw sandboxConflict('This operation belongs to an earlier stage.', 'PROGRESS_CHANGED');
    } else if (row.revision !== command.revision)
      throw sandboxConflict('Progress changed. Refresh before continuing.', 'PROGRESS_CHANGED');
    const fileAction = ['create', 'delete', 'rename'].includes(command.action);
    if (fileAction) {
      if (!policy.canManageFiles)
        throw sandboxConflict(
          'File management is unavailable at this stage.',
          'WORKBENCH_ACCESS_DENIED',
        );
      assertProjectSource(project, command.path);
      if (command.path === 'PLAN.md')
        throw sandboxConflict('Keep the project plan.', 'WORKBENCH_ACCESS_DENIED');
      if (command.action === 'rename') {
        assertProjectSource(project, command.destination);
        if (command.destination === 'PLAN.md')
          throw sandboxConflict('The project plan cannot be replaced.', 'WORKBENCH_ACCESS_DENIED');
      }
      if (
        command.action === 'create' &&
        (await projectFiles(service, environmentId, project)).length >= 256
      )
        throw sandboxInvalid(
          'Learning projects support at most 256 source files.',
          'PBL_SOURCE_COUNT',
        );
    } else if (['run', 'terminal'].includes(command.action)) {
      if (!policy.canRun)
        throw sandboxConflict(
          'Stop at the current teaching review before using the terminal or running an application.',
          'WORKBENCH_ACCESS_DENIED',
        );
    } else throw sandboxInvalid('Unknown workbench operation.');
    const operation: WorkspaceMutation = fileAction
      ? 'write'
      : command.action === 'run'
        ? 'command'
        : 'terminal';
    if (
      command.action === 'run' &&
      (typeof command.text !== 'string' || !command.text.trim() || command.text.length > 16000)
    )
      throw sandboxInvalid('Enter a command of at most 16000 characters.');
    const invalidate = async (db: PoolClient) => {
      if (!receipt)
        await db.query(
          'INSERT INTO pbl_v3_commands(study_id,id,hash,result,stage_key) VALUES($1,$2,$3,NULL,$4)',
          [id, receiptId, hash, stageKey(row)],
        );
      row = await store.commit(db, row, invalidateWorkspace(row, command.path));
    };
    // Commit the receipt and revision only with a successful sandbox reservation.
    // The provider is called after this transaction, never on a rejected request.
    const reserve: WithTransaction = (apply) =>
      studyTransaction(store, admission, async (db) => {
        const reserved = await apply(db);
        await invalidate(db);
        return reserved;
      });
    const result = await withLearningWorkspaceAccess(
      {
        ownerId: principal.ownerId,
        workspaceId: learningWorkspaceId(id),
        environmentIds: () => [row.environment_id],
        operations: [operation],
        preserveApplications: command.action === 'save' && command.path === 'PLAN.md',
      },
      async () => {
        if (fileAction)
          return service.mutateFile(
            environmentId,
            {
              action: command.action as 'create' | 'delete' | 'rename',
              path: command.path!,
              destination: command.destination,
              expectedHash: command.expectedHash,
              text: command.text,
            },
            () => studyTransaction(store, admission, invalidate),
          );
        if (command.action === 'run') {
          return service.startCommand(
            environmentId,
            {
              requestId: command.id,
              command: command.text!,
              timeoutMs: Math.min(300000, (await service.capabilities()).lifetimeMs),
            },
            command.epoch,
            reserve,
          );
        }
        if (command.action === 'terminal') {
          return service.createTerminal(
            environmentId,
            {
              requestId: command.id,
              cols: 100,
              rows: 28,
            },
            command.epoch,
            reserve,
          );
        }
        throw sandboxInvalid('Unknown workbench operation.');
      },
    );
    if (fileAction || command.action === 'run' || command.action === 'terminal')
      await recordLearningEvidence(
        store.pool,
        row,
        'learner',
        fileAction ? 'file-edit' : 'workspace-run',
        {
          action: command.action,
          path: command.path,
          destination: command.destination,
          text: command.text,
          requestId: command.id,
        },
      );
    await store.pool.query('UPDATE pbl_v3_commands SET result=$3 WHERE study_id=$1 AND id=$2', [
      id,
      receiptId,
      JSON.stringify(result),
    ]);
    await notifyDurableAgentEvent(store.pool, { kind: 'session', sessionId: id });
    return result;
  });
}

/** A terminal belongs to this learner's current environment, even on reconnect. */
export async function workbenchTerminal(
  principal: OwnerPrincipal,
  id: string,
  environmentId: string,
  terminalId: string,
  signal: AbortSignal,
) {
  const row = await (await LearningStore.open(principal)).get(id, principal.ownerId);
  if (row.environment_id !== environmentId)
    throw sandboxConflict('The learning environment changed.', 'ENVIRONMENT_CHANGED');
  const service = await SandboxService.forOwner(principal);
  const stream = await service.terminalStream(environmentId, terminalId, signal);
  // Recheck before forwarding new output after a pause, and once a second
  // during a burst. A quiet terminal needs no timer or database polling.
  let checkAt = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        if (Date.now() >= checkAt) {
          try {
            const current = await authorizeStudy(principal, id);
            if (current.environmentId !== environmentId) return controller.terminate();
          } catch (error) {
            if (error instanceof SandboxError && error.status === 404)
              return controller.terminate();
            throw error;
          }
          checkAt = Date.now() + 1_000;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}
