import type { ConfiguredTTSVoice } from '@/lib/audio/types';
/**
 * The model settings a workspace sees and edits (RFC #1701, tracked in #1725,
 * P2). This is the service behind `/v1/model-settings`: it reads the slot tree
 * with each slot's effective model, where it comes from (a server default,
 * the workspace's own choice, a lock, or a parent it follows) and whether it
 * is locked, and applies changes to the workspace layer. A slot in a locked
 * subtree cannot be written.
 *
 * Keys are write-only: a view carries a mask and whether a key is set, never
 * the key. Deployment providers (openmaic.yml, or the legacy server
 * configuration) are listed without anything about their credentials, and are
 * read-only. Every change is validated against the whole configuration before
 * it is stored, so a stored workspace configuration always resolves.
 */
import type { WebFetchProviderInfo } from '@/lib/web-fetch/types';
import { DEFAULT_WEB_FETCH_PROVIDER, webFetchProviderMetadata } from '@/lib/web-fetch/registry';
import { getVoiceRegistrationAdapter } from '@/lib/audio/voice-registration';
import { ModelAuthorizationError, providerModelAllowlist } from './model-authorization';
import { createHash, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import {
  MODEL_SLOTS,
  getSlot,
  isSlotId,
  type SlotCapability,
  type SlotId,
} from '@/lib/config/model-slots';
import {
  OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
  PROVIDER_PRESETS,
  catalogueModel,
  getProviderPreset,
  presetModel,
  presetModels,
  registryDefaultBaseUrl,
  registryRequiresApiKey,
  type CatalogueModel,
  type ProviderPreset,
} from '@/lib/config/provider-presets';
import { validateClientBaseUrl, validatePublicUrlForSSRF } from '@/lib/server/ssrf-guard';
import { hasMultipleEndpointHosts } from '@/lib/utils/endpoint-hosts';
import {
  presetOfficialRegionalEndpoint,
  presetRegionalEndpointTemplate,
} from '@/lib/config/official-endpoints';
import { isAccountPlanPreset } from '@/lib/config/token-plan-presets';

import {
  acceptsWorkspaceToolBaseUrl,
  isForceDisabled,
  isLocalEndpoint,
  isWorkspaceCustomImagePreset,
} from './media';
import { serverLanguageModelAdapter } from './server-adapters';
import { isPersonalInstallationOwner, type OwnerPrincipal } from '@/lib/server/identity';
import {
  checkModelConfigShape,
  parseModelRef,
  thinkingEffortIssue,
  type ModelConfigFile,
  type SlotAssignment,
} from './openmaic-yml';
import {
  defaultWebFetchProviderId,
  findAssignment,
  lockingNode,
  resolveSlot,
  retiredProviderIds,
  withoutAssignmentsNaming,
  SlotResolutionError,
  type ModelConfigLayer,
  type ResolvedModelTarget,
  type SlotResolution,
  type SlotSource,
} from './resolve-slot';
import {
  accountPlansAllowed,
  deploymentConfig,
  lookupFromLayers,
  usableWorkspace,
  userKeysAllowed,
  workspaceOnlyAccountPlanProviders,
  workspaceOnlyProviders,
} from './runtime';

type Provider = NonNullable<ModelConfigFile['providers']>[string];

export interface ProviderView {
  name?: string;
  id: string;
  preset: string;
  /**
   * The preset's display name and kind, for labels: served for every provider
   * (a deployment's included), whether or not the preset is one a workspace
   * may add from.
   */
  presetName: string;
  presetKind: ProviderPreset['kind'];
  /** Where it is declared: deployment providers are read-only. */
  source: 'deployment' | 'workspace';
  /** The plan whose account catalogue the personal owner can read, independently of these settings. */
  accountPlan?: string;
  baseUrl?: string;
  models?: string[];
  /**
   * Context windows the provider declares per chat model (ids from `models`).
   * Catalogue metadata still wins where it applies; the settings show these
   * only for models the catalogue does not describe.
   */
  modelContextWindows?: Record<string, number>;
  /**
   * Opt-in vision flags the provider declares per chat model (ids from `models`).
   * Catalogue metadata still wins when the catalogue knows the model.
   */
  modelVision?: Record<string, boolean>;
  /** Non-secret adapter options, also available when previewing an inactive provider. */
  options?: Record<string, string | number | boolean>;
  voices?: ConfiguredTTSVoice[];
  /**
   * The target its saved cloned voices must match (a model id), when its
   * speech service binds them to one: settings mark a saved voice that needs
   * cloning again as soon as they open.
   */
  cloneTarget?: string;
  /** What it offers, with the models to pick from per capability. */
  capabilities: CapabilityModels;
  /**
   * Capabilities of its preset the vendor reported the key's account does not
   * have: why `capabilities` leaves them out, as opposed to a capability the
   * deployment switched off or a custom endpoint cannot serve.
   */
  unsupportedCapabilities?: SlotCapability[];
  /** Workspace providers only. */
  key?: { set: boolean; mask?: string; unreadable?: boolean };
}

export type CapabilityModels = Partial<
  Record<
    SlotCapability,
    {
      models: CatalogueModel[];
      /** The capability registry's entry that serves it (for names, icons and voices). */
      registryId?: string;
    }
  >
>;

/** A preset a workspace can add a provider from, as the settings list it. */
export interface PresetView {
  id: string;
  name: string;
  kind: ProviderPreset['kind'];
  capabilities: CapabilityModels;
  /** Needs a base URL of its own (an OpenAI-compatible endpoint). */
  requiresBaseUrl: boolean;
  /**
   * Whether a workspace provider of this preset may set its own base URL: any
   * for chat, the official regional one for a regional service (Azure Speech).
   * False when the preset's capability endpoints span more than one hostname.
   */
  customEndpoint: boolean;
  /**
   * Per-capability endpoints the preset names (token plans). The settings
   * show these instead of each registry's default when the provider has no
   * `baseUrl` of its own.
   */
  capabilityBaseUrls?: Partial<Record<SlotCapability, string>>;
  /**
   * A regional service's official endpoint, with `<region>` for the region
   * (`https://<region>.tts.speech.microsoft.com`): the only endpoint it takes.
   */
  regionalEndpoint?: string;
  /** False when its chat endpoint has no model list to fetch. */
  supportsModelDiscovery?: false;
  /**
   * Assignments the preset recommends: the first-run wizard fills the empty
   * slots with them; connecting a token plan applies them over the slots.
   */
  recommended: Partial<Record<SlotId, string>>;
}

/**
 * A resolved target without anything secret or internal: no credentials or
 * proxy, and an endpoint only for the workspace's own providers (a
 * deployment's endpoint may name internal hosts).
 */
export type TargetView = Omit<
  ResolvedModelTarget,
  'apiKey' | 'credentials' | 'proxy' | 'baseUrl' | 'customBaseUrl'
> & { baseUrl?: string };

export type EffectiveView =
  | ({
      status: 'assigned';
      resolvedAt: SlotId;
      source: SlotSource;
      requirements: unknown;
    } & TargetView & {
        fallback?: TargetView;
      })
  | { status: 'disabled'; resolvedAt: SlotId; source: SlotSource }
  | { status: 'unassigned' }
  | { status: 'invalid'; message: string };

/**
 * Where a slot's value comes from, as its card says it: the server's default
 * on this slot, the workspace's own choice, the deployment's fixed value (a
 * locked subtree), the slot above it that it follows, or nothing at all.
 */
export type SlotSourceView =
  | { kind: 'default' }
  | { kind: 'workspace' }
  | { kind: 'locked' }
  | { kind: 'inherited'; from: SlotId }
  | { kind: 'unconfigured' };

export interface SlotView {
  slot: SlotId;
  parent: SlotId | null;
  capability: SlotCapability;
  configOnly: boolean;
  /**
   * In a locked subtree (the deployment's `lock` names the slot or an
   * ancestor, or `lock: all`): fixed by the administrator, not writable.
   */
  locked: boolean;
  source: SlotSourceView;
  /** The workspace's own assignment, if any (undefined: follows its parent). */
  assignment?: SlotAssignment;
  /**
   * What the deployment writes on this slot itself, if anything: the value
   * "Reset to server default" returns to (removing the workspace's own).
   */
  serverDefault?: SlotAssignment;
  effective: EffectiveView;
}

export interface ModelSettingsView {
  webFetchProviders?: WebFetchProviderInfo[];
  revision: number | null;
  /**
   * Whether users may add providers, keys and token plans of their own
   * (`allowUserKeys` in openmaic.yml, default true). Without it they choose
   * among the deployment's providers.
   */
  allowUserKeys: boolean;
  /** The presets a workspace may add providers from (empty without `allowUserKeys`). */
  presets: PresetView[];
  providers: ProviderView[];
  slots: SlotView[];
}

export type ModelSettingsChange =
  | {
      kind: 'slots';
      /** Per slot: an assignment, or null to turn it off, or absent to follow the parent. */
      set?: Partial<Record<string, SlotAssignment>>;
      clear?: string[];
    }
  | {
      kind: 'provider';
      name?: string;
      id: string;
      preset: string;
      /** Omitted: keep the stored key. Empty string: remove it. */
      apiKey?: string;
      baseUrl?: string | null;
      models?: string[] | null;
      /** Omitted: keep the stored windows. Null or empty: remove them all. */
      modelContextWindows?: Record<string, number> | null;
      /** Omitted: keep the stored vision flags. Null or empty: remove them all. */
      modelVision?: Record<string, boolean> | null;
    }
  | { kind: 'remove-provider'; id: string };

export class ModelSettingsError extends Error {
  constructor(
    readonly code:
      | 'SLOT_LOCKED'
      | 'UNKNOWN_SLOT'
      | 'PROVIDERS_NOT_ALLOWED'
      | 'PROVIDER_RESERVED'
      | 'UNKNOWN_PROVIDER'
      | 'INVALID_PROVIDER'
      | 'INVALID_ASSIGNMENT',
    message: string,
  ) {
    super(message);
    this.name = 'ModelSettingsError';
  }
}

function hasUserinfo(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.username !== '' || parsed.password !== '';
  } catch {
    return false;
  }
}

/** An endpoint as a view shows it: never with credentials in it. */
function viewEndpoint(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

/** A provider id as model references name it (openmaic.yml's grammar). */
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A key's last four characters, as far as that says nothing useful. */
function maskKey(key: string): string {
  return key.length >= 12 ? `…${key.slice(-4)}` : '…';
}

/**
 * What a provider can be assigned to, with its models: a workspace provider
 * with its own endpoint serves chat only (see media.ts), except official web search
 * and web fetch endpoints accepted by the registries. A preset whose
 * registry catalogue says nothing about the endpoint (an OpenAI-compatible
 * server) offers only the models the provider lists.
 */
function capabilityModels(
  preset: ProviderPreset | undefined,
  pinned?: string[],
  {
    chatOnly = false,
    baseUrl,
    workspace = false,
    deployment,
    providerId,
    declared,
    declaredVision,
    unsupported,
    assigned,
  }: {
    chatOnly?: boolean;
    baseUrl?: string;
    workspace?: boolean;
    deployment?: ModelConfigFile;
    providerId?: string;
    /** Context windows the provider declares per chat model (`modelContextWindows`). */
    declared?: Record<string, number>;
    /** Opt-in vision flags the provider declares per chat model (`modelVision`). */
    declaredVision?: Record<string, boolean>;
    /** Capabilities the account behind the key does not have (`unsupportedCapabilities`). */
    unsupported?: readonly SlotCapability[];
    /** Chat models the slots name on this provider. */
    assigned?: ReadonlySet<string>;
  } = {},
): CapabilityModels {
  const result: CapabilityModels = {};
  if (!preset) return result;
  for (const capability of Object.keys(preset.capabilities) as SlotCapability[]) {
    if (unsupported?.includes(capability)) continue;
    if (
      chatOnly &&
      capability !== 'chat' &&
      !isWorkspaceCustomImagePreset(capability, preset.id) &&
      !acceptsWorkspaceToolBaseUrl(capability, preset.capabilities[capability]!.registryId, baseUrl)
    )
      continue;
    // A provider the operator switched off for this capability is not offered.
    const registryId = preset.capabilities[capability]?.registryId;
    if (registryId && isForceDisabled(capability, registryId)) continue;
    const trusted = preset.trustsModelCatalogue !== false;
    const offered = trusted ? presetModels(preset, capability) : [];
    // A provider's own model list narrows (or names) the models it serves.
    const allowed =
      providerId && registryId
        ? providerModelAllowlist(deployment, providerId, registryId, capability)
        : undefined;
    let ids =
      (capability === 'chat' ||
        (capability === 'image' && preset.trustsModelCatalogue === false)) &&
      pinned?.length
        ? pinned
        : undefined;
    if (allowed) ids = workspace ? ids?.filter((id) => allowed.includes(id)) : allowed;
    const models = ids
      ? ids.map(
          (id) =>
            offered.find((model) => model.id === id) ??
            (trusted && capability === 'chat'
              ? presetModel(preset, capability, id)
              : catalogueModel(capability, registryId!, id)),
        )
      : [
          ...offered,
          // An older model stays listed where a slot still names it.
          ...(trusted && capability === 'chat'
            ? [...(assigned ?? [])]
                .filter((id) => !offered.some((model) => model.id === id))
                .map((id) => presetModel(preset, capability, id))
                .filter((model) => model.name !== model.id)
            : []),
        ];
    // Declared per-model metadata shows on a row the catalogue says nothing
    // about; the catalogue's own values stay, except on an endpoint the preset
    // says the catalogue does not describe (mirrors how the calls resolve it).
    const withDeclared =
      capability !== 'chat' || (!declared && !declaredVision)
        ? models
        : models.map((row) => {
            let next = row;
            const window =
              declared && Object.hasOwn(declared, row.id) ? declared[row.id] : undefined;
            if (
              window !== undefined &&
              (next.contextWindow === undefined || preset.trustsModelCatalogue === false)
            ) {
              next = { ...next, contextWindow: window };
            }
            const vision =
              declaredVision && Object.hasOwn(declaredVision, row.id)
                ? declaredVision[row.id]
                : undefined;
            if (
              vision !== undefined &&
              // An account model gets its input capabilities from the account's catalogue.
              !serverLanguageModelAdapter(registryId ?? '') &&
              (next.capabilities?.vision === undefined || preset.trustsModelCatalogue === false)
            ) {
              next = { ...next, capabilities: { ...next.capabilities, vision } };
            }
            return next;
          });
    result[capability] = { models: withDeclared, ...(registryId ? { registryId } : {}) };
  }
  return result;
}

/**
 * Why a workspace may not add a provider of this preset, or undefined when it
 * may: Bedrock falls back to the server's AWS credential chain, and a
 * self-hosted media, search or document service lives on the server's own
 * network (or needs an endpoint only the deployment may set).
 */
/** A chat preset whose default endpoint is on the server's own network (a local model server). */
function localChatDefault(preset: ProviderPreset): boolean {
  const chat = preset.capabilities.chat;
  if (!chat) return false;
  const endpoint = chat.baseUrl ?? registryDefaultBaseUrl('chat', chat.registryId);
  return endpoint !== undefined && isLocalEndpoint(endpoint);
}

/**
 * Whether a workspace provider of this preset must name its own endpoint: a
 * local model server, or a regional service whose default only names the
 * region as a placeholder (it takes its official regional endpoint).
 */
function needsOwnEndpoint(preset: ProviderPreset): boolean {
  return (
    preset.requiresBaseUrl === true ||
    localChatDefault(preset) ||
    presetRegionalEndpointTemplate(preset) !== undefined
  );
}

/** The official regional endpoint a workspace provider names, normalised, else undefined. */
function officialEndpointOf(provider: Pick<Provider, 'preset' | 'baseUrl'>): string | undefined {
  const preset = getProviderPreset(provider.preset);
  return preset && provider.baseUrl
    ? presetOfficialRegionalEndpoint(preset, provider.baseUrl)
    : undefined;
}

/** The endpoints a preset names per capability, omitting capabilities that use the registry default. */
function capabilityBaseUrlsOf(preset: ProviderPreset): Partial<Record<SlotCapability, string>> {
  const urls: Partial<Record<SlotCapability, string>> = {};
  for (const [capability, target] of Object.entries(preset.capabilities) as [
    SlotCapability,
    NonNullable<ProviderPreset['capabilities'][SlotCapability]>,
  ][]) {
    if (target.baseUrl) urls[capability] = target.baseUrl;
  }
  return urls;
}

/** True when a single `provider.baseUrl` cannot cover every capability endpoint. */
function presetHasMultipleEndpointHosts(preset: ProviderPreset): boolean {
  return hasMultipleEndpointHosts(Object.values(capabilityBaseUrlsOf(preset)));
}

function isBuiltInAccountPlanPreset(preset: ProviderPreset): boolean {
  return (
    isAccountPlanPreset(preset.id) ||
    Boolean(serverLanguageModelAdapter(preset.capabilities.chat?.registryId ?? ''))
  );
}

function workspacePresetProblem(
  preset: ProviderPreset,
  deployment: ModelConfigLayer | null,
): string | undefined {
  if (!accountPlansAllowed(deployment) && isBuiltInAccountPlanPreset(preset)) {
    return `${preset.name} is disabled by this deployment (allowAccountPlans: false)`;
  }
  if (preset.capabilities.chat?.registryId === 'bedrock') {
    return 'Amazon Bedrock can only be configured by the deployment (openmaic.yml)';
  }
  // A provider the server signs in to is offered where this installation can use it.
  const adapter = serverLanguageModelAdapter(preset.capabilities.chat?.registryId ?? '');
  const adapterProblem = adapter?.problem();
  if (adapterProblem) return adapterProblem.message;
  // The settings take one key per provider; a key pair stays in openmaic.yml.
  if (preset.requiresCredentials) {
    return `${preset.name} authenticates with a key pair, which only the deployment (openmaic.yml) can configure`;
  }
  if (
    preset.requiresBaseUrl &&
    !preset.capabilities.chat &&
    preset.id !== OPENAI_COMPATIBLE_IMAGE_PRESET_ID
  ) {
    return `A custom endpoint for ${preset.name} can only be configured by the deployment (openmaic.yml)`;
  }
  for (const [capability, target] of Object.entries(preset.capabilities) as [
    SlotCapability,
    NonNullable<ProviderPreset['capabilities'][SlotCapability]>,
  ][]) {
    if (capability === 'chat') continue;
    const endpoint = target.baseUrl ?? registryDefaultBaseUrl(capability, target.registryId);
    if (endpoint && isLocalEndpoint(endpoint)) {
      return `The ${preset.name} preset runs on the server's own network; only the deployment (openmaic.yml) can configure it`;
    }
  }
  return undefined;
}

/** A preset's name and kind as provider views carry them (its id, for a preset this build lacks). */
function presetLabel(presetId: string): Pick<ProviderView, 'presetName' | 'presetKind'> {
  const preset = getProviderPreset(presetId);
  return { presetName: preset?.name ?? presetId, presetKind: preset?.kind ?? 'single' };
}

function stripTarget(target: ResolvedModelTarget): TargetView {
  const {
    apiKey: _apiKey,
    credentials: _credentials,
    proxy: _proxy,
    baseUrl,
    customBaseUrl: _customBaseUrl,
    ...rest
  } = target;
  return {
    ...rest,
    ...(target.providerSource === 'workspace' && baseUrl ? { baseUrl: viewEndpoint(baseUrl) } : {}),
  };
}

function effectiveView(resolution: SlotResolution): EffectiveView {
  if (resolution.status === 'unassigned') return { status: 'unassigned' };
  if (resolution.status === 'disabled') {
    return { status: 'disabled', resolvedAt: resolution.resolvedAt, source: resolution.source };
  }
  const { fallback, requirements, resolvedAt, source } = resolution;
  return {
    status: 'assigned',
    resolvedAt,
    source,
    requirements,
    ...stripTarget(resolution),
    ...(fallback ? { fallback: stripTarget(fallback) } : {}),
  };
}

function effectiveFor(
  slot: SlotId,
  layers: { deployment: ModelConfigLayer | null; workspace: ModelConfigLayer | null },
): EffectiveView {
  try {
    const resolution = lookupFromLayers(slot, layers);
    // The calls refuse a provider the operator switched off (media.ts).
    if (
      resolution.status === 'assigned' &&
      isForceDisabled(getSlot(slot).capability, resolution.registryId)
    ) {
      return {
        status: 'invalid',
        message: `${resolution.providerId} is switched off by the server`,
      };
    }
    return effectiveView(resolution);
  } catch (error) {
    if (error instanceof SlotResolutionError || error instanceof ModelAuthorizationError)
      return { status: 'invalid', message: error.message };
    throw error;
  }
}

export interface StoredWorkspaceConfig {
  config: ModelConfigFile;
  revision: number;
  unreadableSecrets: string[];
}

/** Where a slot's value comes from, over the layers as the calls see them. */
function sourceFor(
  slot: SlotId,
  deployment: ModelConfigLayer | null,
  workspace: ModelConfigLayer | null,
): SlotSourceView {
  const found = findAssignment(slot, deployment ?? undefined, workspace ?? undefined);
  if (!found) {
    if (getSlot(slot).capability === 'webFetch') {
      return { kind: lockingNode(deployment?.config, slot) !== undefined ? 'locked' : 'default' };
    }
    return { kind: 'unconfigured' };
  }
  if (found.node !== slot) return { kind: 'inherited', from: found.node };
  return { kind: found.source };
}

/**
 * A provider's view with the clone target its saved voices must match, as its
 * speech service's voice-registration adapter resolves it (nothing secret).
 */
function withCloneTarget(view: ProviderView): ProviderView {
  const registryId = view.capabilities.tts?.registryId;
  const cloneTarget = registryId
    ? getVoiceRegistrationAdapter(registryId)?.cloneTarget?.()
    : undefined;
  return cloneTarget ? { ...view, cloneTarget } : view;
}

/** The view of the settings for a workspace's stored configuration (or none). */
/** The chat models the slots of the layers name on a provider. */
function assignedChatModels(
  providerId: string,
  ...layers: (ModelConfigLayer | null | undefined)[]
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const layer of layers) {
    for (const [slot, assignment] of Object.entries(layer?.config.slots ?? {})) {
      if (!assignment || !isSlotId(slot) || getSlot(slot).capability !== 'chat') continue;
      const refs =
        typeof assignment === 'string' ? [assignment] : [assignment.model, assignment.fallback];
      for (const ref of refs) {
        if (ref?.startsWith(`${providerId}:`)) ids.add(ref.slice(providerId.length + 1));
      }
    }
  }
  return ids;
}

export function modelSettingsView(
  stored: StoredWorkspaceConfig | null,
  owner?: OwnerPrincipal,
): ModelSettingsView {
  const { layer: deployment } = deploymentConfig();
  const workspace: ModelConfigLayer | null = stored
    ? { source: 'workspace', config: stored.config }
    : null;
  const deploymentProviders = deployment?.config.providers ?? {};
  // The workspace as the calls count it: without user keys, providers it
  // added earlier (and the assignments naming them) are dormant and left out.
  const counted = usableWorkspace(workspace, deployment);
  const workspaceProviders = counted?.config.providers ?? {};
  const unreadable = new Set(stored?.unreadableSecrets ?? []);

  const implicitId = defaultWebFetchProviderId(
    [deployment, counted].filter((layer): layer is ModelConfigLayer => !!layer),
  );
  const providers: ProviderView[] = [
    ...Object.entries(deploymentProviders).map(([id, provider]) =>
      withCloneTarget({
        id,
        preset: provider.preset,
        ...presetLabel(provider.preset),
        source: 'deployment' as const,
        ...(provider.name ? { name: provider.name } : {}),
        ...(provider.models ? { models: [...provider.models] } : {}),
        ...(provider.modelContextWindows
          ? { modelContextWindows: { ...provider.modelContextWindows } }
          : {}),
        ...(provider.modelVision ? { modelVision: { ...provider.modelVision } } : {}),
        ...(provider.options ? { options: { ...provider.options } } : {}),
        ...(provider.voices ? { voices: provider.voices.map((voice) => ({ ...voice })) } : {}),
        ...(provider.unsupportedCapabilities
          ? { unsupportedCapabilities: [...provider.unsupportedCapabilities] }
          : {}),
        capabilities: capabilityModels(getProviderPreset(provider.preset), provider.models, {
          deployment: deployment?.config,
          providerId: id,
          declared: provider.modelContextWindows,
          declaredVision: provider.modelVision,
          unsupported: provider.unsupportedCapabilities,
          assigned: assignedChatModels(id, deployment, counted),
        }),
      }),
    ),
    ...Object.entries(workspaceProviders).map(([id, provider]) =>
      withCloneTarget({
        id,
        preset: provider.preset,
        ...presetLabel(provider.preset),
        source: 'workspace' as const,
        ...(provider.name ? { name: provider.name } : {}),
        ...(provider.baseUrl ? { baseUrl: viewEndpoint(provider.baseUrl) } : {}),
        ...(provider.models ? { models: [...provider.models] } : {}),
        ...(provider.modelContextWindows
          ? { modelContextWindows: { ...provider.modelContextWindows } }
          : {}),
        ...(provider.modelVision ? { modelVision: { ...provider.modelVision } } : {}),
        ...(provider.options ? { options: { ...provider.options } } : {}),
        ...(provider.voices ? { voices: provider.voices.map((voice) => ({ ...voice })) } : {}),
        ...(provider.unsupportedCapabilities
          ? { unsupportedCapabilities: [...provider.unsupportedCapabilities] }
          : {}),
        capabilities: capabilityModels(getProviderPreset(provider.preset), provider.models, {
          workspace: true,
          deployment: deployment?.config,
          providerId: id,
          // An official regional endpoint is the service's own, not a custom one.
          chatOnly: provider.baseUrl !== undefined && !officialEndpointOf(provider),
          baseUrl: provider.baseUrl,
          declared: provider.modelContextWindows,
          declaredVision: provider.modelVision,
          unsupported: provider.unsupportedCapabilities,
          assigned: assignedChatModels(id, deployment, counted),
        }),
        key: {
          set: Boolean(provider.apiKey) || unreadable.has(id),
          ...(provider.apiKey ? { mask: maskKey(provider.apiKey) } : {}),
          ...(unreadable.has(id) ? { unreadable: true } : {}),
        },
      }),
    ),
    {
      id: implicitId,
      preset: DEFAULT_WEB_FETCH_PROVIDER.id,
      ...presetLabel(DEFAULT_WEB_FETCH_PROVIDER.id),
      source: 'deployment',
      capabilities: { webFetch: { models: [], registryId: DEFAULT_WEB_FETCH_PROVIDER.id } },
    },
  ];

  if (owner && isPersonalInstallationOwner(owner) && accountPlansAllowed(deployment)) {
    for (const provider of providers) {
      const registryId = provider.capabilities.chat?.registryId;
      const adapter = registryId && serverLanguageModelAdapter(registryId);
      if (adapter && !adapter.problem()) provider.accountPlan = registryId;
    }
  }

  const deploymentSlots = deployment?.config.slots ?? {};
  const workspaceSlots = counted?.config.slots ?? {};
  const layers = { deployment, workspace };
  const slots: SlotView[] = MODEL_SLOTS.map(({ id }) => {
    const definition = getSlot(id);
    return {
      slot: id,
      parent: (definition.parent as SlotId | null) ?? null,
      capability: definition.capability,
      configOnly: 'configOnly' in definition && definition.configOnly === true,
      locked: lockingNode(deployment?.config, id) !== undefined,
      source: sourceFor(id, deployment, counted),
      ...(Object.hasOwn(workspaceSlots, id)
        ? { assignment: workspaceSlots[id as keyof typeof workspaceSlots] }
        : {}),
      ...(Object.hasOwn(deploymentSlots, id)
        ? { serverDefault: deploymentSlots[id as keyof typeof deploymentSlots] }
        : // Unset, web fetch falls back to the built-in reader: the server's default.
          definition.capability === 'webFetch'
          ? { serverDefault: implicitId }
          : {}),
      effective: effectiveFor(id, layers),
    };
  });

  const allowUserKeys = userKeysAllowed(deployment);
  const presets: PresetView[] = allowUserKeys
    ? PROVIDER_PRESETS.filter((preset) => !workspacePresetProblem(preset, deployment)).map(
        (preset) => {
          const capabilities = capabilityModels(preset);
          const regionalEndpoint = presetRegionalEndpointTemplate(preset);
          const capabilityBaseUrls = capabilityBaseUrlsOf(preset);
          const multiHost = presetHasMultipleEndpointHosts(preset);
          return {
            id: preset.id,
            name: preset.name,
            kind: preset.kind,
            capabilities,
            requiresBaseUrl: needsOwnEndpoint(preset),
            customEndpoint:
              !multiHost &&
              (Boolean(preset.capabilities.chat) ||
                preset.id === OPENAI_COMPATIBLE_IMAGE_PRESET_ID ||
                regionalEndpoint !== undefined),
            ...(Object.keys(capabilityBaseUrls).length ? { capabilityBaseUrls } : {}),
            ...(regionalEndpoint ? { regionalEndpoint } : {}),
            ...(preset.capabilities.chat?.supportsModelDiscovery === false
              ? { supportsModelDiscovery: false as const }
              : {}),
            // Only what can be assigned: a capability the operator switched off is out.
            recommended: Object.fromEntries(
              Object.entries(preset.recommended ?? {}).filter(
                ([slot]) => isSlotId(slot) && capabilities[getSlot(slot).capability],
              ),
            ) as PresetView['recommended'],
          };
        },
      )
    : [];

  return {
    revision: stored?.revision ?? null,
    allowUserKeys,
    presets,
    providers,
    slots,
    webFetchProviders: webFetchProviderMetadata(),
  };
}

async function checkProvider(
  id: string,
  provider: Provider,
  deployment: ModelConfigLayer | null,
): Promise<void> {
  const preset = getProviderPreset(provider.preset);
  if (!preset) throw new ModelSettingsError('INVALID_PROVIDER', 'Unknown preset');
  const problem = workspacePresetProblem(preset, deployment);
  if (problem) throw new ModelSettingsError('INVALID_PROVIDER', problem);
  // A proxy would route around the transport the checks below rely on.
  if (provider.proxy) {
    throw new ModelSettingsError(
      'INVALID_PROVIDER',
      'A proxy can only be configured by the deployment (openmaic.yml)',
    );
  }
  // Only chat goes through the pinned, redirect-refusing transport: media,
  // search and document services are reached at a preset's own endpoints
  // (lib/server/model-config/media.ts refuses anything else at run time). A
  // regional service's own endpoint names its region on the official host.
  const regional = presetRegionalEndpointTemplate(preset);
  const customImagePreset = preset.id === OPENAI_COMPATIBLE_IMAGE_PRESET_ID;
  if (provider.baseUrl && !preset.capabilities.chat && !customImagePreset) {
    if (regional && presetOfficialRegionalEndpoint(preset, provider.baseUrl)) return;
    throw new ModelSettingsError(
      'INVALID_PROVIDER',
      regional
        ? `${preset.name} takes only its official regional endpoint (${regional})`
        : `A custom endpoint for ${preset.name} can only be configured by the deployment (openmaic.yml)`,
    );
  }
  // A local model server's default endpoint is the server's own network: a
  // workspace names where its own one runs.
  if (needsOwnEndpoint(preset) && !provider.baseUrl) {
    throw new ModelSettingsError(
      'INVALID_PROVIDER',
      regional
        ? `The ${preset.name} preset needs its regional endpoint (${regional})`
        : `The ${preset.name} preset needs a base URL`,
    );
  }
  if (provider.baseUrl) {
    // An endpoint is stored and shown in the clear: a password in it is not.
    if (hasUserinfo(provider.baseUrl)) {
      throw new ModelSettingsError(
        'INVALID_PROVIDER',
        'Put credentials in the API key, not in the base URL',
      );
    }
    if (customImagePreset) {
      if (provider.baseUrl.includes('?') || provider.baseUrl.includes('#')) {
        throw new ModelSettingsError(
          'INVALID_PROVIDER',
          'Base URL must not contain a query string or fragment',
        );
      }
      if (isLocalEndpoint(provider.baseUrl)) {
        throw new ModelSettingsError(
          'INVALID_PROVIDER',
          `The ${preset.name} preset cannot target a local network from workspace settings; configure local endpoints in openmaic.yml`,
        );
      }
      const problem = await validatePublicUrlForSSRF(provider.baseUrl);
      if (problem) throw new ModelSettingsError('INVALID_PROVIDER', problem);
    } else {
      const problem = await validateClientBaseUrl(provider.baseUrl);
      if (problem) throw new ModelSettingsError('INVALID_PROVIDER', problem);
    }
  }
  void id;
}

/**
 * Drop the slot assignments that name a provider (as their model or their
 * fallback), so those slots follow their parents again; `which` narrows the
 * slots affected.
 */
function dropAssignmentsNaming(
  slots: Record<string, SlotAssignment>,
  providerId: string,
  which?: (slot: SlotId) => boolean,
): void {
  for (const [slot, assignment] of Object.entries(slots)) {
    if (assignment === null) continue;
    if (which && !(isSlotId(slot) && which(slot))) continue;
    const refs =
      typeof assignment === 'string' ? [assignment] : [assignment.model, assignment.fallback];
    if (refs.some((ref) => ref?.split(':')[0] === providerId)) delete slots[slot];
  }
}

/**
 * Apply a change to a workspace's configuration and return the configuration
 * to store. Throws ModelSettingsError for a change the workspace may not make
 * or that would not resolve.
 */
export async function applyModelSettingsChange(
  current: ModelConfigFile | null,
  change: ModelSettingsChange,
  {
    unsupportedCapabilities: reported,
  }: {
    /**
     * For a provider change that saves a key: the capabilities the plan's
     * vendor reported the key's account does not have (see
     * lib/server/plan-status). Absent, the preset's capabilities stand.
     */
    unsupportedCapabilities?: readonly SlotCapability[];
  } = {},
): Promise<ModelConfigFile> {
  const { layer: deployment } = deploymentConfig();
  const deploymentProviders = deployment?.config.providers ?? {};
  const allowProviders = userKeysAllowed(deployment);
  const next: ModelConfigFile = {
    ...(current?.providers ? { providers: { ...current.providers } } : {}),
    ...(current?.slots ? { slots: { ...current.slots } } : {}),
  };
  const slots = (next.slots ??= {}) as Record<string, SlotAssignment>;
  const providers = (next.providers ??= {});

  if (change.kind === 'slots') {
    // Without user keys or account plans, an assignment may not name a
    // dormant provider the workspace kept from before.
    if ((!allowProviders || !accountPlansAllowed(deployment)) && current) {
      const forbidden = !allowProviders
        ? workspaceOnlyProviders({ source: 'workspace', config: current }, deployment)
        : workspaceOnlyAccountPlanProviders({ source: 'workspace', config: current }, deployment);
      for (const [slot, assignment] of Object.entries(change.set ?? {})) {
        const refs =
          assignment === null || assignment === undefined
            ? []
            : typeof assignment === 'string'
              ? [assignment]
              : [assignment.model, assignment.fallback];
        if (refs.some((ref) => typeof ref === 'string' && forbidden.has(ref.split(':')[0]))) {
          throw new ModelSettingsError(
            'INVALID_ASSIGNMENT',
            !allowProviders
              ? `${slot} cannot use a workspace provider: this deployment does not allow them`
              : `${slot} cannot use a built-in account plan: this deployment disables them`,
          );
        }
      }
    }
    for (const slot of change.clear ?? []) {
      if (!isSlotId(slot)) throw new ModelSettingsError('UNKNOWN_SLOT', `Unknown slot ${slot}`);
    }
    // A locked slot fixes its whole subtree: no slot under it may be set
    // either. Clearing one is allowed: it only drops a stale assignment the
    // workspace made before the lock, which nothing reads.
    for (const slot of Object.keys(change.set ?? {})) {
      if (!isSlotId(slot)) throw new ModelSettingsError('UNKNOWN_SLOT', `Unknown slot ${slot}`);
      const lockedAt = lockingNode(deployment?.config, slot);
      if (lockedAt !== undefined) {
        throw new ModelSettingsError(
          'SLOT_LOCKED',
          lockedAt === slot
            ? `${slot} is fixed by the administrator`
            : `${slot} is fixed by the administrator (with ${lockedAt})`,
        );
      }
    }
    for (const [slot, assignment] of Object.entries(change.set ?? {})) {
      const issue = thinkingEffortIssue(slot as SlotId, assignment as SlotAssignment);
      if (issue) throw new ModelSettingsError('INVALID_ASSIGNMENT', issue);
    }
    for (const slot of change.clear ?? []) delete slots[slot];
    for (const [slot, assignment] of Object.entries(change.set ?? {})) {
      slots[slot] = assignment as SlotAssignment;
    }
  } else if (change.kind === 'provider') {
    if (!PROVIDER_ID.test(change.id)) {
      throw new ModelSettingsError(
        'INVALID_PROVIDER',
        'A provider id is lowercase letters, digits and dashes',
      );
    }
    if (!allowProviders) {
      throw new ModelSettingsError(
        'PROVIDERS_NOT_ALLOWED',
        'This deployment does not let workspaces add providers',
      );
    }
    if (change.id === DEFAULT_WEB_FETCH_PROVIDER.id) {
      throw new ModelSettingsError(
        'PROVIDER_RESERVED',
        'The implicit web fetch reader id is reserved',
      );
    }
    if (Object.hasOwn(deploymentProviders, change.id)) {
      throw new ModelSettingsError('PROVIDER_RESERVED', 'The deployment declares this provider id');
    }
    const existing = Object.hasOwn(providers, change.id) ? providers[change.id] : undefined;
    const apiKey =
      change.apiKey === undefined
        ? existing?.apiKey
        : change.apiKey === ''
          ? undefined
          : change.apiKey;
    const changePreset = getProviderPreset(change.preset);
    const refusesGlobalEndpoint =
      changePreset !== undefined && presetHasMultipleEndpointHosts(changePreset);
    if (
      refusesGlobalEndpoint &&
      changePreset &&
      typeof change.baseUrl === 'string' &&
      change.baseUrl.trim()
    ) {
      throw new ModelSettingsError(
        'INVALID_PROVIDER',
        `${changePreset.name} uses a different endpoint for each capability, so a single API Host cannot be set`,
      );
    }
    // A multi-host plan cannot keep a stored global override: omit/null (and
    // any other edit that does not send a new URL) drops it so a stale value
    // does not keep overriding search, TTS and media.
    const typedBaseUrl = refusesGlobalEndpoint
      ? undefined
      : change.baseUrl === undefined
        ? existing?.baseUrl
        : (change.baseUrl ?? undefined);
    // An official regional endpoint is stored in its normalised form.
    const baseUrl =
      (typedBaseUrl && officialEndpointOf({ preset: change.preset, baseUrl: typedBaseUrl })) ||
      typedBaseUrl;
    const models = change.models === undefined ? existing?.models : (change.models ?? undefined);
    const declaredSource =
      change.modelContextWindows === undefined
        ? existing?.modelContextWindows
        : (change.modelContextWindows ?? undefined);
    // A window may only be declared for a model the provider's own list pins.
    // A change that replaces the list prunes declarations for models it
    // dropped; one that declares windows without touching the list is refused
    // when it names a model the list does not hold.
    if (declaredSource && Object.keys(declaredSource).length && change.models === undefined) {
      const stray = Object.keys(declaredSource).find(
        (modelId) => !(existing?.models ?? []).includes(modelId),
      );
      if (stray) {
        throw new ModelSettingsError(
          'INVALID_PROVIDER',
          `modelContextWindows: ${stray} is not in this provider's model list`,
        );
      }
    }
    // A provider without a pinned list serves catalogue models, where a
    // declared window never applies.
    const modelContextWindows =
      models?.length && declaredSource
        ? Object.fromEntries(
            Object.entries(declaredSource).filter(([modelId]) => models.includes(modelId)),
          )
        : undefined;
    const declaredVisionSource =
      change.modelVision === undefined ? existing?.modelVision : (change.modelVision ?? undefined);
    if (
      declaredVisionSource &&
      Object.keys(declaredVisionSource).length &&
      change.models === undefined
    ) {
      const stray = Object.keys(declaredVisionSource).find(
        (modelId) => !(existing?.models ?? []).includes(modelId),
      );
      if (stray) {
        throw new ModelSettingsError(
          'INVALID_PROVIDER',
          `modelVision: ${stray} is not in this provider's model list`,
        );
      }
    }
    const modelVision =
      models?.length && declaredVisionSource
        ? Object.fromEntries(
            Object.entries(declaredVisionSource).filter(([modelId]) => models.includes(modelId)),
          )
        : undefined;
    // What the account behind the key lacks belongs to that key: a new key
    // takes what its vendor reported (or nothing), an edit that keeps the key
    // and the endpoint keeps it, a custom endpoint is no longer the plan's.
    const unsupportedCapabilities = baseUrl
      ? undefined
      : change.apiKey !== undefined
        ? apiKey && reported?.length
          ? [...reported]
          : undefined
        : existing?.preset === change.preset && !existing.baseUrl
          ? existing.unsupportedCapabilities
          : undefined;
    const name = change.name?.trim() || existing?.name;
    const provider: Provider = {
      ...(name ? { name } : {}),
      preset: change.preset,
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(models?.length ? { models } : {}),
      ...(modelContextWindows && Object.keys(modelContextWindows).length
        ? { modelContextWindows }
        : {}),
      ...(modelVision && Object.keys(modelVision).length ? { modelVision } : {}),
      ...(unsupportedCapabilities?.length ? { unsupportedCapabilities } : {}),
    };
    await checkProvider(change.id, provider, deployment);
    providers[change.id] = provider;
    // A capability the account does not have: the assignments that used the
    // provider for it follow their parents again, as when it is removed.
    if (unsupportedCapabilities?.length) {
      dropAssignmentsNaming(slots, change.id, (slot) =>
        unsupportedCapabilities.includes(getSlot(slot).capability),
      );
    }
    // Removing the key leaves the provider unable to serve what needs one:
    // the assignments that used it for that follow their parents again, as
    // when the provider itself is removed.
    if (change.apiKey === '') {
      const preset = getProviderPreset(provider.preset)!;
      if (!preset.apiKeyOptional) {
        dropAssignmentsNaming(slots, change.id, (slot) => {
          const capability = getSlot(slot).capability;
          const registryId = preset.capabilities[capability]?.registryId;
          return !registryId || registryRequiresApiKey(capability, registryId);
        });
      }
    }
  } else {
    if (!Object.hasOwn(providers, change.id)) {
      throw new ModelSettingsError('UNKNOWN_PROVIDER', 'No such workspace provider');
    }
    delete providers[change.id];
    // Assignments that named it lose it and follow their parents again.
    dropAssignmentsNaming(slots, change.id);
  }

  const nextLayers: ModelConfigLayer[] = [
    ...(deployment ? [deployment] : []),
    { source: 'workspace', config: next },
  ];
  const retired = retiredProviderIds(nextLayers);
  // Repair saved references against the edited providers. Newly submitted
  // assignments still go through normal validation below.
  for (const [slot, assignment] of Object.entries(slots)) {
    if (change.kind === 'slots' && Object.hasOwn(change.set ?? {}, slot)) continue;
    const stale = new Set(retired);
    const refs =
      typeof assignment === 'string' ? [assignment] : [assignment?.model, assignment?.fallback];
    for (const ref of refs) {
      if (!ref) continue;
      const { providerId } = parseModelRef(ref);
      if (
        !Object.hasOwn(deploymentProviders, providerId) &&
        !Object.hasOwn(providers, providerId) &&
        !(slot === 'webFetch' && providerId === defaultWebFetchProviderId(nextLayers))
      ) {
        stale.add(providerId);
      }
    }
    const repaired = withoutAssignmentsNaming({ [slot]: assignment }, stale);
    if (Object.hasOwn(repaired, slot)) slots[slot] = repaired[slot];
    else delete slots[slot];
  }

  if (!Object.keys(slots).length) delete next.slots;
  if (!Object.keys(providers).length) delete next.providers;

  // The stored shape (provider ids, fields, references), as persistence checks it.
  const shape = checkModelConfigShape(next);
  if (!shape.config) {
    throw new ModelSettingsError(
      change.kind === 'slots' ? 'INVALID_ASSIGNMENT' : 'INVALID_PROVIDER',
      shape.issues.join('; '),
    );
  }

  // Every slot the workspace writes must resolve against the whole
  // configuration: providers declared, capabilities offered.
  // As the calls see it: without user keys, the assignments that name a
  // workspace provider are dormant and not checked (new ones were refused
  // above).
  const effective = usableWorkspace({ source: 'workspace', config: next }, deployment)!;
  const layers: ModelConfigLayer[] = [...(deployment ? [deployment] : []), effective];
  for (const slot of Object.keys(effective.config.slots ?? {})) {
    try {
      const resolution = resolveSlot(slot as SlotId, layers);
      if (
        resolution.status === 'assigned' &&
        isForceDisabled(getSlot(slot as SlotId).capability, resolution.registryId)
      ) {
        throw new ModelSettingsError(
          'INVALID_ASSIGNMENT',
          `${slot} cannot use ${resolution.providerId}: the server switched it off`,
        );
      }
      if (resolution.status === 'assigned' && getSlot(slot as SlotId).capability !== 'chat') {
        for (const target of [resolution, resolution.fallback]) {
          const capability = getSlot(slot as SlotId).capability;
          if (
            target?.providerSource === 'workspace' &&
            target.customBaseUrl &&
            !isWorkspaceCustomImagePreset(capability, target.presetId) &&
            !acceptsWorkspaceToolBaseUrl(capability, target.registryId, target.baseUrl)
          ) {
            throw new ModelSettingsError(
              'INVALID_ASSIGNMENT',
              `${slot} cannot use ${target.providerId}: a workspace provider with its own endpoint serves chat slots only`,
            );
          }
        }
      }
    } catch (error) {
      if (error instanceof ModelAuthorizationError) throw error;
      if (error instanceof SlotResolutionError) {
        throw new ModelSettingsError('INVALID_ASSIGNMENT', error.message);
      }
      throw error;
    }
  }
  return next;
}

/**
 * The workspace providers whose stored key a change removes on purpose (an
 * empty key), so that a key the instance can no longer open is deleted too
 * rather than carried over.
 */
export function keysClearedBy(change: ModelSettingsChange): string[] {
  return change.kind === 'provider' && change.apiKey === '' ? [change.id] : [];
}

/** Providers and slot assignments proposed from elsewhere (settings a browser kept). */
export interface ModelSettingsProposal {
  /** Each checked on its own (see {@link importedProviderSchema}). */
  providers?: Record<string, unknown>;
  slots?: Record<string, SlotAssignment>;
}

/**
 * An item of a proposal: provider ids and slot ids are separate namespaces (a
 * provider may be called `tts`, like the slot), so every answer names the kind.
 */
export interface ModelSettingsItem {
  kind: 'provider' | 'slot';
  id: string;
}

export interface ModelSettingsImport {
  config: ModelConfigFile;
  /** What was taken. */
  imported: ModelSettingsItem[];
  /**
   * What was left out, and why. For a provider id the workspace already
   * declares (an existing setting always wins, and is not replaced; a repeated
   * import finds its own items there), `code` is `EXISTS_SAME` when the stored
   * provider is the proposed one (same preset, key, endpoint and models: the
   * browser may let go of its copy) and `EXISTS_DIFFERENT` otherwise (including
   * a stored key this instance cannot open); nothing else is said about the
   * stored provider. A slot the workspace already sets is `EXISTS`.
   * `PROVIDER_RESERVED` is a provider id the deployment declares, `MALFORMED`
   * an item of the wrong shape, else the code of the check that refused it.
   */
  skipped: (ModelSettingsItem & { code: string; reason: string })[];
}

/** One proposed provider: what an edit may set. */
const importedProviderSchema = z
  .object({
    preset: z.string().min(1),
    apiKey: z.string().min(1).optional(),
    baseUrl: z.string().min(1).optional(),
    models: z.array(z.string().min(1)).min(1).optional(),
    modelContextWindows: z.record(z.string().min(1), z.number().int().positive()).optional(),
    modelVision: z.record(z.string().min(1), z.boolean()).optional(),
  })
  .strict();

/** Equal secrets, compared in constant time (digests, so lengths do not show). */
function sameSecret(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Whether a stored workspace provider is the proposed one, as an import would
 * store it: same preset, key, endpoint (an official regional endpoint in its
 * normalised form) and models.
 */
function storesProposedProvider(
  stored: Provider,
  proposed: z.infer<typeof importedProviderSchema>,
): boolean {
  const baseUrl =
    (proposed.baseUrl &&
      officialEndpointOf({ preset: proposed.preset, baseUrl: proposed.baseUrl })) ||
    proposed.baseUrl;
  const models = (list: string[] | undefined) => JSON.stringify(list?.length ? list : []);
  const sortedRecord = (map: Record<string, unknown> | undefined) =>
    JSON.stringify(
      map && Object.keys(map).length
        ? Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)))
        : {},
    );
  // Evaluated in full, so the answer takes as long whichever part differs.
  const sameKey = sameSecret(stored.apiKey, proposed.apiKey);
  return (
    sameKey &&
    stored.preset === proposed.preset &&
    stored.baseUrl === baseUrl &&
    models(stored.models) === models(proposed.models) &&
    sortedRecord(stored.modelContextWindows) === sortedRecord(proposed.modelContextWindows) &&
    sortedRecord(stored.modelVision) === sortedRecord(proposed.modelVision)
  );
}

/**
 * Merge a proposal into a workspace's configuration, one item at a time and
 * under the same checks as an edit. Nothing already there is replaced: a
 * provider id the workspace or the deployment already declares, a slot the
 * workspace already set or one in a locked subtree, are left as they are. Items
 * that fail a check are skipped with the reason; the rest are kept.
 */
export async function importModelSettings(
  current: ModelConfigFile | null,
  proposal: ModelSettingsProposal,
): Promise<ModelSettingsImport> {
  const { layer: deployment } = deploymentConfig();
  let config: ModelConfigFile = current ?? {};
  const imported: ModelSettingsImport['imported'] = [];
  const skipped: ModelSettingsImport['skipped'] = [];
  const attempt = async (item: ModelSettingsItem, change: ModelSettingsChange) => {
    try {
      config = await applyModelSettingsChange(config, change);
      imported.push(item);
    } catch (error) {
      if (error instanceof ModelAuthorizationError) {
        skipped.push({ ...item, code: 'INVALID_ASSIGNMENT', reason: error.message });
        return;
      }
      if (!(error instanceof ModelSettingsError)) throw error;
      skipped.push({ ...item, code: error.code, reason: error.message });
    }
  };

  for (const [id, provider] of Object.entries(proposal.providers ?? {})) {
    const item = { kind: 'provider', id } as const;
    const parsed = importedProviderSchema.safeParse(provider);
    if (Object.hasOwn(config.providers ?? {}, id)) {
      const same = parsed.success && storesProposedProvider(config.providers![id], parsed.data);
      skipped.push(
        same
          ? { ...item, code: 'EXISTS_SAME', reason: 'The workspace already holds this provider' }
          : {
              ...item,
              code: 'EXISTS_DIFFERENT',
              reason: 'A provider with this id already exists with other settings',
            },
      );
      continue;
    }
    if (Object.hasOwn(deployment?.config.providers ?? {}, id)) {
      skipped.push({
        ...item,
        code: 'PROVIDER_RESERVED',
        reason: 'The deployment declares this provider id',
      });
      continue;
    }
    if (!parsed.success) {
      skipped.push({ ...item, code: 'MALFORMED', reason: 'Malformed provider settings' });
      continue;
    }
    await attempt(item, { kind: 'provider', id, ...parsed.data });
  }
  for (const [slot, assignment] of Object.entries(proposal.slots ?? {})) {
    const item = { kind: 'slot', id: slot } as const;
    if (Object.hasOwn(config.slots ?? {}, slot)) {
      skipped.push({ ...item, code: 'EXISTS', reason: 'The workspace already sets this slot' });
      continue;
    }
    await attempt(item, { kind: 'slots', set: { [slot]: assignment } });
  }
  return { config, imported, skipped };
}
