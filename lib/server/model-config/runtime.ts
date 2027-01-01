/**
 * Slot resolution at request time (RFC #1701, tracked in #1725).
 *
 * The answer comes from the deployment layer (openmaic.yml, or the legacy
 * variables translated, loaded once per process) and the workspace layer (the
 * request owner's web settings), walked together over the whole slot tree: a
 * workspace model on `llm` covers every chat slot below it that has nothing
 * nearer.
 */
import { ModelAuthorizationError } from './model-authorization';
import { CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import { slotForStage, type SlotCapability, type SlotId } from '@/lib/config/model-slots';
import { PROVIDER_MIGRATION_NOTICE } from '@/lib/config/provider-migration';
import { isAccountPlanPreset } from '@/lib/config/token-plan-presets';
import { createLogger } from '@/lib/logger';
import type { LlmStage } from '@/lib/server/model-routes';
import type { OwnerAuthRequest, OwnerPrincipal } from '@/lib/server/identity/types';

import { loadDeploymentLayer, type DeploymentLayer } from './deployment-layer';
import type { ModelConfigFile } from './openmaic-yml';
import {
  resolveModelReference,
  resolveSlot,
  retiredProviderIds,
  SlotResolutionError,
  withoutAssignmentsNaming,
  type ModelConfigLayer,
  type ResolvedModelTarget,
  type SlotResolution,
} from './resolve-slot';

const log = createLogger('ModelConfig');

const STATE_KEY = Symbol.for('openmaic.model-config.deployment');
const globalState = globalThis as typeof globalThis & { [STATE_KEY]?: DeploymentLayer };

/**
 * The deployment layer, loaded on first use and kept for
 * the life of the process (openmaic.yml applies on restart). Startup calls
 * this so that a broken deployment file stops the server
 * before it serves anything, and prints the notices once.
 */
export function deploymentConfig(): DeploymentLayer {
  const cached = globalState[STATE_KEY];
  if (cached) return cached;
  const loaded = loadDeploymentLayer();
  for (const notice of loaded.notices) {
    // Operators need the migration diagnostic even when warnings are suppressed.
    if (notice.startsWith(PROVIDER_MIGRATION_NOTICE)) log.error(notice);
    else log.warn(notice);
  }
  globalState[STATE_KEY] = loaded;
  return loaded;
}

/** Replace (or, with undefined, forget) the loaded deployment configuration. */
export function setDeploymentConfigForTests(config?: DeploymentLayer): void {
  if (config) globalState[STATE_KEY] = config;
  else delete globalState[STATE_KEY];
}

/** Whether users may add providers, keys and token plans of their own (`allowUserKeys`, default true). */
export function userKeysAllowed(deployment: ModelConfigLayer | null): boolean {
  return deployment?.config.allowUserKeys !== false;
}

/** Whether built-in account-based plans (Olive, ChatGPT Plan) are offered (`allowAccountPlans`, default true). */
export function accountPlansAllowed(deployment: ModelConfigLayer | null): boolean {
  return deployment?.config.allowAccountPlans !== false;
}

type WorkspaceLayerLoader = (ownerId: string) => Promise<ModelConfigLayer | null>;
let loadWorkspace: WorkspaceLayerLoader | undefined;

/** Replace how workspace settings are read; undefined restores the database. */
export function setWorkspaceLayerLoaderForTests(loader?: WorkspaceLayerLoader): void {
  loadWorkspace = loader;
}

/**
 * The web settings of exactly `ownerId` as a layer, or null when there are
 * none. Never forwarded through a claim: a request's owner claimed between its
 * check and this read finds nothing rather than the account's settings.
 * Background work that may outlive a claim passes the owner it works for now
 * (canonicalizeStoredOwner) instead.
 */
export async function workspaceLayer(ownerId: string): Promise<ModelConfigLayer | null> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) return null;
  const [{ getServerPersistenceProvider }, { readWorkspaceModelConfig }] = await Promise.all([
    import('@/lib/persistence/server-provider'),
    import('@/lib/persistence/workspace-model-config'),
  ]);
  const { pool } = await getServerPersistenceProvider(databaseUrl);
  const stored = await readWorkspaceModelConfig(pool, ownerId);
  if (!stored) return null;
  if (stored.unreadableSecrets.length) {
    log.warn(
      `Workspace keys for ${stored.unreadableSecrets.length} provider(s) cannot be read with the current instance secret; they have to be entered again`,
    );
  }
  return { source: 'workspace', config: stored.config, revision: stored.revision };
}

/**
 * The workspace a request belongs to: its owner. A refused credential throws
 * (InvalidOwnerCredentialError, 401) rather than falling through to the
 * deployment's models. An owner minted for this request has no settings yet,
 * and a retired owner's settings moved to the account that claimed it: the
 * request gets no workspace, never the account's.
 */
export async function requestWorkspaceId(req: OwnerAuthRequest): Promise<string | null> {
  const { resolveRequestOwner, InvalidOwnerCredentialError } =
    await import('@/lib/server/identity/resolve');
  const outcome = await resolveRequestOwner(req);
  if (!outcome.ok) throw new InvalidOwnerCredentialError();
  if (outcome.principal.assurance === 'minted') return null;
  const ownerId = outcome.principal.ownerId;
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) return null;
  const [{ getServerPersistenceProvider }, { isOwnerRetired }] = await Promise.all([
    import('@/lib/persistence/server-provider'),
    import('@/lib/persistence/owner-merges'),
  ]);
  const { pool } = await getServerPersistenceProvider(databaseUrl);
  return (await isOwnerRetired(pool, ownerId)) ? null : ownerId;
}

/**
 * {@link requestWorkspaceId} for a principal the Runtime already authenticated.
 * A retired owner is refused (OwnerRetiredError), as by every Runtime handler.
 */
export async function principalWorkspaceId(principal: OwnerPrincipal): Promise<string | null> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (principal.assurance === 'minted' || !databaseUrl) return null;
  const [{ getServerPersistenceProvider }, { isOwnerRetired, OwnerRetiredError }] =
    await Promise.all([
      import('@/lib/persistence/server-provider'),
      import('@/lib/persistence/owner-merges'),
    ]);
  const { pool } = await getServerPersistenceProvider(databaseUrl);
  if (await isOwnerRetired(pool, principal.ownerId)) throw new OwnerRetiredError(principal.ownerId);
  return principal.ownerId;
}

/**
 * The workspace for background work on behalf of a stored owner (an agent
 * run, a generation job): the owner it belongs to now, forwarded through a
 * claim that happened since the work started. Only for owners taken from
 * durable records; a request's owner goes through {@link requestWorkspaceId}.
 */
export async function backgroundWorkspaceId(storedOwnerId: string): Promise<string> {
  if (!process.env.DATABASE_URL?.trim()) return storedOwnerId;
  const { canonicalizeStoredOwner } = await import('@/lib/persistence/owner-merges');
  return canonicalizeStoredOwner(storedOwnerId);
}

export interface ResolutionLayers {
  deployment: ModelConfigLayer | null;
  workspace: ModelConfigLayer | null;
}

/**
 * The providers only the workspace declares: a reference to an id the
 * deployment also declares resolves to the deployment's provider.
 */
export function workspaceOnlyProviders(
  workspace: ModelConfigLayer,
  deployment: ModelConfigLayer | null,
): Set<string> {
  const declared = deployment?.config.providers ?? {};
  return new Set(
    Object.keys(workspace.config.providers ?? {}).filter((id) => !Object.hasOwn(declared, id)),
  );
}

/**
 * Workspace-only providers whose preset is a built-in account-based plan
 * (Olive, ChatGPT Plan), dormant when `allowAccountPlans: false`.
 */
export function workspaceOnlyAccountPlanProviders(
  workspace: ModelConfigLayer,
  deployment: ModelConfigLayer | null,
): Set<string> {
  const declared = deployment?.config.providers ?? {};
  return new Set(
    Object.entries(workspace.config.providers ?? {})
      .filter(
        ([id, provider]) =>
          !Object.hasOwn(declared, id) &&
          (isAccountPlanPreset(provider.preset) || provider.preset === CHATGPT_PLAN_PROVIDER_ID),
      )
      .map(([id]) => id),
  );
}

/**
 * The workspace layer as the deployment lets it count. Assignments that name
 * a provider whose preset this build retired (the workspace's own or the
 * deployment's) are left out, so those slots follow their parents again. With
 * `allowUserKeys: false`, providers a workspace added earlier are not used:
 * they are left out, with the assignments that name them (an assignment whose
 * fallback alone names one keeps its model). With `allowAccountPlans: false`,
 * built-in account-based plan providers added by a workspace are left out
 * while keeping BYOK providers intact.
 */
export function usableWorkspace(
  stored: ModelConfigLayer | null,
  deployment: ModelConfigLayer | null,
): ModelConfigLayer | null {
  if (!stored) return stored;
  const retired = retiredProviderIds([deployment, stored]);
  const workspace: ModelConfigLayer = retired.size
    ? {
        ...stored,
        config: {
          ...stored.config,
          slots: withoutAssignmentsNaming(stored.config.slots, retired),
        } as ModelConfigFile,
      }
    : stored;
  if (!userKeysAllowed(deployment)) {
    const own = workspaceOnlyProviders(workspace, deployment);
    if (!own.size && !workspace.config.providers) return workspace;
    const slots = withoutAssignmentsNaming(workspace.config.slots, own);
    const { providers: _providers, ...rest } = workspace.config;
    return { ...workspace, config: { ...rest, slots } as ModelConfigFile };
  }
  if (!accountPlansAllowed(deployment)) {
    const disabled = workspaceOnlyAccountPlanProviders(workspace, deployment);
    if (!disabled.size) return workspace;
    const slots = withoutAssignmentsNaming(workspace.config.slots, disabled);
    const keptProviders = Object.fromEntries(
      Object.entries(workspace.config.providers ?? {}).filter(([id]) => !disabled.has(id)),
    );
    const { providers: _providers, ...rest } = workspace.config;
    return {
      ...workspace,
      config: {
        ...rest,
        ...(Object.keys(keptProviders).length ? { providers: keptProviders } : {}),
        slots,
      } as ModelConfigFile,
    };
  }
  return workspace;
}

/** The resolution over given layers; {@link lookupSlot} gathers them for a workspace. */
export function lookupFromLayers(
  slot: SlotId,
  { deployment, workspace: stored }: ResolutionLayers,
): SlotResolution {
  const workspace = usableWorkspace(stored, deployment);
  return resolveSlot(
    slot,
    [deployment, workspace].filter((entry): entry is ModelConfigLayer => !!entry),
  );
}

export async function lookupSlot(
  slot: SlotId,
  workspaceId: string | null,
  expectedRevision?: number,
): Promise<SlotResolution> {
  const { layer } = deploymentConfig();
  const workspace = workspaceId ? await (loadWorkspace ?? workspaceLayer)(workspaceId) : null;
  if (expectedRevision !== undefined && expectedRevision !== (workspace?.revision ?? 0)) {
    throw new StaleWorkspaceSettingsError(
      'The model settings have changed. Reopen the settings and try again.',
    );
  }
  return lookupFromLayers(slot, { deployment: layer, workspace });
}

export class StaleWorkspaceSettingsError extends Error {}

/** {@link lookupSlot} for a call site that knows its stage key. */
export function lookupStage(stage: LlmStage, workspaceId: string | null): Promise<SlotResolution> {
  return lookupSlot(slotForStage(stage), workspaceId);
}

export class SlotDisabledError extends Error {
  constructor(readonly slot: SlotId) {
    super(`The ${slot} capability is turned off in the model configuration`);
    this.name = 'SlotDisabledError';
  }
}

export class SlotUnassignedError extends Error {
  constructor(
    readonly slot: SlotId,
    /** In a locked subtree (`lock: all` over a root the deployment leaves unset). */
    readonly locked = false,
  ) {
    super(
      `No model is configured for ${slot}. Set one in the model settings, or assign the slot (or an ancestor) in openmaic.yml.`,
    );
    this.name = 'SlotUnassignedError';
  }
}

/**
 * A provider the workspace has configured (the deployment's, or its own as
 * the deployment lets it count), resolved by reference for a capability: what the
 * settings' test buttons check, so that the browser names a saved provider
 * and never sends its key. With `workspaceOnly`, only the workspace's own
 * providers (what the settings may edit, such as fetching a model list).
 * Throws SlotResolutionError when there is no such provider.
 */
export async function savedProviderTarget(
  ref: string,
  capability: SlotCapability,
  workspaceId: string | null,
  {
    workspaceOnly = false,
    providerOnly = false,
  }: {
    workspaceOnly?: boolean;
    /** The provider's connection without a model (listing the models it serves). */
    providerOnly?: boolean;
  } = {},
): Promise<ResolvedModelTarget> {
  const { layer: deployment } = deploymentConfig();
  const stored = workspaceId ? await (loadWorkspace ?? workspaceLayer)(workspaceId) : null;
  const workspace = usableWorkspace(stored, deployment);
  const layers = workspaceOnly
    ? [workspace].filter((entry): entry is ModelConfigLayer => !!entry)
    : [deployment, workspace].filter((entry): entry is ModelConfigLayer => !!entry);
  const target = resolveModelReference(ref, capability, layers, { providerOnly });
  // A deployment's provider of the same id outranks the workspace's.
  if (
    workspaceOnly &&
    deployment?.config.providers &&
    Object.hasOwn(deployment.config.providers, target.providerId)
  ) {
    throw new SlotResolutionError("reference: the provider is the deployment's");
  }
  return target;
}

/** Admission checks use the same resolver as the worker, before creating asynchronous work. */
export async function assertWorkspaceModelsAuthorized(
  workspaceId: string | null,
  slots: readonly SlotId[],
): Promise<void> {
  const { layer: deployment } = deploymentConfig();
  const workspace = workspaceId ? await (loadWorkspace ?? workspaceLayer)(workspaceId) : null;
  for (const slot of slots) {
    try {
      lookupFromLayers(slot, { deployment, workspace });
    } catch (error) {
      if (error instanceof ModelAuthorizationError) throw error;
      if (!(error instanceof SlotResolutionError)) throw error;
    }
  }
}
