import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import type { WithTransaction } from '@openmaic/storage/document/pg';

import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  SandboxError,
  sandboxConflict,
  sandboxInvalid,
  sandboxNotFound,
} from '@/lib/sandbox/errors';
import {
  MAX_TEXT_FILE_BYTES,
  MAX_COMMAND_BYTES,
  MAX_ASSESSMENT_SCRIPT_BYTES,
  type SandboxProvider,
  type ProjectModelLaunch,
  type SandboxCommandResult,
  type DesktopAction,
} from '@/lib/sandbox/types';

import {
  assertWorkspaceMutation,
  isLearningWorkspace,
  dispatchWorkspaceMutation,
  preservesLearningApplications,
  verificationWorkspaceId,
  type WorkspaceMutation,
} from './managed-workspace';
import { issuePreviewGrant, previewAppOrigin, previewConfig, verifyPreviewGrant } from './preview';
import { WORKSPACE_ROOT, workspacePath } from './workspace-archive';
import {
  checkpointPolicy,
  CHECKPOINT_TIMEOUT_MS,
  CHECKPOINT_MIN_LIFETIME_MS,
} from './checkpoint-policy';
import { checkpointIO } from './checkpoint-errors';
import type { SandboxConfig } from './config';
import { resolvedSandboxConfig } from './settings';
import {
  publicEnvironment,
  SandboxStore,
  type PauseApplication,
  type SandboxRow,
  type WorkspaceStopTargets,
  type WorkspaceStopTransaction,
} from './store';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKSPACE = /^[A-Za-z0-9._:-]{1,128}$/;

export function assertSandboxId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !UUID.test(id))
    throw sandboxInvalid('A lowercase UUID is required.');
}

function assertPath(path: unknown): asserts path is string {
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.length > 4096 ||
    path.includes('\0')
  ) {
    throw sandboxInvalid('An absolute sandbox file path is required.');
  }
}

export class SandboxService {
  private constructor(
    private readonly ownerId: string,
    private readonly config: SandboxConfig,
    private readonly store: SandboxStore,
    private readonly provider: SandboxProvider,
    private readonly verification = false,
  ) {}

  /**
   * Any owner the deployment resolves may use sandboxes once the installation enables them.
   * The returned service is scoped to that owner: it never reaches another owner's resources.
   * Operators bound spend with ACCESS_CODE, `maxActivePerOwner`, `maxActive` and lifetimes.
   */
  static async forOwner(
    principal: OwnerPrincipal,
    policy?: { offline?: boolean; model?: boolean },
  ): Promise<SandboxService> {
    const config = await resolvedSandboxConfig();
    const { E2BCompatibleSandboxProvider } = await import('./providers/e2b-compatible');
    return new SandboxService(
      principal.ownerId,
      config,
      await SandboxStore.open(),
      new E2BCompatibleSandboxProvider(config, policy),
    );
  }

  /** Private, offline generation checks. No study, user-visible workspace, grants or preview tickets.
   * Share the requester's existing admission limits with their learning workspaces.
   */
  static async forProjectVerification(
    ownerId: string,
  ): Promise<
    Pick<
      SandboxService,
      | 'create'
      | 'destroy'
      | 'writeText'
      | 'readText'
      | 'startCommand'
      | 'startAssessmentCommand'
      | 'command'
    >
  > {
    previewConfig();
    const config = await resolvedSandboxConfig();
    const { E2BCompatibleSandboxProvider } = await import('./providers/e2b-compatible');
    return new SandboxService(
      ownerId,
      config,
      await SandboxStore.open(),
      new E2BCompatibleSandboxProvider(config, { offline: true }),
      true,
    );
  }

  /** Host maintenance of an existing study binding, without inventing a verified user identity.
   * The caller holds the study lock and grants only checkpoint/destroy workspace operations.
   */
  static async forLearningMaintenance(studyId: string, ownerId: string, environmentId: string) {
    const store = await SandboxStore.open();
    await store.assertLearningBinding(studyId, ownerId, environmentId);
    const config = await resolvedSandboxConfig();
    const { E2BCompatibleSandboxProvider } = await import('./providers/e2b-compatible');
    return new SandboxService(ownerId, config, store, new E2BCompatibleSandboxProvider(config));
  }

  /** An explicit, expiring delegation created by an authenticated sandbox owner. */
  async grantSession(id: string, sessionId: unknown, writes: unknown, commands: unknown) {
    if (
      typeof sessionId !== 'string' ||
      sessionId.length > 256 ||
      typeof writes !== 'boolean' ||
      typeof commands !== 'boolean'
    )
      throw sandboxInvalid('Expected a session ID and explicit write/command grants.');
    await this.mutation(id, 'delegate');
    const { getAgentSessionStore } = await import('@/lib/server/agent-runtime/store');
    const session = await (await getAgentSessionStore()).getSession(sessionId);
    if (!session || session.ownerId !== this.ownerId)
      throw new SandboxError('SANDBOX_SESSION_FORBIDDEN', 403, 'Session is unavailable.');
    const row = await this.running(id);
    await this.store.grantSession(row, sessionId, randomUUID(), writes, commands);
    return { granted: true, durationSeconds: 3600 };
  }

  async revokeSession(sessionId: string) {
    await this.store.revokeSession(this.ownerId, sessionId);
    return { revoked: true };
  }

  /** No stored owner is promoted into a verified principal. A durable explicit delegation is required. */
  static async forAgentSession(sessionId: string, ownerId: string, grantId: string) {
    const config = await resolvedSandboxConfig();
    const store = await SandboxStore.open();
    const grant = await store.sessionGrant(sessionId, ownerId);
    const { getAgentSessionStore } = await import('@/lib/server/agent-runtime/store');
    const session = await (await getAgentSessionStore()).getSession(sessionId);
    if (!grant || grant.grant_id !== grantId || !session || session.ownerId !== ownerId)
      throw new SandboxError(
        'SANDBOX_GRANT_EXPIRED',
        403,
        'Sandbox access expired or was revoked. Renew it from the project workspace.',
      );
    const { E2BCompatibleSandboxProvider } = await import('./providers/e2b-compatible');
    const service = new SandboxService(
      ownerId,
      config,
      store,
      new E2BCompatibleSandboxProvider(config),
    );
    await service.running(grant.environment_id);
    return service;
  }

  private async binding(id: string): Promise<SandboxRow> {
    assertSandboxId(id);
    const row = await this.store.get(this.ownerId, id);
    if (this.verification !== (row.workspace_id === verificationWorkspaceId(id)))
      throw sandboxNotFound();
    if (row.connection_fingerprint !== this.config.fingerprint) {
      throw sandboxConflict(
        'This environment belongs to a different provider configuration. Restore that configuration to manage it.',
      );
    }
    return row;
  }

  private async mutation(id: string, operation: WorkspaceMutation) {
    const row = await this.binding(id);
    assertWorkspaceMutation(this.ownerId, row.workspace_id, row.id, operation);
    return row;
  }

  async list() {
    return (await this.store.list(this.ownerId)).map(publicEnvironment);
  }

  async savedProjects() {
    return this.store.checkpointSummaries(this.ownerId);
  }

  async deleteSavedProject(workspaceId: unknown, revision: unknown) {
    if (
      typeof workspaceId !== 'string' ||
      !WORKSPACE.test(workspaceId) ||
      !Number.isSafeInteger(revision) ||
      (revision as number) < 1
    )
      throw sandboxInvalid('A workspace and checkpoint revision are required.');
    assertWorkspaceMutation(this.ownerId, workspaceId, null, 'checkpoint');
    await this.store.deleteCheckpoint(this.ownerId, workspaceId, revision as number);
    return { deleted: true };
  }

  async capabilities() {
    let browserPreview = false;
    try {
      previewConfig();
      browserPreview = true;
    } catch {
      /* Optional feature remains unavailable. */
    }
    return {
      ...this.provider.capabilities,
      profiles: this.config.desktopTemplate ? ['code', 'desktop'] : ['code'],
      files: { text: true, list: true, root: WORKSPACE_ROOT, maxBytes: MAX_TEXT_FILE_BYTES },
      commands: { background: true, cancellation: true, outputLimitBytes: 262144 },
      terminal: { input: true, resize: true, reconnect: true, historyReplay: false },
      desktop: {
        screenshot: !!this.config.desktopTemplate,
        input: !!this.config.desktopTemplate,
        browserStream: false,
      },
      preview: {
        browser: browserPreview,
        websocket: browserPreview,
      },
      storage: {
        survivesRelease: 'explicit-checkpoint',
        pauseResume: false,
        available: await this.store.checkpointStorageAvailable(),
        ...checkpointPolicy(),
      },
      lifetimeMs: this.config.lifetimeMs,
      maxActive: this.config.maxActive,
      maxActivePerOwner: this.config.maxActivePerOwner,
    };
  }

  async listCommands(id: string) {
    return this.store.listCommands(await this.binding(id));
  }
  async applicationStopping(id: string) {
    return this.store.applicationStopping(await this.binding(id));
  }
  async listTerminals(id: string) {
    return this.store.listTerminals(await this.binding(id));
  }

  async get(id: string) {
    return publicEnvironment(await this.binding(id));
  }

  async create(
    requestId: unknown,
    workspaceId: unknown,
    profile: unknown = 'code',
    launch?: ProjectModelLaunch,
  ) {
    assertSandboxId(requestId);
    if (profile !== 'code' && profile !== 'desktop')
      throw sandboxInvalid('Unknown runtime profile.');
    if (profile === 'desktop' && !this.config.desktopTemplate)
      throw new SandboxError('SANDBOX_UNSUPPORTED', 422, 'Desktop runtime is not configured.');
    if (
      typeof workspaceId !== 'string' ||
      (this.verification
        ? workspaceId !== verificationWorkspaceId(requestId) || profile !== 'code'
        : !WORKSPACE.test(workspaceId))
    ) {
      throw sandboxInvalid(
        'workspaceId must be 1-128 letters, numbers, dots, colons, underscores or dashes.',
      );
    }
    assertWorkspaceMutation(this.ownerId, workspaceId, requestId, 'create');
    const checkpoint = await this.store.checkpoint(this.ownerId, workspaceId);
    if (checkpoint) await this.store.assertCheckpointReadable(this.ownerId, checkpoint);
    const reservation = {
      ownerId: this.ownerId,
      id: requestId,
      workspaceId,
      fingerprint: this.config.fingerprint,
      settingsRevision: this.config.settingsRevision ?? 0,
      maxActive: this.config.maxActivePerOwner,
      maxActiveTotal: this.config.maxActive,
      profile,
    } as const;
    let reserved;
    try {
      reserved = await this.store.reserve(reservation);
    } catch (error) {
      if (!(error instanceof SandboxError) || error.code !== 'SANDBOX_LIMIT') throw error;
      // A provider TTL can expire without the owner returning. Reconcile only confirmed
      // releases and expired verification reservations. Keep uncertain creates reserved.
      await this.reconcileCapacity();
      reserved = await this.store.reserve(reservation);
    }
    const { row, created } = reserved;
    if (!created) {
      // reserve already checked ownership and request identity. A destroyed row
      // has no live binding to protect; let the client rotate its old operation ID.
      if (row.state === 'destroyed') return publicEnvironment(row);
      const existing = await this.binding(row.id);
      if (existing.state === 'running' && !existing.workspace_ready)
        // A retry may arrive after provider TTL expiry. Confirm the resource
        // before restoring; uncertainty must retain this allocation identity.
        return this.reconcileResource(row.id, true);
      return publicEnvironment(existing);
    }
    let resource;
    try {
      resource = await this.provider.create(row.id, row.profile, launch);
    } catch {
      // Even an apparent failure can hide a successful allocation. No second create.
      return publicEnvironment(await this.store.transition(row, ['creating'], 'unknown'));
    }
    // A database failure here leaves 'creating'; discovery recovers by the same operation ID.
    const bound = await this.store.transition(
      row,
      ['creating', 'unknown'],
      resource.state,
      resource.id,
    );
    if (bound.state === 'running' && !bound.workspace_ready) return this.restoreWorkspace(bound.id);
    return publicEnvironment(bound);
  }

  private async reconcileCapacity() {
    const rows = await this.store.reconciliationCandidates(this.config.fingerprint);
    // Normal user environments are only inspected. Abandoned verification
    // environments have no interactive owner who could retry their cleanup.
    // Failures keep the reservation. Successful live checks rotate the oldest-first batch.
    await Promise.allSettled(
      rows.map((candidate) =>
        this.store.exclusive(candidate.id, async () => {
          let row = await this.store.get(candidate.owner_id, candidate.id);
          if (row.state === 'destroyed' || row.connection_fingerprint !== this.config.fingerprint)
            return;
          if (row.workspace_id === verificationWorkspaceId(row.id)) {
            // Never race a live create. Unknown allocations have already
            // returned to the caller and no verification can use them.
            const expired = Date.now() - row.updated_at.getTime() > this.config.lifetimeMs + 60_000;
            if (
              !row.resource_id &&
              (row.state === 'unknown' || (row.state === 'creating' && expired))
            ) {
              const resources = await this.provider.find(row.id);
              if (resources.length === 1) {
                const resource = resources[0]!;
                row = await this.store.transition(row, [row.state], 'destroying', resource.id);
              } else if (resources.length === 0 && expired) {
                // These one-shot creates cannot renew a lease before binding.
                // Require both a full lease plus grace and a successful lookup.
                await this.store.transition(row, [row.state], 'destroyed');
                return;
              } else return;
            }
            if (row.resource_id && row.state === 'destroying') {
              await this.provider.destroy(row.resource_id, row.id);
              await this.store.transition(row, ['destroying'], 'destroyed');
              return;
            }
          }
          if (!row.resource_id) return;
          const resource = await this.provider.inspect(row.resource_id, row.id);
          await this.store.transition(
            row,
            [row.state],
            resource ? (row.state === 'destroying' ? row.state : resource.state) : 'destroyed',
          );
        }),
      ),
    );
  }

  async reconcile(id: string, prepareWorkspace = true) {
    return this.reconcileResource(id, prepareWorkspace);
  }

  private async reconcileResource(id: string, prepareWorkspace: boolean) {
    const row = await this.binding(id);
    if (row.state === 'destroyed') return publicEnvironment(row);
    if (!row.resource_id) {
      const resources = await this.provider.find(row.id);
      if (resources.length > 1)
        throw sandboxConflict(
          'Multiple resources match this operation. Operator reconciliation is required.',
        );
      if (!resources[0]) {
        // Absence from a list does not prove a timed-out create never happened.
        return publicEnvironment(await this.store.transition(row, ['creating'], 'unknown'));
      }
      const resource = resources[0];
      const adopted = await this.store.transition(
        row,
        ['creating', 'unknown'],
        resource.state,
        resource.id,
      );
      if (prepareWorkspace && adopted.state === 'running' && !adopted.workspace_ready)
        return this.restoreWorkspace(id);
      return publicEnvironment(adopted);
    }
    const resource = await this.provider.inspect(row.resource_id, row.id);
    if (row.state === 'destroying') {
      if (!resource)
        return publicEnvironment(await this.store.transition(row, ['destroying'], 'destroyed'));
      // An interrupted delete is retried only by an explicit DELETE, never by a read.
      return publicEnvironment(row);
    }
    const updated = await this.store.transition(row, [row.state], resource?.state ?? 'destroyed');
    if (prepareWorkspace && updated.state === 'running' && !updated.workspace_ready)
      return this.restoreWorkspace(id);
    return publicEnvironment(updated);
  }

  async destroy(id: string) {
    await this.mutation(id, 'destroy');
    return this.store.exclusive(id, () => this.destroyUnlocked(id));
  }

  private async destroyUnlocked(id: string) {
    let row = await this.binding(id);
    if (row.state === 'destroyed') return publicEnvironment(row);
    if (!row.resource_id) {
      await this.reconcileResource(id, false);
      row = await this.binding(id);
    }
    if (!row.resource_id)
      throw sandboxConflict(
        'The create outcome is unknown. Reconcile it before deletion; it must not be replaced automatically.',
      );
    row = await this.store.transition(
      row,
      ['running', 'paused', 'missing', 'destroying'],
      'destroying',
    );
    if (row.state !== 'destroying') return publicEnvironment(row);
    await this.provider.destroy(row.resource_id!, row.id);
    return publicEnvironment(await this.store.transition(row, ['destroying'], 'destroyed'));
  }

  private async running(id: string): Promise<SandboxRow & { resource_id: string }> {
    const row = await this.binding(id);
    if (row.state !== 'running' || !row.resource_id || !row.workspace_ready) {
      throw sandboxConflict('Sandbox is not running. Reconcile its state before using files.');
    }
    return row as SandboxRow & { resource_id: string };
  }

  async readText(id: string, path: unknown, signal?: AbortSignal) {
    signal?.throwIfAborted();
    path = `${WORKSPACE_ROOT}/${workspacePath(path)}`;
    assertPath(path);
    const row = await this.running(id);
    signal?.throwIfAborted();
    return this.provider.readText(row.resource_id, row.id, path, signal);
  }

  /** Read the same validated source paths in one owned provider operation when supported. */
  async readTexts(id: string, paths: readonly string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (paths.length > 256 || new Set(paths).size !== paths.length)
      throw sandboxInvalid('Invalid text snapshot paths.');
    const absolute = paths.map((path) => {
      const value = `${WORKSPACE_ROOT}/${workspacePath(path)}`;
      assertPath(value);
      return value;
    });
    const row = await this.running(id);
    signal?.throwIfAborted();
    let result: Record<string, string>;
    if (this.provider.readTexts) {
      const values = await this.provider.readTexts(row.resource_id, row.id, absolute, signal);
      result = Object.fromEntries(paths.map((path, index) => [path, values[absolute[index]]]));
    } else {
      result = {};
      let bytes = 0;
      for (const path of paths) {
        signal?.throwIfAborted();
        const text = await this.readText(id, path, signal);
        bytes += Buffer.byteLength(text);
        if (bytes > MAX_TEXT_FILE_BYTES)
          throw new SandboxError(
            'SANDBOX_FILE_TOO_LARGE',
            413,
            'Text snapshots are limited to 1 MiB.',
          );
        Object.defineProperty(result, path, {
          value: text,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    signal?.throwIfAborted();
    return result;
  }

  async writeText(id: string, path: unknown, text: unknown) {
    await this.mutation(id, 'write');
    return this.store.exclusive(id, (pause) => this.writeTextUnlocked(id, path, text, pause));
  }

  /** Optimistic file edits share the environment mutation lock with all host writers. */
  async compareAndWriteText(
    id: string,
    path: string,
    text: string,
    expectedHash: string,
    beforeWrite?: () => Promise<void>,
    options?: { resumePendingWrite: boolean },
  ) {
    await this.mutation(id, 'write');
    return this.store.exclusive(id, async (pause) => {
      const row = await this.running(id);
      const assertMatches = (value: string) => {
        if (createHash('sha256').update(value).digest('hex') !== expectedHash)
          throw sandboxConflict(
            'The file changed since it was read. Reload before saving.',
            'WORKSPACE_FILE_CONFLICT',
          );
      };
      const current = await this.readText(id, path);
      // A pending write may have reached the provider before its acknowledgement was lost.
      if (options?.resumePendingWrite && current === text) return false;
      assertMatches(current);
      if (current === text) return false;
      if (
        isLearningWorkspace(row.workspace_id) &&
        !preservesLearningApplications(this.ownerId, row.workspace_id, row.id)
      ) {
        // A real shutdown hook may have modified the same file after the initial read.
        if (await this.stopApplicationsUnlocked(row, pause))
          assertMatches(await this.readText(id, path));
      }
      // Durable evidence is invalidated under the same lock, before a possibly ambiguous write.
      await beforeWrite?.();
      await this.writeTextUnlocked(id, path, text, pause);
      return true;
    });
  }

  private async writeTextUnlocked(
    id: string,
    path: unknown,
    text: unknown,
    pause: PauseApplication,
  ) {
    path = `${WORKSPACE_ROOT}/${workspacePath(path)}`;
    assertPath(path);
    if (typeof text !== 'string') throw sandboxInvalid('text must be a string.');
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_FILE_BYTES) {
      throw new SandboxError('SANDBOX_FILE_TOO_LARGE', 413, 'Text files are limited to 1 MiB.');
    }
    const row = await this.running(id);
    if (
      isLearningWorkspace(row.workspace_id) &&
      !preservesLearningApplications(this.ownerId, row.workspace_id, row.id)
    )
      await this.stopApplicationsUnlocked(row, pause);
    await dispatchWorkspaceMutation(this.ownerId, row.workspace_id, row.id, 'write', () =>
      this.provider.writeText(row.resource_id, row.id, path, text),
    );
  }

  async mutateFile(
    id: string,
    input: {
      action: 'create' | 'delete' | 'rename';
      path: string;
      destination?: string;
      expectedHash?: string;
      text?: string;
    },
    beforeWrite: () => Promise<void>,
  ) {
    await this.mutation(id, 'write');
    const path = workspacePath(input.path);
    const destination =
      input.destination === undefined ? undefined : workspacePath(input.destination);
    if (
      !['create', 'delete', 'rename'].includes(input.action) ||
      (input.action === 'rename' && !destination)
    )
      throw sandboxInvalid('Choose a valid file operation.');
    if (input.action !== 'create' && !/^[a-f0-9]{64}$/.test(input.expectedHash ?? ''))
      throw sandboxInvalid('An observed file hash is required.');
    if (
      input.text !== undefined &&
      (typeof input.text !== 'string' || Buffer.byteLength(input.text) > MAX_TEXT_FILE_BYTES)
    )
      throw sandboxInvalid('Text is too large.');
    return this.store.exclusive(id, async (pause) => {
      const row = await this.running(id);
      await this.assertWorkspaceIdleUnlocked(row, pause, undefined, { allowApplications: true });
      if (!this.provider.mutateFile)
        throw new SandboxError(
          'SANDBOX_UNSUPPORTED',
          422,
          'File management is unavailable for this provider.',
        );
      const assertFileConditions = async () => {
        const files = await this.provider.listWorkspace(row.resource_id!, row.id);
        const existing = files.some((f) => f.path === path);
        if (input.action === 'create' ? existing : !existing)
          throw sandboxConflict(
            'The file list changed. Reload the workspace.',
            'WORKSPACE_FILE_CONFLICT',
          );
        if (destination && files.some((f) => f.path === destination))
          throw sandboxConflict('The destination already exists.', 'WORKSPACE_FILE_CONFLICT');
        if (
          input.action !== 'create' &&
          createHash('sha256')
            .update(await this.readText(id, path))
            .digest('hex') !== input.expectedHash
        )
          throw sandboxConflict(
            'The file changed. Reload before continuing.',
            'WORKSPACE_FILE_CONFLICT',
          );
      };
      // Reject known conflicts before stopping the application. Its shutdown
      // hooks can change sources, so validate them again if it actually stopped.
      await assertFileConditions();
      if (await this.stopApplicationsUnlocked(row, pause)) await assertFileConditions();
      await beforeWrite();
      await dispatchWorkspaceMutation(this.ownerId, row.workspace_id, row.id, 'write', () =>
        this.provider.mutateFile!(row.resource_id!, row.id, { ...input, path, destination }),
      );
      return { changed: true };
    });
  }
  /** Observed Stop generation, also used for preview revocation; safe to expose to the owner. */
  async workspaceEpoch(id: string) {
    return (await this.binding(id)).preview_epoch;
  }

  /** Server-only status probe. Accept data for the fixed probe, never caller-supplied shell. */
  async observeApplication(
    id: string,
    epoch: number,
    paths: string[],
    port: number,
    healthPath: string,
    signal?: AbortSignal,
  ) {
    await this.mutation(id, 'command');
    const row = await this.running(id);
    if (row.preview_epoch !== epoch)
      throw sandboxConflict(
        'Workspace was stopped. Refresh before continuing.',
        'WORKSPACE_STOPPED',
      );
    if (!this.provider.observeApplication)
      throw new SandboxError('SANDBOX_UNSUPPORTED', 422, 'Application observation is unavailable.');
    const { applicationProbeCommand } = await import('@/lib/server/pbl-v3/application-command');
    const command = applicationProbeCommand(paths, port, healthPath);
    return dispatchWorkspaceMutation(this.ownerId, row.workspace_id, row.id, 'command', () =>
      this.provider.observeApplication!(row.resource_id, row.id, command, signal),
    );
  }

  /** Fence acceptance of a slow probe against workspace writers using only database I/O. */
  async assertApplicationObservation(id: string, epoch: number, commandId: string) {
    await this.mutation(id, 'command');
    await this.store.exclusive(id, async () => {
      const row = await this.running(id);
      if (row.preview_epoch !== epoch)
        throw sandboxConflict(
          'Workspace was stopped. Refresh before continuing.',
          'WORKSPACE_STOPPED',
        );
      await this.store.assertRecordedIdle(row, { allowApplications: true });
      const command = await this.store.command(row, commandId);
      if (!command || !['starting', 'running', 'unknown'].includes(command.state))
        throw sandboxConflict(
          'The application changed during the status check.',
          'PROGRESS_CHANGED',
        );
    });
  }

  async startCommand(
    id: string,
    body: Record<string, unknown>,
    epoch?: number,
    transaction?: WithTransaction,
  ) {
    await this.mutation(id, 'command');
    return this.store.exclusive(id, async () => {
      const dispatch = await this.prepareCommandUnlocked(id, body, epoch, { transaction });
      return dispatch();
    });
  }

  /** Host-only entry point for oversized assessment scripts. */
  async startAssessmentCommand(id: string, body: Record<string, unknown>) {
    await this.mutation(id, 'command');
    return this.store.exclusive(id, async () => {
      const dispatch = await this.prepareCommandUnlocked(id, body, undefined, {
        assessmentFile: true,
      });
      return dispatch();
    });
  }

  /** Host-only declaration, not accepted from the generic command route. */
  async startApplicationCommand(id: string, body: Record<string, unknown>, epoch: number) {
    return this.applicationCommand(id, body, epoch, false);
  }

  /** Reserve a visible application writer before releasing the learning lock.
   * Concurrent Stop/write operations can cancel even an undispatched command.
   */
  async prepareApplicationCommand(
    id: string,
    body: Record<string, unknown>,
    epoch: number,
    transaction?: WithTransaction,
  ) {
    return this.applicationCommand(id, body, epoch, true, transaction);
  }

  private async applicationCommand(
    id: string,
    body: Record<string, unknown>,
    epoch: number,
    defer: true,
    transaction?: WithTransaction,
  ): Promise<() => Promise<SandboxCommandResult>>;
  private async applicationCommand(
    id: string,
    body: Record<string, unknown>,
    epoch: number,
    defer: false,
  ): Promise<SandboxCommandResult>;
  private async applicationCommand(
    id: string,
    body: Record<string, unknown>,
    epoch: number,
    defer: boolean,
    transaction?: WithTransaction,
  ) {
    await this.mutation(id, 'preview');
    await this.mutation(id, 'command');
    return this.store.exclusive(id, async () => {
      const dispatch = await this.prepareCommandUnlocked(
        id,
        {
          ...body,
          // Leave the provider envelope time to persist the supervisor's terminal receipt.
          // The environment lease is renewable; it is not the lifetime of an
          // application process. Keep the existing one-hour supervisor ceiling.
          timeoutMs: 3_585_000,
        },
        epoch,
        { purpose: 'application', defer, transaction },
      );
      return defer ? dispatch : dispatch();
    });
  }

  private async prepareCommandUnlocked(
    id: string,
    body: Record<string, unknown>,
    epoch?: number,
    {
      purpose,
      defer,
      assessmentFile,
      transaction,
    }: {
      purpose?: 'application';
      defer?: boolean;
      assessmentFile?: boolean;
      transaction?: WithTransaction;
    } = {},
  ) {
    assertSandboxId(body.requestId);
    const maxBytes = assessmentFile ? MAX_ASSESSMENT_SCRIPT_BYTES : MAX_COMMAND_BYTES;
    if (
      typeof body.command !== 'string' ||
      !body.command.trim() ||
      body.command.includes('\0') ||
      Buffer.byteLength(body.command) > maxBytes
    )
      throw sandboxInvalid(
        assessmentFile
          ? 'Assessment script exceeds the sandbox file transport budget.'
          : 'command must be a non-empty string of at most 32 KiB.',
      );
    if (body.cwd !== undefined) assertPath(body.cwd);
    const timeoutMs = body.timeoutMs ?? 60_000;
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 100 ||
      timeoutMs >
        (purpose === 'application' ? 3_585_000 : Math.min(this.config.lifetimeMs, 3_600_000))
    )
      throw sandboxInvalid(
        'Command timeout must be finite and no longer than the sandbox lifetime.',
      );
    const row = await this.running(id);
    const input = {
      id: body.requestId,
      command: body.command,
      cwd: (body.cwd as string | undefined) ?? WORKSPACE_ROOT,
      timeoutMs,
    };
    const hash = createHash('sha256')
      .update(JSON.stringify(purpose ? { ...input, purpose } : input))
      .digest('hex');
    const created = await this.store.reserveCommand(
      row,
      input.id,
      hash,
      epoch,
      purpose,
      transaction,
    );
    return async (): Promise<SandboxCommandResult> => {
      if (created) {
        let dispatched = false;
        try {
          if (defer) {
            const current = await this.running(id);
            if (current.resource_id !== row.resource_id || current.preview_epoch !== epoch)
              throw sandboxConflict(
                'Workspace was stopped. Retry the operation.',
                'WORKSPACE_STOPPED',
              );
            const recorded = await this.store.command(row, input.id);
            if (recorded && !['starting', 'running', 'unknown'].includes(recorded.state))
              return recorded;
          }
          await dispatchWorkspaceMutation(
            this.ownerId,
            row.workspace_id,
            row.id,
            'command',
            async () => {
              if (assessmentFile) {
                if (!this.provider.prepareAssessmentCommand)
                  throw new SandboxError(
                    'SANDBOX_UNSUPPORTED',
                    422,
                    'Assessment file transport is unavailable.',
                  );
                const start = await this.provider.prepareAssessmentCommand(
                  row.resource_id,
                  row.id,
                  input,
                );
                dispatched = true;
                return start();
              }
              dispatched = true;
              return this.provider.startCommand(row.resource_id, row.id, input);
            },
          );
        } catch (error) {
          if (!dispatched) {
            // No provider dispatch happened; leave a collectable terminal command, not an orphan writer.
            await this.store.saveCommand(row, {
              id: input.id,
              state: 'cancelled',
              stdout: '',
              stderr: '',
              exitCode: null,
              truncated: false,
            });
            throw error;
          }
          // A lost start acknowledgement is unknown, never grounds for a second execution.
          return {
            id: input.id,
            state: 'unknown',
            stdout: '',
            stderr: '',
            exitCode: null,
            truncated: false,
          } satisfies SandboxCommandResult;
        }
      }
      return this.command(id, input.id);
    };
  }

  async command(
    id: string,
    commandId: string,
    signal?: AbortSignal,
    { settleUnclaimed = false }: { settleUnclaimed?: boolean } = {},
  ): Promise<SandboxCommandResult> {
    signal?.throwIfAborted();
    assertSandboxId(commandId);
    const row = await this.binding(id);
    const cached = await this.store.command(row, commandId);
    if (cached && !['starting', 'running', 'unknown'].includes(cached.state)) return cached;
    if (row.state !== 'running' || !row.resource_id)
      throw sandboxConflict(
        'The command result was not collected before the sandbox became unavailable.',
      );
    const observe = () =>
      checkpointIO(
        () => this.provider.readCommand(row.resource_id!, row.id, commandId, signal),
        signal,
      );
    let result = await observe();
    if (settleUnclaimed && result.state === 'unknown' && this.provider.settleUnclaimedCommand) {
      await this.provider.settleUnclaimedCommand(row.resource_id, row.id, commandId);
      result = await observe();
    }
    signal?.throwIfAborted();
    await this.store.saveCommand(row, result);
    return (await this.store.command(row, commandId)) ?? result;
  }

  async cancelCommand(id: string, commandId: string) {
    assertSandboxId(commandId);
    const row = await this.running(id);
    const cached = await this.store.command(row, commandId);
    if (cached && !['starting', 'running', 'unknown'].includes(cached.state)) return cached;
    await this.provider.cancelCommand(row.resource_id, row.id, commandId);
    return { id: commandId, cancellationRequested: true };
  }

  private async desktop(id: string) {
    const row = await this.running(id);
    if (row.profile !== 'desktop') throw sandboxInvalid('A desktop environment is required.');
    return row;
  }

  async screenshot(id: string) {
    const row = await this.desktop(id);
    const bytes = await this.provider.desktopScreenshot(row.resource_id, row.id);
    return { mimeType: 'image/png', base64: Buffer.from(bytes).toString('base64') };
  }

  async desktopAction(id: string, body: Record<string, unknown>) {
    await this.mutation(id, 'desktop');
    let action: DesktopAction;
    if (body.type === 'move' || body.type === 'click') {
      if (
        typeof body.x !== 'number' ||
        typeof body.y !== 'number' ||
        !Number.isInteger(body.x) ||
        !Number.isInteger(body.y) ||
        body.x < 0 ||
        body.y < 0 ||
        body.x > 8192 ||
        body.y > 8192
      )
        throw sandboxInvalid('Desktop coordinates must be nonnegative integers up to 8192.');
      action = { type: body.type, x: body.x, y: body.y };
    } else if (body.type === 'write') {
      if (
        typeof body.text !== 'string' ||
        Buffer.byteLength(body.text) > 16384 ||
        body.text.includes('\0')
      )
        throw sandboxInvalid('Desktop text is limited to 16 KiB.');
      action = { type: 'write', text: body.text };
    } else if (body.type === 'press') {
      if (
        !Array.isArray(body.keys) ||
        body.keys.length < 1 ||
        body.keys.length > 4 ||
        !body.keys.every((k) => typeof k === 'string' && /^[a-zA-Z0-9_]{1,24}$/.test(k))
      )
        throw sandboxInvalid('Expected one to four key names.');
      action = { type: 'press', keys: body.keys as string[] };
    } else throw sandboxInvalid('Unknown desktop action.');
    const row = await this.desktop(id);
    await this.provider.desktopAction(row.resource_id, row.id, action);
    return { performed: true };
  }

  private terminalSize(cols: unknown, rows: unknown): { cols: number; rows: number } {
    if (
      typeof cols !== 'number' ||
      typeof rows !== 'number' ||
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 1 ||
      rows < 1 ||
      cols > 400 ||
      rows > 200
    )
      throw sandboxInvalid('Terminal size must be 1-400 columns and 1-200 rows.');
    return { cols, rows };
  }

  async createTerminal(
    id: string,
    body: Record<string, unknown>,
    epoch?: number,
    transaction?: WithTransaction,
  ) {
    await this.mutation(id, 'terminal');
    return this.store.exclusive(id, () =>
      this.createTerminalUnlocked(id, body, epoch, transaction),
    );
  }

  private async createTerminalUnlocked(
    id: string,
    body: Record<string, unknown>,
    epoch?: number,
    transaction?: WithTransaction,
  ) {
    assertSandboxId(body.requestId);
    const { cols, rows } = this.terminalSize(body.cols ?? 80, body.rows ?? 24);
    const env = await this.running(id);
    const reserved = await this.store.reserveTerminal(env, body.requestId, epoch, transaction);
    if (reserved.created) {
      try {
        const pid = await this.provider.createTerminal(
          env.resource_id,
          env.id,
          body.requestId,
          cols,
          rows,
        );
        await this.store.setTerminal(env, body.requestId, 'running', pid);
      } catch {
        await this.store.setTerminal(env, body.requestId, 'unknown', null);
      }
    }
    const terminal = await this.store.terminal(env, body.requestId);
    return { id: terminal.id, state: terminal.state };
  }

  private async terminalBinding(id: string, terminalId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    assertSandboxId(terminalId);
    const env = await this.running(id);
    let terminal = await this.store.terminal(env, terminalId);
    if (terminal.state === 'closed') return { env, terminal };
    const pid = await checkpointIO(
      () => this.provider.findTerminal(env.resource_id, env.id, terminalId, signal),
      signal,
    );
    signal?.throwIfAborted();
    if (pid !== null) {
      if (terminal.pid !== null && terminal.pid !== pid)
        throw sandboxConflict('Terminal process identity changed.');
      terminal = await this.store.setTerminal(env, terminalId, 'running', pid);
    } else if (terminal.pid !== null) {
      terminal = await this.store.setTerminal(env, terminalId, 'closed', terminal.pid);
    }
    return { env, terminal };
  }

  async terminal(id: string, terminalId: string, signal?: AbortSignal) {
    const { terminal } = await this.terminalBinding(id, terminalId, signal);
    return { id: terminal.id, state: terminal.state };
  }

  async updateTerminal(
    id: string,
    terminalId: string,
    body: Record<string, unknown>,
    authorize?: () => Promise<void>,
  ) {
    await this.mutation(id, 'terminal');
    return this.store.exclusive(id, () =>
      this.updateTerminalUnlocked(id, terminalId, body, authorize),
    );
  }

  private async updateTerminalUnlocked(
    id: string,
    terminalId: string,
    body: Record<string, unknown>,
    authorize?: () => Promise<void>,
  ) {
    const { env, terminal } = await this.terminalBinding(id, terminalId);
    if (terminal.state !== 'running' || terminal.pid === null)
      throw sandboxConflict('Terminal is not running.');
    // Discovery can outlive a learning release decision. Recheck policy after remote reads.
    if (body.action === 'input') {
      if (typeof body.data !== 'string' || Buffer.byteLength(body.data) > 16_384)
        throw sandboxInvalid('Terminal input is limited to 16 KiB.');
      await authorize?.();
      await this.provider.terminalInput(env.resource_id, env.id, terminal.pid, body.data);
    } else if (body.action === 'resize') {
      const { cols, rows } = this.terminalSize(body.cols, body.rows);
      await authorize?.();
      await this.provider.resizeTerminal(env.resource_id, env.id, terminal.pid, cols, rows);
    } else throw sandboxInvalid('Expected terminal input or resize.');
    return { accepted: true };
  }

  async closeTerminal(id: string, terminalId: string) {
    await this.binding(id);
    return this.store.exclusive(id, () => this.closeTerminalUnlocked(id, terminalId));
  }

  private async closeTerminalUnlocked(id: string, terminalId: string) {
    const { env, terminal } = await this.terminalBinding(id, terminalId);
    if (terminal.state === 'closed') return { id: terminal.id, state: terminal.state };
    // terminalBinding completed process discovery under the creation lock.
    // A failed/ambiguous lookup throws and retains the reservation. An explicit
    // close may retire a no-match reservation; reads never discard an unknown ID.
    if (terminal.pid !== null)
      await this.provider.closeTerminal(env.resource_id, env.id, terminal.pid, terminal.id);
    const updated = await this.store.setTerminal(env, terminal.id, 'closed', terminal.pid);
    return { id: updated.id, state: updated.state };
  }

  async terminalStream(id: string, terminalId: string, signal: AbortSignal) {
    const { env, terminal } = await this.terminalBinding(id, terminalId, signal);
    if (terminal.state !== 'running' || terminal.pid === null)
      throw sandboxConflict('Terminal is not running.');
    return this.provider.terminalStream(env.resource_id, env.id, terminal.pid, signal);
  }
  async renew(id: string) {
    await this.binding(id);
    return this.store.exclusive(id, async () => {
      const row = await this.running(id);
      return this.renewUnlocked(row, this.config.lifetimeMs);
    });
  }

  /** Protect source snapshot I/O before the archive path acquires its own environment lock. */
  async renewForCheckpoint(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await this.binding(id);
    return this.store.exclusive(id, async () =>
      this.renewUnlocked(
        await this.running(id),
        Math.max(this.config.lifetimeMs, CHECKPOINT_MIN_LIFETIME_MS),
        signal,
      ),
    );
  }

  private async renewUnlocked(
    row: SandboxRow & { resource_id: string },
    lifetimeMs: number,
    signal?: AbortSignal,
  ) {
    await checkpointIO(
      () => this.provider.renew(row.resource_id, row.id, lifetimeMs, signal),
      signal,
    );
    return { renewed: true, lifetimeMs };
  }

  async listFiles(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const row = await this.running(id);
    signal?.throwIfAborted();
    return this.provider.listWorkspace(row.resource_id, row.id, signal);
  }

  async checkpoint(id: string) {
    const row = await this.binding(id);
    const saved = await this.store.checkpoint(this.ownerId, row.workspace_id);
    return saved
      ? {
          revision: saved.revision,
          hash: saved.archive_hash,
          bytes: Number(saved.archive_size),
          createdAt: saved.created_at.toISOString(),
        }
      : null;
  }

  /** Reads/evidence must not race background commands or a terminal started before teaching took ownership. */
  async assertWorkspaceIdle(
    id: string,
    signal?: AbortSignal,
    options: { allowApplications?: boolean } = {},
  ) {
    signal?.throwIfAborted();
    await this.binding(id);
    return this.store.exclusive(id, async (pause) =>
      this.assertWorkspaceIdleUnlocked(await this.running(id), pause, signal, options),
    );
  }

  /** Application commands remain managed writers. Cancellation must settle before evidence. */
  async stopApplications(
    id: string,
    signal?: AbortSignal,
    control?: { runId?: string; beforeCancel?: () => Promise<void> },
  ) {
    const row = await this.binding(id);
    if (control?.runId) {
      const saved = await this.store.command(row, control.runId);
      if (saved && !['starting', 'running', 'unknown'].includes(saved.state)) return;
    }
    await this.store.exclusive(id, (pause) =>
      this.stopApplicationsUnlocked(row, pause, signal, control),
    );
  }

  private async stopApplicationsUnlocked(
    row: SandboxRow,
    pause: PauseApplication,
    signal?: AbortSignal,
    control?: { runId?: string; beforeCancel?: () => Promise<void> },
  ) {
    let stopped = false;
    for (const cmd of await this.store.listCommands(row)) {
      if (cmd.purpose !== 'application') continue;
      if (control?.runId && cmd.id !== control.runId) continue;
      let result = await this.command(row.id, cmd.id, signal);
      if (!['starting', 'running', 'unknown'].includes(result.state)) continue;
      await pause(row.workspace_id);
      // The active command and the environment lock are now ours. Admit the
      // stop once, immediately before issuing the first cancellation.
      if (!stopped) await control?.beforeCancel?.();
      await this.cancelCommand(row.id, cmd.id);
      stopped = true;
      const deadline = Date.now() + 5_000;
      while (['starting', 'running', 'unknown'].includes(result.state) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        signal?.throwIfAborted();
        result = await this.command(row.id, cmd.id, signal);
      }
      if (['starting', 'running', 'unknown'].includes(result.state))
        throw sandboxConflict(
          'The application has not stopped yet. Retry shortly.',
          'WORKSPACE_COMMAND_ACTIVE',
        );
    }
    return stopped;
  }

  private async assertWorkspaceIdleUnlocked(
    row: SandboxRow,
    pause: PauseApplication,
    signal?: AbortSignal,
    options: { allowApplications?: boolean } = {},
  ) {
    signal?.throwIfAborted();
    // A file checkpoint is not a process or database snapshot. Quiesce managed writers first.
    if (!options.allowApplications) await this.stopApplicationsUnlocked(row, pause, signal);
    for (const cmd of await this.store.listCommands(row)) {
      if (options.allowApplications && cmd.purpose === 'application') continue;
      const result = await this.command(row.id, cmd.id, signal);
      if (['starting', 'running', 'unknown'].includes(result.state))
        throw sandboxConflict(
          'Stop and collect running commands before saving the workspace.',
          'WORKSPACE_COMMAND_ACTIVE',
        );
    }
    for (const t of await this.store.listTerminals(row)) {
      const observed = await this.terminal(row.id, t.id, signal);
      if (observed.state !== 'closed')
        throw sandboxConflict(
          'Close terminals before saving the workspace.',
          'WORKSPACE_TERMINAL_ACTIVE',
        );
    }
  }

  async saveWorkspace(
    id: string,
    expectedRevision: unknown,
    release = false,
    signal = AbortSignal.timeout(CHECKPOINT_TIMEOUT_MS),
  ) {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0)
      throw sandboxInvalid('An expected checkpoint revision is required (0 for the first save).');
    await this.mutation(id, 'checkpoint');
    return this.store.exclusive(id, async (pause) => {
      const row = await this.running(id);
      await this.renewUnlocked(
        row,
        Math.max(this.config.lifetimeMs, CHECKPOINT_MIN_LIFETIME_MS),
        signal,
      );
      await this.assertWorkspaceIdleUnlocked(row, pause, signal);
      const checkpoint = await this.store.saveCheckpoint(
        row,
        expectedRevision as number,
        this.provider.exportWorkspace(row.resource_id, row.id, signal),
        signal,
      );
      // Durability is established BEFORE resource deletion. Delete uncertainty retains the checkpoint.
      if (release) await this.destroyUnlocked(id);
      return { checkpoint, released: release };
    });
  }

  /** Periodic capture/upload is read-only and holds no environment lock; publication is short. */
  async assertRecordedWorkspaceIdle(id: string, options: { allowApplications?: boolean } = {}) {
    return this.store.assertRecordedIdle(await this.running(id), options);
  }

  async prepareWorkspaceCheckpoint(
    id: string,
    revision: number,
    signal: AbortSignal,
    options: { renew?: boolean; allowApplications?: boolean } = {},
  ) {
    signal.throwIfAborted();
    await this.mutation(id, 'checkpoint');
    if (options.renew !== false) await this.renewForCheckpoint(id, signal);
    const row = await this.running(id);
    const writers = { allowApplications: options.allowApplications };
    await this.store.assertRecordedIdle(row, writers);
    const prepared = await this.store.prepareCheckpoint(
      row,
      revision,
      this.provider.exportWorkspace(row.resource_id, row.id, signal),
      signal,
    );
    return {
      checkpoint: prepared.checkpoint,
      discard: prepared.discard,
      commit: (publish?: Parameters<typeof prepared.commit>[0]) =>
        this.store.exclusive(id, async () => {
          signal.throwIfAborted();
          await this.mutation(id, 'checkpoint');
          const current = await this.running(id);
          if (current.resource_id !== row.resource_id)
            throw sandboxConflict('Workspace changed.', 'WORKSPACE_STOPPED');
          await this.store.assertRecordedIdle(current, writers);
          return prepared.commit(publish);
        }),
    };
  }

  async restoreWorkspace(id: string) {
    await this.mutation(id, 'restore');
    return this.store.exclusive(id, async () => {
      const row = await this.binding(id);
      if (row.state !== 'running' || !row.resource_id)
        throw sandboxConflict('Reconcile the sandbox before restoring.');
      const resourceId = row.resource_id;
      const saved = await this.store.checkpoint(this.ownerId, row.workspace_id);
      const hash = saved?.archive_hash ?? null;
      if (row.restore_hash && row.restore_hash !== hash)
        throw sandboxConflict('This environment is bound to another checkpoint.');
      if (row.workspace_ready && row.restore_hash === hash) return publicEnvironment(row);
      // A discovered or interrupted allocation may have almost no lease left.
      // Protect initialization and checkpoint import before the first file I/O;
      // keep the same allocation identity and retain the environment lock.
      const renewRestore = () =>
        this.renewUnlocked(
          { ...row, resource_id: resourceId },
          Math.max(this.config.lifetimeMs, CHECKPOINT_MIN_LIFETIME_MS),
        );
      await renewRestore();
      // Initialization and restore are retryable; cloud allocation is not repeated.
      await this.store.restoreState(row, hash, false);
      await this.provider.initializeWorkspace(row.resource_id, row.id);
      if (saved) {
        // Each stage has its own bounded I/O. Do not charge initialization or
        // import time against the lease protecting the following stage.
        await renewRestore();
        await this.provider.importWorkspace(
          row.resource_id,
          row.id,
          this.store.readCheckpoint(this.ownerId, saved),
          saved.archive_hash,
        );
        await renewRestore();
        const digest = createHash('sha256');
        for await (const chunk of this.provider.exportWorkspace(row.resource_id, row.id))
          digest.update(chunk);
        if (digest.digest('hex') !== saved.archive_hash)
          throw sandboxConflict('Restored workspace checksum does not match.');
      }
      await this.store.restoreState(row, hash, true);
      return publicEnvironment(await this.binding(id));
    });
  }

  /** `pageOrigin` is the `Origin` of a request already checked to come from this application. */
  async preview(id: string, port: unknown, epoch?: number, pageOrigin?: string) {
    await this.mutation(id, 'preview');
    if (
      !Number.isInteger(port) ||
      (port as number) < 1024 ||
      (port as number) > 65535 ||
      port === 49983
    )
      throw sandboxInvalid('Preview port must be 1024–65535, excluding the runtime control port.');
    previewConfig();
    const row = await this.running(id);
    if (epoch !== undefined && row.preview_epoch !== epoch)
      throw sandboxConflict('Workspace was stopped. Retry the operation.', 'WORKSPACE_STOPPED');
    return issuePreviewGrant({
      ownerId: this.ownerId,
      environmentId: row.id,
      port: port as number,
      epoch: row.preview_epoch,
      appOrigin: pageOrigin,
    });
  }

  async revokePreviews(id: string) {
    await this.store.revokePreviews(await this.binding(id));
    return { revoked: true };
  }

  async stopWorkspace(id: string, observedEpoch?: number, transaction?: WorkspaceStopTransaction) {
    const row = await this.binding(id);
    // Closing a terminal needs the creation lock. Without a terminal, Stop must
    // still fence an in-flight command that has not reserved its epoch yet.
    const hasTerminal = (await this.store.listTerminals(row)).some((t) => t.state !== 'closed');
    const stop = async () => {
      const targets = await this.store.revokePreviews(
        row,
        { epoch: observedEpoch ?? row.preview_epoch, terminalLocked: hasTerminal },
        transaction,
      );
      await this.stopTargetsUnlocked(id, targets);
    };
    return hasTerminal ? this.store.exclusive(id, stop) : stop();
  }

  async resumeWorkspaceStop(id: string, targets: WorkspaceStopTargets) {
    await this.binding(id);
    const stop = () => this.stopTargetsUnlocked(id, targets, true);
    return targets.terminals.length ? this.store.exclusive(id, stop) : stop();
  }

  private async stopTargetsUnlocked(id: string, targets: WorkspaceStopTargets, retry = false) {
    for (const commandId of targets.commands) {
      // A prior cancellation may have succeeded even if a later close failed.
      if (retry) await this.command(id, commandId);
      await this.cancelCommand(id, commandId);
    }
    for (const terminalId of targets.terminals) await this.closeTerminalUnlocked(id, terminalId);
  }

  /** Only the authenticated preview gateway calls this; grants are server-issued, not owner input. */
  private static async resolvePreviewBinding(ticket: string, host: string, document = false) {
    const grant = verifyPreviewGrant(ticket, host);
    assertSandboxId(grant.environmentId);
    const config = await resolvedSandboxConfig();
    const store = await SandboxStore.open();
    const row = await store.get(grant.ownerId, grant.environmentId);
    if (row.workspace_id === verificationWorkspaceId(row.id)) throw sandboxNotFound();
    let frontend: string | undefined;
    if (isLearningWorkspace(row.workspace_id)) {
      const { assertLearningPreview } = await import('@/lib/server/pbl-v3/application');
      frontend = await assertLearningPreview(
        grant.ownerId,
        row.workspace_id,
        row.id,
        grant.port,
        document,
      );
    } else assertWorkspaceMutation(grant.ownerId, row.workspace_id, row.id, 'preview');
    if (
      row.state !== 'running' ||
      !row.workspace_ready ||
      !row.resource_id ||
      row.connection_fingerprint !== config.fingerprint ||
      row.preview_epoch !== grant.epoch
    )
      throw sandboxConflict('Preview environment is unavailable or access was revoked.');
    return { row, grant, config, frontend };
  }

  private static async resolvePreview(ticket: string, host: string) {
    const binding = await this.resolvePreviewBinding(ticket, host);
    return this.resolvePreviewProvider(binding);
  }

  private static async resolvePreviewProvider(
    binding: Awaited<ReturnType<typeof this.resolvePreviewBinding>>,
  ) {
    const { row, grant, config, frontend } = binding;
    const { E2BCompatibleSandboxProvider } = await import('./providers/e2b-compatible');
    const provider = new E2BCompatibleSandboxProvider(config);
    const environmentExpiresAt = await provider.previewLifetime(row.resource_id!, row.id);
    const expiresAt = Math.min(environmentExpiresAt, grant.expiresAt);
    return { row, grant, provider, expiresAt, environmentExpiresAt, frontend };
  }

  static async previewTarget(
    ticket: string,
    host: string,
    activity = false,
    document = false,
    bootstrap = false,
  ) {
    const binding = await this.resolvePreviewBinding(ticket, host, document && !bootstrap);
    // The static bootstrap only sets a cookie for the existing signed grant.
    // Its next document/API request still checks the live private provider binding.
    if (bootstrap && document && !activity && binding.frontend)
      return {
        transport: 'document',
        expiresAt: binding.grant.expiresAt,
        authorization: undefined,
        appOrigin: previewAppOrigin(binding.grant.appOrigin),
      };
    const resolved = await this.resolvePreviewProvider(binding);
    const { row, grant, provider, environmentExpiresAt } = resolved;
    if (activity && isLearningWorkspace(row.workspace_id)) {
      const { recordLearningPreviewActivity } = await import('@/lib/server/pbl-v3/application');
      await recordLearningPreviewActivity(grant.ownerId, row.workspace_id, row.id, grant.port);
    }
    // Only authenticated real input renews access, after the old grant and current
    // environment/epoch have passed the same revocation checks as every request.
    const renewal = activity
      ? issuePreviewGrant({
          ownerId: grant.ownerId,
          environmentId: grant.environmentId,
          port: grant.port,
          epoch: grant.epoch,
          appOrigin: grant.appOrigin,
        })
      : null;
    const expiresAt = renewal
      ? Math.min(environmentExpiresAt, renewal.expiresAt)
      : resolved.expiresAt;
    const authorization = renewal
      ? { ticket: new URL(renewal.url).hash.slice(1), expiresAt }
      : undefined;
    const common = {
      expiresAt,
      authorization,
      appOrigin: previewAppOrigin(grant.appOrigin),
      ...(document && !bootstrap && !resolved.frontend && isLearningWorkspace(row.workspace_id)
        ? { renewableDocument: true }
        : {}),
    };
    if (document && resolved.frontend)
      return { transport: 'document', html: resolved.frontend, ...common };
    if (previewConfig().transport === 'sdk')
      return { transport: 'sdk', url: `http://127.0.0.1:${grant.port}`, ...common };
    return {
      transport: 'native',
      ...(await provider.nativePreview(row.resource_id!, row.id, grant.port)),
      ...common,
    };
  }

  static async openPreviewConnection(ticket: string, host: string, signal: AbortSignal) {
    if (previewConfig().transport !== 'sdk')
      throw sandboxConflict('SDK preview transport is disabled.');
    const { row, grant, provider, expiresAt } = await this.resolvePreview(ticket, host);
    return provider.openPreviewConnection(
      row.resource_id!,
      row.id,
      grant.port,
      signal,
      expiresAt - Date.now(),
    );
  }
}
