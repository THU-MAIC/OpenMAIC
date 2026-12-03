/**
 * Language models from slot resolutions (RFC #1701, tracked in #1725).
 *
 * Builds the same `ResolvedModel` the request-header path builds, so call
 * sites keep one shape. A provider from the workspace layer was configured by
 * a user, so its endpoint is checked like a caller-supplied one and the
 * transport refuses redirects; deployment and default providers keep the
 * operator transport, which re-validates every redirect hop.
 */
import { attachModelFallback } from '@/lib/ai/model-fallbacks';
import { getProviderPreset } from '@/lib/config/provider-presets';
import { presetIdFor } from '@/lib/config/preset-ids';
import { getModel, getProvider, isProviderKeyRequired } from '@/lib/ai/providers';
import { fetchWithRedirectValidation } from '@/lib/server/fetch-with-redirect-validation';
import { clientBaseUrlLlmFetch } from '@/lib/server/llm-provider-fetch';
import type { LlmStage } from '@/lib/server/model-routes';
import type { ResolvedModel } from '@/lib/server/resolve-model';
import { validateClientBaseUrl } from '@/lib/server/ssrf-guard';
import type { ProviderId, ThinkingConfig } from '@/lib/types/provider';

import { isPiGeminiCompatibleRoute, PiGeminiNativeRequiredError } from './pi-gemini-route';
import { serverAdapterModel, serverLanguageModelAdapter } from './server-adapters';
import { checkRequirement, type ResolvedModelTarget, type SlotResolution } from './resolve-slot';
import { lookupStage, requestMayChoose, SlotDisabledError, SlotUnassignedError } from './runtime';

export type AssignedSlot = Extract<SlotResolution, { status: 'assigned' }>;

export interface SlotResolvedModel extends ResolvedModel {
  /** The resolution this model came from; its `fallback` is the retry model. */
  resolution: AssignedSlot;
}

/**
 * A slot's model the configuration cannot build (no key for a provider that
 * needs one, an endpoint or option the configuration may not set). The
 * message is caller-facing and `code` is the API error code it answers with.
 */
export class ModelConfigurationError extends Error {
  constructor(
    readonly code: 'MISSING_API_KEY' | 'INVALID_URL' | 'MODEL_CONFIG_INVALID',
    message: string,
  ) {
    super(message);
    this.name = 'ModelConfigurationError';
  }
}

/** A language model for one target (a slot's model or its fallback). */
export async function languageModelFor(
  target: ResolvedModelTarget,
  thinkingConfig?: ThinkingConfig,
): Promise<ResolvedModel> {
  const registryId = target.registryId as ProviderId;
  const modelId = target.modelId;
  // resolveSlot refuses a chat reference without one; this is the type's guard.
  if (!modelId) {
    throw new ModelConfigurationError(
      'MODEL_CONFIG_INVALID',
      `A chat model needs "providerId:modelId"`,
    );
  }
  const registered = getProvider(registryId);
  if (!registered) {
    throw new ModelConfigurationError(
      'MODEL_CONFIG_INVALID',
      `The ${target.presetId} preset has no chat adapter`,
    );
  }
  const adapter = serverLanguageModelAdapter(registryId);
  if (adapter) {
    return serverAdapterModel(adapter, {
      registryId,
      modelId,
      thinkingConfig,
      contextWindow: target.declaredContextWindow,
    });
  }
  const userEndpoint = target.providerSource === 'workspace';
  if (userEndpoint) {
    // Bedrock signs with the server's AWS credential chain when it has no key
    // of its own, and a proxy would route around the transport below: neither
    // is something a workspace may set.
    if (registered.type === 'bedrock') {
      throw new ModelConfigurationError(
        'MODEL_CONFIG_INVALID',
        'Amazon Bedrock can only be configured by the deployment (openmaic.yml)',
      );
    }
    if (target.proxy) {
      throw new ModelConfigurationError(
        'MODEL_CONFIG_INVALID',
        'A proxy can only be configured by the deployment (openmaic.yml)',
      );
    }
  }
  const endpoint = target.baseUrl ?? registered.defaultBaseUrl;
  if (userEndpoint && endpoint) {
    const problem = await validateClientBaseUrl(endpoint);
    if (problem) throw new ModelConfigurationError('INVALID_URL', problem);
  }
  const apiKey = target.apiKey ?? '';
  // A self-hosted OpenAI-compatible server usually takes no key: its preset
  // says so, while the registry entry it rides on (OpenAI's) asks for one.
  // Every other preset keeps the registry's rule, so OpenAI itself still
  // needs a key.
  const keyOptional = getProviderPreset(target.presetId)?.apiKeyOptional === true;
  // Checked here rather than left to the adapter, so the refusal is typed.
  if (!keyOptional && isProviderKeyRequired(registryId) && !apiKey) {
    throw new ModelConfigurationError(
      'MISSING_API_KEY',
      `API key required for provider: ${registryId} (the configured provider "${target.providerId}" has no key)`,
    );
  }
  const { model, modelInfo } = getModel({
    providerId: registryId,
    modelId,
    apiKey,
    ...(keyOptional ? { requiresApiKey: false } : {}),
    baseUrl: target.baseUrl,
    proxy: target.proxy,
    fetchImpl: userEndpoint ? clientBaseUrlLlmFetch : fetchWithRedirectValidation,
  });
  // Per-model overrides declared for models the catalogue may not describe.
  // The catalogue still wins where it has a value; declarations fill gaps when
  // the row exists without the field, and win outright on a preset that
  // distrusts the catalogue.
  const declaredWindow = target.declaredContextWindow;
  const declaredVision = target.declaredVision;
  let resolvedInfo = modelInfo;
  if (declaredWindow !== undefined) {
    if (resolvedInfo === null) {
      resolvedInfo = { id: modelId, name: modelId, contextWindow: declaredWindow };
    } else if (target.catalogue === false || resolvedInfo.contextWindow === undefined) {
      resolvedInfo = { ...resolvedInfo, contextWindow: declaredWindow };
    }
  }
  if (declaredVision !== undefined) {
    if (resolvedInfo === null) {
      resolvedInfo = { id: modelId, name: modelId, capabilities: { vision: declaredVision } };
    } else if (target.catalogue === false || resolvedInfo.capabilities?.vision === undefined) {
      resolvedInfo = {
        ...resolvedInfo,
        capabilities: { ...resolvedInfo.capabilities, vision: declaredVision },
      };
    }
  }
  return {
    model,
    modelInfo: resolvedInfo,
    modelString: `${registryId}:${modelId}`,
    providerId: registryId,
    modelId,
    apiKey,
    baseUrl: target.baseUrl,
    thinkingConfig,
    // The configuration is the server's, whoever edited it: the slot's own
    // fallback may be tried.
    serverManaged: true,
  };
}

export class SlotRequirementError extends Error {
  constructor(
    readonly slot: string,
    readonly requirement: string,
  ) {
    super(
      `The model assigned to ${slot} does not meet its requirement (${requirement}); choose another model for it.`,
    );
    this.name = 'SlotRequirementError';
  }
}

export async function slotLanguageModel(
  resolution: AssignedSlot,
  requireToolCalling = false,
): Promise<SlotResolvedModel> {
  // Only a requirement the catalogue says is unmet refuses; unknown models pass.
  const requirements = requireToolCalling
    ? [
        ...resolution.requirements,
        checkRequirement('toolCalling', resolution.capability, resolution),
      ]
    : resolution.requirements;
  const unmet = requirements.find((check) => check.status === 'unmet');
  if (unmet) throw new SlotRequirementError(resolution.slot, unmet.requirement);
  // Pi also excludes this known incompatible transport route; unknown capabilities still pass.
  const incompatibleRoute = (target: ResolvedModelTarget) => {
    const registry = getProvider(target.registryId as ProviderId);
    return isPiGeminiCompatibleRoute(
      registry?.type,
      target.baseUrl || registry?.defaultBaseUrl || undefined,
    );
  };
  if (requireToolCalling && incompatibleRoute(resolution)) {
    throw new PiGeminiNativeRequiredError();
  }
  const resolved = await languageModelFor(resolution, resolution.thinking);
  // A subscription authorizes calls on the connected account. Automatically
  // switching to another provider would change who pays for the request.
  if (serverLanguageModelAdapter(resolution.registryId)) return { ...resolved, resolution };
  // Retries go to the slot's fallback and nowhere else: none attached means none.
  const { fallback } = resolution;
  const fallbackUnmet =
    resolution.fallbackRequirements?.some((check) => check.status === 'unmet') ||
    (requireToolCalling &&
      fallback &&
      checkRequirement('toolCalling', resolution.capability, fallback).status === 'unmet');
  attachModelFallback(resolved.model, async () => {
    // A retry on a model that cannot do what the slot needs would only fail again.
    if (!fallback || fallbackUnmet || (requireToolCalling && incompatibleRoute(fallback)))
      return null;
    const built = await languageModelFor(fallback, resolution.thinking);
    return {
      model: built.model,
      modelString: built.modelString,
      outputWindow: fallback.catalogue === false ? undefined : built.modelInfo?.outputWindow,
    };
  });
  return { ...resolved, resolution };
}

export interface StageModelOptions {
  stage: LlmStage;
  workspaceId: string | null;
  /** Pi's tool requirement does not apply to other consumers of the classroom slot. */
  requireToolCalling?: boolean;
  /**
   * What the request still names the old way (x-model and friends), or
   * undefined when it names nothing. Consulted only where requestMayChoose
   * says so.
   */
  legacyRequest?: () => Promise<ResolvedModel | undefined>;
}

/**
 * The model for a stage: the configured slot, except where the model the
 * request names (deprecated) may answer instead (see requestMayChoose).
 * Fails loudly when the slot is turned off or nothing resolves.
 */
export async function resolveStageModel({
  stage,
  workspaceId,
  legacyRequest,
  requireToolCalling = false,
}: StageModelOptions): Promise<ResolvedModel> {
  const resolution = await lookupStage(stage, workspaceId);
  if (requestMayChoose(resolution)) {
    const requested = await legacyRequest?.();
    if (requested) {
      if (
        requireToolCalling &&
        checkRequirement('toolCalling', 'chat', {
          registryId: requested.providerId,
          modelId: requested.modelId,
          catalogue: getProviderPreset(presetIdFor('chat', requested.providerId))
            ?.trustsModelCatalogue,
        }).status === 'unmet'
      ) {
        throw new SlotRequirementError(resolution.slot, 'toolCalling');
      }
      return requested;
    }
  }
  if (resolution.status === 'assigned') return slotLanguageModel(resolution, requireToolCalling);
  if (resolution.status === 'disabled') throw new SlotDisabledError(resolution.slot);
  throw new SlotUnassignedError(resolution.slot);
}
