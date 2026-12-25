import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { WithTransaction } from '@openmaic/storage/document/pg';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { ApplicationObservation } from '@/lib/pbl/v3/application';
import { SandboxService } from '@/lib/server/sandbox/service';
import {
  learningWorkspaceId,
  withLearningWorkspaceAccess,
} from '@/lib/server/sandbox/managed-workspace';
import { previewConfig } from '@/lib/server/sandbox/preview';
import { SandboxError, sandboxConflict, sandboxInvalid } from '@/lib/sandbox/errors';
import { LearningStore, type Study } from './store';
import { authorizeStudyWorker } from './study-access';
import { studyTransaction, type StudyAdmission } from './commands';
import { projectFor, readFiles, requireEnvironment, stageKey } from './runtime';
import {
  assertEnvironmentReady,
  assertEnvironmentWritable,
  environmentReleaseCommitted,
  touchEnvironment,
} from './environment';
import { projectFiles } from './workspace-files';
import type { InstalledProject } from './catalog';
import { applicationLaunchCommand, applicationProbeCommand } from './application-command';
import { additionalBuildSources } from './build-command';
export { applicationProbeCommand } from './application-command';

const active = (state: string) => ['starting', 'running', 'unknown'].includes(state);
export function applicationFingerprint(files: Record<string, string>) {
  const hash = createHash('sha256');
  for (const path of Object.keys(files)
    .filter((path) => path !== 'PLAN.md')
    .sort())
    hash.update(path + '\0' + files[path] + '\0');
  return hash.digest('hex');
}

/** The gateway has a signed grant, not a request-owner context or a teaching scope. */
export async function assertLearningPreview(
  ownerId: string,
  workspaceId: string,
  environmentId: string,
  port: number,
  document = false,
) {
  const store = await LearningStore.open();
  const row = await store.get(workspaceId.slice(4), ownerId);
  const project = projectFor(row);
  const application = project.application;
  if (!application || application.port !== port)
    throw new SandboxError('PBL_WORKSPACE_MANAGED', 409, 'Application access was revoked.');
  if (
    learningWorkspaceId(row.id) !== workspaceId ||
    row.environment_id !== environmentId ||
    environmentReleaseCommitted(row, environmentId)
  )
    throw sandboxConflict('Application access was revoked.', 'ENVIRONMENT_CHANGED');
  const path = application.frontendPath;
  if (!path) return;
  // A frontend refresh is a document read, never a write to the learner's workspace.
  if (document && row.project_reference?.assetId)
    return (await store.previewDocument(row, path)) ?? project.files[path];
  return project.files[path];
}

/** Only the authenticated gateway's coalesced, real-input signal calls this. Resolving/polling never does. */
export async function recordLearningPreviewActivity(
  ownerId: string,
  workspaceId: string,
  environmentId: string,
  port: number,
) {
  await assertLearningPreview(ownerId, workspaceId, environmentId, port);
  await (await LearningStore.open()).recordActivity(workspaceId.slice(4), ownerId);
}

interface ApplicationRun {
  environmentId: string;
  epoch: number;
  commandId: string;
  sourceHash: string;
  sourceSequence?: string;
  /** Java inputs are resolved once so a retry dispatches the original command. */
  launchCommand?: string;
  /** Absent on legacy receipts; new launches are ordered under the existing study lock. */
  launchSequence?: number;
  startedAt: string;
}
function launchCommand(project: InstalledProject, argv: string[], paths: readonly string[]) {
  const runtime = project.coursePackage?.descriptor.runtime;
  const sources =
    runtime?.profile === 'java'
      ? [
          ...(runtime.buildSources ??
            Object.keys(project.files).filter((path) => path.endsWith('.java'))),
          ...additionalBuildSources(project, paths, '.java'),
        ]
      : undefined;
  return applicationLaunchCommand(argv, sources);
}

export async function lastApplicationRun(
  store: LearningStore,
  row: Study,
): Promise<ApplicationRun | null> {
  const result = await store.pool.query<{ result: ApplicationRun }>(
    `SELECT result FROM pbl_v3_commands WHERE study_id=$1 AND id LIKE 'application:%'
       AND result->>'environmentId'=$2
       ORDER BY COALESCE((result->>'launchSequence')::bigint,0) DESC,
         result->>'startedAt' DESC,id DESC LIMIT 1`,
    [row.id, requireEnvironment(row)],
  );
  return result.rows[0]?.result ?? null;
}

/** Pure classroom/plan updates do not change the running application's inputs.
 * A workspace command may write arbitrary source. Its admission and subsequent
 * writer release both require reconciliation; only byte hashes decide a restart.
 */
export async function applicationSourceSequence(store: LearningStore, studyId: string) {
  const source = await store.pool.query<{ id: string }>(
    `SELECT id::text FROM pbl_v3_evidence WHERE study_id=$1 AND
       (kind='workspace-run' OR (kind='file-edit' AND detail->>'path' IS DISTINCT FROM 'PLAN.md'))
       ORDER BY pbl_v3_evidence.id DESC LIMIT 1`,
    [studyId],
  );
  return source.rows[0]?.id ?? '0';
}

/** A start intent can commit before its command reservation. Absence proves no dispatch. */
export async function applicationCommand(
  store: LearningStore,
  row: Study,
  run: ApplicationRun,
  service: SandboxService,
  signal?: AbortSignal,
) {
  const recorded = await store.pool.query(
    'SELECT id FROM sandbox_commands WHERE environment_id=$1 AND id=$2',
    [requireEnvironment(row), run.commandId],
  );
  return recorded.rows.length
    ? service.command(requireEnvironment(row), run.commandId, signal)
    : null;
}

/** Runs a fixed probe in a narrow command scope. Never starts an app. */
export async function inspectApplication(
  store: LearningStore,
  row: Study,
  service: SandboxService,
  signal?: AbortSignal,
  preview?: { run: ApplicationRun | null },
): Promise<ApplicationObservation> {
  const application = projectFor(row).application;
  if (!application) throw sandboxInvalid('This project does not declare an application.');
  const observedAt = new Date().toISOString(),
    environmentId = requireEnvironment(row);
  const run = preview ? preview.run : await lastApplicationRun(store, row);
  if (!run || run.epoch !== (await service.workspaceEpoch(environmentId)))
    return { observedAt, state: 'stopped' };
  const command = await applicationCommand(store, row, run, service, signal);
  if (!command) return { observedAt, state: 'stopped', commandState: 'not-started' };
  if (!active(command.state))
    return {
      observedAt,
      state:
        command.exitCode === 0 || ['cancelled', 'timed_out'].includes(command.state)
          ? 'stopped'
          : 'failed',
      commandState: command.state,
      exitCode: command.exitCode,
      output: (command.stdout + '\n' + command.stderr).slice(-2000).trim(),
    };
  const paths = await projectFiles(service, environmentId, projectFor(row), signal);
  const stdout = await service.observeApplication(
    environmentId,
    run.epoch,
    paths,
    application.port,
    application.healthPath,
    signal,
  );
  // The browser fences its observation after issuing the optional document grant.
  // A teaching tool must also discard a result from a run stopped during the probe.
  if (!preview) await service.assertApplicationObservation(environmentId, run.epoch, run.commandId);
  try {
    const data = z
      .object({ sourceHash: z.string(), httpStatus: z.number().int().optional() })
      .parse(JSON.parse(stdout));
    return {
      observedAt,
      state: data.httpStatus === undefined ? 'starting' : 'running',
      httpStatus: data.httpStatus,
      sourceChanged: data.sourceHash !== run.sourceHash,
      ...(preview ? { runId: run.commandId } : {}),
    };
  } catch {
    return { observedAt, state: 'unknown' };
  }
}

const requestBase = z
  .object({
    studyId: z.string().uuid(),
    id: z.string().uuid(),
    environmentId: z.string().uuid(),
    revision: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
  })
  .strict();
const requestSchema = z.discriminatedUnion('action', [
  requestBase.extend({ action: z.enum(['open', 'restart', 'status', 'frontend']) }),
  requestBase.extend({ action: z.literal('stop'), runId: z.string().uuid().optional() }),
  requestBase.extend({ action: z.literal('renew'), runId: z.string().uuid() }),
]);
type ApplicationRequest = z.infer<typeof requestSchema> & {
  sourceSequence?: string;
  /** Where the checked request came from: the page the preview answers to. */
  pageOrigin?: string;
};

async function assertApplicationBinding(
  store: LearningStore,
  row: Study,
  request: ApplicationRequest,
) {
  const stale =
    request.sourceSequence === undefined
      ? row.revision !== request.revision
      : (await applicationSourceSequence(store, row.id)) !== request.sourceSequence;
  if (row.environment_id !== request.environmentId || stale)
    throw sandboxConflict(
      'The learning workspace changed. Refresh before continuing.',
      'PROGRESS_CHANGED',
    );
  if (row.evaluation) throw sandboxConflict('Wait for the current assessment.', 'STUDY_BUSY');
}

async function observeCurrentApplication(
  store: LearningStore,
  row: Study,
  service: SandboxService,
  request: ApplicationRequest,
  issueDocument = false,
  expectedRunId = request.action === 'renew' ? request.runId : undefined,
): Promise<ApplicationObservation> {
  const environmentId = request.environmentId;
  const scope = {
    ownerId: row.owner_id,
    workspaceId: learningWorkspaceId(row.id),
    environmentIds: () => [environmentId],
    operations: issueDocument ? (['command', 'preview'] as const) : (['command'] as const),
  };
  const assertCurrent = async () => {
    const current = await store.get(row.id, row.owner_id);
    await assertApplicationBinding(store, current, request);
    await assertEnvironmentWritable(store, row.id, row.owner_id, environmentId);
    assertEnvironmentReady(await service.get(environmentId));
    if ((await service.workspaceEpoch(environmentId)) !== request.epoch)
      throw sandboxConflict(
        'Workspace was stopped. Refresh before continuing.',
        'WORKSPACE_STOPPED',
      );
  };
  return withLearningWorkspaceAccess(scope, async () => {
    await assertCurrent();
    const run = await lastApplicationRun(store, row);
    if (expectedRunId !== undefined && expectedRunId !== run?.commandId)
      throw sandboxConflict('The displayed application has changed.', 'PROGRESS_CHANGED');
    const observation = await inspectApplication(store, row, service, undefined, {
      run,
    });
    // A source writer can stop the application before it commits a new teaching revision.
    // Recheck the process as well as the revision and launch receipt.
    if (run && (observation.state === 'running' || observation.state === 'starting')) {
      const command = await applicationCommand(store, row, run, service);
      if (!command || !active(command.state))
        throw sandboxConflict(
          'The application changed during the status check.',
          'PROGRESS_CHANGED',
        );
    }
    if (request.action !== 'status' && observation.sourceChanged)
      throw sandboxConflict(
        'The saved sources changed during application startup.',
        'PROGRESS_CHANGED',
      );
    // Acquiring a provider-bound grant may take time. Fence that operation
    // together with the HTTP observation before handing the document to the browser.
    const preview =
      issueDocument && observation.state === 'running'
        ? await service.preview(
            environmentId,
            projectFor(row).application!.port,
            request.epoch,
            request.pageOrigin,
          )
        : undefined;
    await assertCurrent();
    const currentRun = await lastApplicationRun(store, row);
    if (currentRun?.commandId !== run?.commandId)
      throw sandboxConflict('The application changed during the status check.', 'PROGRESS_CHANGED');
    if (run && (observation.state === 'running' || observation.state === 'starting'))
      await service.assertApplicationObservation(environmentId, run.epoch, run.commandId);
    // A replay may observe a different run than the one its receipt launched.
    // Identify the cancelled process even if the workbench snapshot is still behind.
    if (request.action === 'open' && observation.commandState === 'cancelled' && run)
      return { ...observation, cancelledRunId: run.commandId };
    return preview ? { ...observation, preview } : observation;
  });
}

// The preview gateway reopens the study with the stored learner identity.
// Check that identity before starting a process or issuing a fresh grant.
async function applicationStudy(
  store: LearningStore,
  ownerId: string,
  request: ApplicationRequest,
) {
  const row = await store.get(request.studyId, ownerId);
  if (
    row.project_author &&
    row.project_author !== ownerId &&
    request.action !== 'stop' &&
    request.action !== 'status'
  )
    await authorizeStudyWorker(store.pool, ownerId, row.stage_id);
  return row;
}

// A retried launch can inspect only the run it originally started or attached
// to. Keep grants out of receipts and never send the launch to the provider again.
export async function observeApplicationLaunch(
  principal: OwnerPrincipal,
  store: LearningStore,
  request: ApplicationRequest,
) {
  const row = await applicationStudy(store, principal.ownerId, request);
  const { rows } = await store.pool.query<{ command_id: string }>(
    `SELECT result->>'commandId' AS command_id FROM pbl_v3_commands
     WHERE study_id=$1 AND id IN ($2,$3)`,
    [row.id, 'application:' + request.id, 'application-attach:' + request.id],
  );
  const commandId = rows[0]?.command_id;
  if (!commandId) throw sandboxConflict('The running application changed.', 'PROGRESS_CHANGED');
  return observeCurrentApplication(
    store,
    row,
    await SandboxService.forOwner(principal),
    request,
    !projectFor(row).application?.frontendPath,
    commandId,
  );
}

export async function applicationRequest(
  principal: OwnerPrincipal,
  input: unknown,
  sourceSequence?: string,
  pageOrigin?: string,
  admission?: StudyAdmission,
) {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success)
    throw sandboxInvalid('A current study, environment, revision and request ID are required.');
  if (sourceSequence !== undefined && !/^\d{1,20}$/.test(sourceSequence))
    throw sandboxInvalid('The application source sequence is invalid.');
  const request = { ...parsed.data, sourceSequence, pageOrigin },
    store = await LearningStore.open(principal);
  const row = await applicationStudy(store, principal.ownerId, request);
  if (request.action === 'frontend') {
    const application = projectFor(row).application;
    if (!application?.frontendPath)
      throw sandboxInvalid('This project has no standalone frontend.');
    if (row.environment_id !== request.environmentId)
      throw sandboxConflict('The learning environment changed.', 'ENVIRONMENT_CHANGED');
    // A document ticket does not start a process or depend on the teaching revision.
    await assertEnvironmentWritable(store, row.id, row.owner_id, request.environmentId);
    const service = await SandboxService.forOwner(principal);
    return withLearningWorkspaceAccess(
      {
        ownerId: row.owner_id,
        workspaceId: learningWorkspaceId(row.id),
        environmentIds: () => [request.environmentId],
        operations: ['preview'],
      },
      async () => ({
        observedAt: new Date().toISOString(),
        state: 'stopped' as const,
        preview: await service.preview(
          request.environmentId,
          application.port,
          request.epoch,
          pageOrigin,
        ),
      }),
    );
  }
  if (request.action === 'renew' || request.action === 'status') {
    const application = projectFor(row).application;
    if (!application) throw sandboxInvalid('This project does not declare an application.');
    const service = await SandboxService.forOwner(principal);
    if (request.action === 'renew') {
      if (application.frontendPath || request.sourceSequence === undefined)
        throw sandboxInvalid(
          'A current process-served application and source version are required.',
        );
      // Only replace the displayed run's document grant. The read-only probe and
      // grant must not extend compute retention or record learner activity.
      return observeCurrentApplication(store, row, service, request, true);
    }
    if (!application.frontendPath) {
      // Process-served previews also renew their lease. Neither renewal nor the remote
      // health probe may hold up a teaching command on the study's mutation lock.
      await assertApplicationBinding(store, row, request);
      assertEnvironmentReady(await touchEnvironment(store, row, service));
    }
    return observeCurrentApplication(store, row, service, request);
  }
  // A slow provider lease check must not hold the shared study mutation lock.
  const project = projectFor(row);
  if (!project.application) throw sandboxInvalid('This project does not declare an application.');
  await assertApplicationBinding(store, row, request);
  const environmentId = request.environmentId;
  const service = await SandboxService.forOwner(principal);
  await assertEnvironmentWritable(store, row.id, row.owner_id, environmentId);
  assertEnvironmentReady(await touchEnvironment(store, row, service));
  const result = await store.exclusive(request.studyId, async () => {
    const row = await store.get(request.studyId, principal.ownerId);
    const application = project.application!;
    await assertApplicationBinding(store, row, request);
    assertEnvironmentReady(await service.get(environmentId));
    if ((await service.workspaceEpoch(environmentId)) !== request.epoch)
      throw sandboxConflict(
        'Workspace was stopped. Refresh before continuing.',
        'WORKSPACE_STOPPED',
      );
    if (request.action === 'open' || request.action === 'restart') previewConfig();
    await assertEnvironmentWritable(store, row.id, row.owner_id, environmentId);
    const scope = {
      ownerId: row.owner_id,
      workspaceId: learningWorkspaceId(row.id),
      environmentIds: () => [environmentId],
      operations: ['command', 'preview'] as const,
    };
    return withLearningWorkspaceAccess(scope, async () => {
      let dispatch: (() => Promise<unknown>) | undefined;
      const launch = async (run: ApplicationRun, transaction?: WithTransaction) => {
        const body = {
          requestId: run.commandId,
          command:
            run.launchCommand ??
            launchCommand(
              project,
              application.argv,
              application.argv[0] === 'java'
                ? await projectFiles(service, environmentId, project)
                : [],
            ),
        };
        dispatch = await service.prepareApplicationCommand(
          environmentId,
          body,
          request.epoch,
          transaction,
        );
      };
      if (request.action === 'stop') {
        if (request.runId && (await lastApplicationRun(store, row))?.commandId !== request.runId)
          throw sandboxConflict('The running application changed.', 'PROGRESS_CHANGED');
        await service.stopApplications(environmentId, undefined, {
          runId: request.runId,
          beforeCancel: async () => {
            if (admission) await studyTransaction(store, admission, async () => undefined);
          },
        });
        return {
          observedAt: new Date().toISOString(),
          state: 'stopped',
        } satisfies ApplicationObservation;
      }
      // Admission is based on workspace occupancy and saved inputs, independent of teaching.
      await service.assertWorkspaceIdle(environmentId, undefined, { allowApplications: true });
      const paths = await projectFiles(service, environmentId, project);
      applicationProbeCommand(paths, application.port, application.healthPath);
      if (application.argv[0] === 'java') launchCommand(project, application.argv, paths);
      // A durable reservation precedes provider dispatch. A retry cannot restart a lost-ack command.
      const receiptId = `application:${request.id}`,
        // Keep the receipt hash interoperable with replicas that ignore the optional header.
        hash = createHash('sha256').update(JSON.stringify(parsed.data)).digest('hex');
      const receipt = (
        await store.pool.query<{ hash: string; result: ApplicationRun }>(
          'SELECT hash,result FROM pbl_v3_commands WHERE study_id=$1 AND id=$2',
          [row.id, receiptId],
        )
      ).rows[0];
      if (
        receipt &&
        (receipt.hash !== hash ||
          (receipt.result.sourceSequence !== undefined &&
            receipt.result.sourceSequence !== sourceSequence))
      )
        throw sandboxConflict('Request ID was reused with different input.');
      if (receipt && admission) return () => observeApplicationLaunch(principal, store, request);
      const previous = await lastApplicationRun(store, row);
      const previousCommand =
        previous && previous.epoch === request.epoch
          ? await applicationCommand(store, row, previous, service)
          : null;
      const running = previousCommand && active(previousCommand.state);
      const changed =
        !receipt &&
        running &&
        request.action === 'open' &&
        applicationFingerprint(
          await readFiles(service, row, project, undefined, { allowApplications: true }),
        ) !== previous!.sourceHash;
      if (!receipt && (request.action === 'restart' || !running || changed)) {
        await service.stopApplications(environmentId);
        const files = await readFiles(service, row);
        // Shutdown hooks can create sources too; check the quiesced snapshot.
        applicationProbeCommand(
          Object.keys(files).sort(),
          application.port,
          application.healthPath,
        );
        const run: ApplicationRun = {
          environmentId,
          epoch: request.epoch,
          commandId: request.id,
          sourceHash: applicationFingerprint(files),
          sourceSequence,
          ...(application.argv[0] === 'java'
            ? { launchCommand: launchCommand(project, application.argv, Object.keys(files)) }
            : {}),
          startedAt: new Date().toISOString(),
        };
        // Invalidate an in-flight archive even if this writer exits before publication.
        await store.markWorkspaceWriter(row);
        // Allocate in the existing receipt under the cross-process study lock.
        // Wall-clock timestamps (even identical ones) never order new launches.
        const reserve = (db: Pick<typeof store.pool, 'query'>) =>
          db.query(
            `INSERT INTO pbl_v3_commands(study_id,id,hash,result,stage_key)
               SELECT $1,$2,$3,$4::jsonb || jsonb_build_object(
                 'launchSequence',COALESCE(MAX((result->>'launchSequence')::bigint),0)+1),$5
               FROM pbl_v3_commands WHERE study_id=$1 AND id LIKE 'application:%'`,
            [row.id, receiptId, hash, JSON.stringify(run), stageKey(row)],
          );
        if (admission) {
          // Commit the launch intent and the sandbox reservation together. A
          // rejected reservation must not leave an unstartable run on replay.
          await launch(run, (apply) =>
            studyTransaction(store, admission, async (db) => {
              await reserve(db);
              return apply(db);
            }),
          );
        } else {
          await reserve(store.pool);
          await launch(run);
        }
      } else if (admission && previous) {
        // An open can attach to an earlier launch. This binding must not
        // count as another launch when resolving lastApplicationRun.
        await studyTransaction(store, admission, (db) =>
          db.query(
            'INSERT INTO pbl_v3_commands(study_id,id,hash,result,stage_key) VALUES($1,$2,$3,$4,$5)',
            [
              row.id,
              'application-attach:' + request.id,
              hash,
              JSON.stringify({ commandId: previous.commandId }),
              stageKey(row),
            ],
          ),
        );
      }
      if (receipt && previous?.commandId === receipt.result.commandId) {
        // A committed intent may not have dispatched yet. Fence archive publication again.
        await store.markWorkspaceWriter(row);
        await launch(receipt.result);
      }
      await store.recordActivity(row.id, row.owner_id);
      return async () => {
        if (dispatch)
          await withLearningWorkspaceAccess(scope, async () => {
            await assertEnvironmentWritable(store, row.id, row.owner_id, environmentId);
            await dispatch!();
          });
        return observeCurrentApplication(
          store,
          row,
          service,
          request,
          !application.frontendPath,
          admission ? (dispatch ? request.id : previous?.commandId) : undefined,
        );
      };
    });
  });
  return typeof result === 'function' ? result() : result;
}
