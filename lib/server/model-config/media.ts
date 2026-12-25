import type { ConfiguredTTSVoice } from '@/lib/audio/types';
/**
 * Media and tool capabilities from slot resolutions (RFC #1701, tracked in
 * #1725): text to speech, speech recognition, images, video, web search and
 * document extraction.
 *
 * Media calls use the configured deployment or workspace slot. Resolution
 * fails when the slot is off or unassigned.
 *
 * A connection is `managed` when its endpoint is operator configuration
 * (deployment or legacy providers), which media routes already trust. A
 * workspace provider's endpoint was typed by a user: it is validated like a
 * caller-supplied base URL, and a workspace may not set a proxy.
 */
import { getWebFetchProvider } from '@/lib/web-fetch/registry';
import { isOfficialWebSearchBaseUrl, WEB_SEARCH_PROVIDERS } from '@/lib/web-search/constants';
import type { WebSearchProviderId } from '@/lib/web-search/types';
import { assertDeploymentModelAuthorized, selectsUpstreamModel } from './model-authorization';
import { presetIdFor } from '@/lib/config/preset-ids';
import { getSlot, type SlotCapability, type SlotId } from '@/lib/config/model-slots';
import {
  getProviderPreset,
  OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
  registryDefaultBaseUrl,
} from '@/lib/config/provider-presets';
import { apiError, modelAuthorizationResponse } from '@/lib/server/api-response';
import { InvalidOwnerCredentialError } from '@/lib/server/identity/resolve';
import { invalidOwnerCredentialResponse } from '@/lib/server/identity/with-owner';

import { isServerProviderDisabled } from '@/lib/server/provider-config';
import { isIP } from 'node:net';
import { isPrivateIP } from '@/lib/server/ssrf-guard';

import type { ResolvedModelTarget } from './resolve-slot';
import {
  backgroundWorkspaceId,
  deploymentConfig,
  lookupSlot,
  SlotDisabledError,
  SlotUnassignedError,
  StaleWorkspaceSettingsError,
} from './runtime';

export { adapterOptions } from './adapter-options';

/** The force-off section (`<CAP>_<VENDOR>_ENABLED=false`) that covers a slot's capability. */
const FORCE_OFF_SECTION = {
  tts: 'tts',
  asr: 'asr',
  image: 'image',
  video: 'video',
  webSearch: 'webSearch',
} as const;

/**
 * Whether the operator switched this provider off for the capability
 * (`<CAP>_<VENDOR>_ENABLED=false`, see DISABLE_ENV_MAPS), whoever assigns it.
 */
export function isForceDisabled(capability: string, registryId: string): boolean {
  const section = FORCE_OFF_SECTION[capability as keyof typeof FORCE_OFF_SECTION];
  return section !== undefined && isServerProviderDisabled(section, registryId);
}

/** A workspace provider tried to reach a media capability at its own endpoint. */
export class WorkspaceEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceEndpointError';
  }
}

export type MediaSlot = Extract<
  SlotId,
  'tts' | 'asr' | 'image' | 'video' | 'webSearch' | 'webFetch' | 'document'
>;

export interface MediaConnection {
  /** The capability's registry id (e.g. `minimax-tts`, `tavily`). */
  providerId: string;
  /** The configured service ID, distinguishing two accounts using the same preset. */
  serviceId?: string;
  /** The deployment provider supplying the credential, when resolved by slot. */
  deploymentProviderId?: string;
  /** Absent: the provider's default model. */
  modelId?: string;
  apiKey?: string;
  baseUrl?: string;
  /** Multi-part credentials (AliDocMind's key pair). */
  credentials?: Record<string, string>;
  proxy?: string;
  /** The provider's non-secret options (openmaic.yml `options`): its adapter's settings. */
  options?: Record<string, string | number | boolean>;
  voices?: ConfiguredTTSVoice[];
  /** The provider is operator configuration (deployment or server providers). */
  managed: boolean;
  /**
   * The base URL is user input (a client-sent one, a workspace provider's):
   * it runs under the strict public-network policy.
   */
  userEndpoint: boolean;
  /** True when the preset marks API keys as optional (e.g. custom OpenAI-compatible image). */
  apiKeyOptional?: boolean;
  /** False when the registry catalogue does not describe this endpoint's models. */
  trustsModelCatalogue?: false;
  /** Whether the connection came from a configured slot or a legacy default. */
  origin: 'configuration' | 'default';
}

/**
 * Whether an endpoint names this server's own network by its spelling
 * (localhost, a local name, a private address): the default endpoint of a
 * self-hosted preset. No DNS lookup: the public-only transports check the
 * resolved address when they connect.
 */
export function isLocalEndpoint(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return true;
  }
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    (isIP(host) !== 0 && isPrivateIP(host))
  );
}

/** Only registry-approved tool endpoints may receive a workspace's key. */
export function acceptsWorkspaceToolBaseUrl(
  capability: SlotCapability,
  registryId: string,
  baseUrl?: string,
): boolean {
  if (!baseUrl) return false;
  if (capability === 'webFetch') {
    return !!getWebFetchProvider(registryId)?.acceptsWorkspaceBaseUrl?.(baseUrl);
  }
  return (
    capability === 'webSearch' &&
    !!WEB_SEARCH_PROVIDERS[registryId as WebSearchProviderId]?.officialBaseUrls?.length &&
    isOfficialWebSearchBaseUrl(registryId, baseUrl)
  );
}

/** Whether a workspace provider may supply a custom public endpoint for this capability/preset. */
export function isWorkspaceCustomImagePreset(
  capability: SlotCapability,
  presetId: string,
): boolean {
  return capability === 'image' && presetId === OPENAI_COMPATIBLE_IMAGE_PRESET_ID;
}

async function fromTarget(
  slot: MediaSlot,
  target: ResolvedModelTarget,
  origin: MediaConnection['origin'],
): Promise<MediaConnection> {
  // A provider the operator switched off with <CAP>_<VENDOR>_ENABLED=false
  // stays off whoever assigns it.
  if (isForceDisabled(slot, target.registryId)) {
    throw new SlotDisabledError(slot);
  }
  const managed = target.providerSource !== 'workspace';
  const capability = getSlot(slot).capability;
  const customImageEndpoint = isWorkspaceCustomImagePreset(capability, target.presetId);
  if (!managed) {
    // Media, search and document adapters each connect their own way; a
    // workspace provider reaches them only at the preset's own endpoints
    // (or, for custom OpenAI-compatible image providers, a public-only user
    // endpoint validated against SSRF and pinned without redirects). A proxy
    // is always the deployment's to configure.
    if (target.proxy) {
      throw new WorkspaceEndpointError(
        'A proxy can only be configured by the deployment (openmaic.yml)',
      );
    }
    if (
      target.customBaseUrl &&
      !customImageEndpoint &&
      !acceptsWorkspaceToolBaseUrl(capability, target.registryId, target.baseUrl)
    ) {
      throw new WorkspaceEndpointError(
        `A custom endpoint for ${slot} can only be configured by the deployment (openmaic.yml)`,
      );
    }
    // A self-hosted preset's default endpoint or a local custom endpoint is on
    // the server's own network: only the deployment (openmaic.yml) may configure it.
    const endpoint = target.baseUrl ?? registryDefaultBaseUrl(capability, target.registryId);
    if (endpoint && isLocalEndpoint(endpoint)) {
      throw new WorkspaceEndpointError(
        `The ${target.presetId} preset runs on the server's own network; only the deployment (openmaic.yml) can configure it`,
      );
    }
  }
  const preset = getProviderPreset(target.presetId);
  const userEndpoint = !managed && Boolean(target.customBaseUrl) && customImageEndpoint;
  return {
    providerId: target.registryId,
    serviceId: target.providerId,
    ...(managed ? { deploymentProviderId: target.providerId } : {}),
    ...(target.modelId !== undefined ? { modelId: target.modelId } : {}),
    ...(target.apiKey !== undefined ? { apiKey: target.apiKey } : {}),
    ...(target.baseUrl !== undefined ? { baseUrl: target.baseUrl } : {}),
    ...(target.credentials !== undefined ? { credentials: target.credentials } : {}),
    ...(target.proxy !== undefined ? { proxy: target.proxy } : {}),
    ...(target.voices !== undefined ? { voices: target.voices } : {}),
    ...(target.options !== undefined ? { options: target.options } : {}),
    ...(preset?.apiKeyOptional ? { apiKeyOptional: true } : {}),
    ...(preset?.trustsModelCatalogue === false ? { trustsModelCatalogue: false as const } : {}),
    managed,
    userEndpoint,
    origin,
  };
}

/**
 * The connection for a provider target outside slot resolution (a saved
 * provider the settings test), under the same rules as a slot's.
 */
export function mediaConnectionFor(
  slot: MediaSlot,
  target: ResolvedModelTarget,
): Promise<MediaConnection> {
  return fromTarget(slot, target, 'configuration');
}

export interface MediaSlotOptions {
  workspaceId: string | null;
  /** Fence account management operations to the workspace settings the caller saw. */
  expectedRevision?: number;
}

/** The connection for a media slot; throws when it is turned off or unassigned. */
export async function resolveMediaSlot(
  slot: MediaSlot,
  { workspaceId, expectedRevision }: MediaSlotOptions,
): Promise<MediaConnection> {
  const resolution = await lookupSlot(slot, workspaceId, expectedRevision);
  if (resolution.status === 'assigned') {
    const legacyDefault = resolution.source === 'default' && deploymentConfig().legacy;
    return fromTarget(slot, resolution, legacyDefault ? 'default' : 'configuration');
  }
  if (resolution.status === 'disabled') throw new SlotDisabledError(slot);
  throw new SlotUnassignedError(slot, resolution.status === 'unassigned' && !!resolution.locked);
}

/**
 * Whether a media slot resolves to a provider, for capability probes: false
 * when it is turned off or has nothing assigned (the request path aside).
 */
export async function mediaSlotAvailable(
  slot: MediaSlot,
  workspaceId: string | null,
): Promise<boolean> {
  return (await lookupSlot(slot, workspaceId)).status === 'assigned';
}

/**
 * The response for a resolution failure a route should answer as such (a
 * capability turned off, nothing configured, a refused credential), or
 * undefined for any other error.
 */
export function mediaResolutionResponse(error: unknown, what: string): Response | undefined {
  const authorization = modelAuthorizationResponse(error);
  if (authorization) return authorization;
  if (error instanceof StaleWorkspaceSettingsError)
    return apiError('INVALID_REQUEST', 409, error.message);
  if (error instanceof SlotDisabledError) {
    return apiError('PROVIDER_DISABLED', 403, `${what} is turned off on this server`);
  }
  if (error instanceof SlotUnassignedError) {
    return apiError('MISSING_PROVIDER', 400, `No ${what} provider is configured`);
  }
  if (error instanceof InvalidOwnerCredentialError) return invalidOwnerCredentialResponse();
  if (error instanceof WorkspaceEndpointError) return apiError('INVALID_URL', 403, error.message);
  return undefined;
}

/**
 * The workspace background work on behalf of `storedOwnerId` resolves for:
 * the owner it belongs to now when `forward` (see serverMediaConnection).
 */
export async function mediaWorkspaceId(
  storedOwnerId: string | undefined,
  { forward = true }: { forward?: boolean } = {},
): Promise<string | null> {
  if (!storedOwnerId) return null;
  return forward ? backgroundWorkspaceId(storedOwnerId) : storedOwnerId;
}

/**
 * The connection for background work on behalf of a stored owner (an agent
 * run, a generation job): 'off' when the slot is turned off, null when
 * nothing is assigned. Requests do not name providers here.
 */
export async function serverMediaConnection(
  slot: MediaSlot,
  storedOwnerId?: string,
  {
    forward = true,
  }: {
    /**
     * Follow a claim to the owner the work belongs to now: true for owners
     * taken from durable records; false for a request's own workspace id,
     * which must never become the account's (see requestWorkspaceId).
     */
    forward?: boolean;
  } = {},
): Promise<MediaConnection | 'off' | null> {
  try {
    return await resolveMediaSlot(slot, {
      workspaceId: await mediaWorkspaceId(storedOwnerId, { forward }),
    });
  } catch (error) {
    if (error instanceof SlotDisabledError) return 'off';
    if (error instanceof SlotUnassignedError) return null;
    throw error;
  }
}

/** Check the final wire model, including model changes made for a voice. */
export function authorizeMediaModel(
  connection: MediaConnection,
  slot: MediaSlot,
  modelId: string | undefined,
): void {
  if (
    !connection.managed ||
    (!connection.apiKey && !Object.keys(connection.credentials ?? {}).length) ||
    !modelId
  )
    return;
  const capability = getSlot(slot).capability;
  if (!selectsUpstreamModel(presetIdFor(capability, connection.providerId), capability)) return;
  assertDeploymentModelAuthorized(
    deploymentConfig().layer?.config,
    connection.deploymentProviderId ?? presetIdFor(capability, connection.providerId),
    modelId,
    capability,
  );
}
