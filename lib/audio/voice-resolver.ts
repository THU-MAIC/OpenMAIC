import uniqBy from 'lodash/uniqBy';
import type { AccountVoice, TTSProviderId, ConfiguredTTSVoice } from '@/lib/audio/types';
import { isCustomTTSProvider } from '@/lib/audio/types';
import { getRoleVoicePolicy, type RoleVoicePolicy } from '@/lib/audio/role-voice';
import type { VoiceDesign } from '@/lib/audio/voice-design';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
import {
  QWEN_VOICE_CLONE_GROUP_ID,
  isProviderCloneVoice,
  isQwenCatalogVoice,
  isQwenCloneVoice,
  isQwenVoiceCloneModel,
  resolveTTSModelForVoice,
  TTS_PROVIDERS,
  voiceServesModel,
} from '@/lib/audio/constants';
import {
  BROWSER_NATIVE_TTS_PROVIDER_ID,
  isTTSProviderEnabled,
  type TTSEnablementConfig,
} from '@/lib/audio/provider-enablement';
import {
  VOXCPM_TTS_PROVIDER_ID,
  getVoxCPMProfileVoiceId,
  normalizeVoxCPMBackend,
  voxCPMBackendSupportsReferenceAudio,
} from '@/lib/audio/voxcpm';

export interface ResolvedVoice {
  providerId: TTSProviderId;
  modelId?: string;
  voiceId: string;
}

/** A user-picked voice for one agent (same shape as AgentConfig.voiceConfig). */
export interface AgentVoiceOverride {
  providerId: TTSProviderId;
  modelId?: string;
  voiceId: string;
}

/** Persisted per-agent voice picks, keyed by agent id (settings store). */
export type AgentVoiceOverrides = Record<string, AgentVoiceOverride>;

type ProviderConfigMap = Record<
  string,
  | (TTSEnablementConfig & {
      modelId?: string;
      voices?: ConfiguredTTSVoice[];
      providerOptions?: Record<string, unknown>;
    })
  | undefined
>;

/** Prefer a persisted narrator binding, retaining the global fallback when it is unusable. */
export function resolveNarratorVoiceBinding(
  bound: AgentConfig['voiceConfig'] | undefined,
  globalVoice: ResolvedVoice & { explicit?: boolean },
  providerConfigs: ProviderConfigMap,
  design?: AgentConfig['voiceDesign'],
): ResolvedVoice {
  const { explicit, ...cleanGlobal } = globalVoice;
  const config = providerConfigs[cleanGlobal.providerId];
  const rolePolicy = getRoleVoicePolicy({
    providerId: cleanGlobal.providerId,
    managed: config?.isServerConfigured,
    options: config?.providerOptions,
    voices: config?.voices,
  });
  const crossProviderBound =
    bound &&
    bound.providerId !== cleanGlobal.providerId &&
    bound.voiceId.trim() &&
    isTTSProviderEnabled(bound.providerId, providerConfigs[bound.providerId]) &&
    voiceServesModel(
      bound.providerId,
      bound.voiceId,
      providerConfigs[bound.providerId]?.modelId || bound.modelId,
      providerConfigs[bound.providerId]?.voices,
    );
  if (rolePolicy && (explicit === true || !crossProviderBound)) {
    return {
      ...cleanGlobal,
      voiceId: rolePolicy.resolveNarratorVoice({
        boundVoiceId: bound?.providerId === cleanGlobal.providerId ? bound.voiceId : undefined,
        globalVoiceId: cleanGlobal.voiceId,
        explicitGlobal: explicit === true,
        design,
      }),
    };
  }
  if (
    bound &&
    bound.voiceId.trim() &&
    isTTSProviderEnabled(bound.providerId, providerConfigs[bound.providerId]) &&
    // A voice the provider's model in use cannot speak is not usable.
    voiceServesModel(
      bound.providerId,
      bound.voiceId,
      providerConfigs[bound.providerId]?.modelId || bound.modelId,
      providerConfigs[bound.providerId]?.voices,
    )
  ) {
    // Qwen clone IDs are account-scoped but self-contained: local IndexedDB is
    // not an authority. Catalog voices remain validated against the catalog.
    return {
      providerId: bound.providerId,
      modelId: resolveTTSModelForVoice(
        bound.providerId,
        bound.voiceId,
        bound.providerId === 'qwen-tts' &&
          providerConfigs[bound.providerId]?.voices?.some((voice) => voice.id === bound.voiceId)
          ? (providerConfigs[bound.providerId]?.modelId ?? bound.modelId)
          : bound.modelId,
        providerConfigs[bound.providerId]?.voices,
      ),
      voiceId: bound.voiceId,
    };
  }
  return {
    ...cleanGlobal,
    modelId: resolveTTSModelForVoice(
      cleanGlobal.providerId,
      cleanGlobal.voiceId,
      cleanGlobal.modelId,
      providerConfigs[cleanGlobal.providerId]?.voices,
    ),
  };
}

/**
 * Resolve the TTS provider + voice for an agent, choosing only among ENABLED
 * providers (`enabledProviders` is the output of getEnabledProvidersWithVoices,
 * which already excludes disabled/unconfigured providers and browser-native).
 *
 * 1. If the user picked a voice for this agent (persisted `overrides`, keyed by
 *    agent id) whose provider is in `enabledProviders` (and the voiceId is
 *    known), use it. Next try the saved roster voice, including a registered
 *    clone or a custom voice whose personal catalogue is temporarily unavailable.
 * 2. Otherwise, deterministically pick the first provider in the given list.
 *    When the agent's gender is male or female and the catalogue lists that
 *    gender, the index is taken inside that subset. A catalogue with no
 *    male/female data, or an agent whose gender is unknown, keeps the index
 *    on the full list. Whether browser-native can be picked depends on the
 *    caller's list:
 *    getEnabledProvidersWithVoices excludes it, getSelectableProvidersWithVoices
 *    appends it LAST, so it is only the index target when it is the sole enabled
 *    provider (i.e. the user opted into browser-native only).
 * 3. If the list is empty, return null — the caller must skip TTS rather than
 *    silently falling back to browser-native (#665 symptom 4).
 */
export function resolveAgentVoice(
  agent: AgentConfig,
  agentIndex: number,
  enabledProviders: ProviderWithVoices[],
  overrides?: AgentVoiceOverrides,
  unverifiedProviderId?: string,
): ResolvedVoice | null {
  // Candidates in priority order: the user's persisted per-agent override
  // (settings store — survives reloads; registry records for default/generated
  // agents do not), then the agent's own voiceConfig.
  const candidates = [overrides?.[agent.id], agent.voiceConfig];
  for (const choice of candidates) {
    if (!choice) continue;
    // Browser-native voices are dynamic (not in static registry); it is a
    // first-class provider only when present in the enabled list.
    if (choice.providerId === 'browser-native-tts') {
      if (enabledProviders.some((p) => p.providerId === 'browser-native-tts')) {
        return { providerId: choice.providerId, modelId: choice.modelId, voiceId: choice.voiceId };
      }
      continue;
    }
    const fromEnabled = enabledProviders.find((p) => p.providerId === choice.providerId);
    if (!fromEnabled) continue;
    if (
      fromEnabled.roleVoicePolicy &&
      !fromEnabled.voices.some((voice) => voice.id === choice.voiceId)
    ) {
      continue;
    }
    if (choice.providerId === 'qwen-tts') {
      const catalogVoice = isQwenCatalogVoice(choice.voiceId, fromEnabled.configuredVoices);
      if (catalogVoice || choice.voiceId.trim()) {
        return {
          providerId: choice.providerId,
          modelId: resolveTTSModelForVoice(
            choice.providerId,
            choice.voiceId,
            (fromEnabled.configuredVoiceList
              ? fromEnabled.modelGroups.find((group) =>
                  group.voices.some((voice) => voice.id === choice.voiceId),
                )?.modelId
              : undefined) ?? choice.modelId,
            fromEnabled.configuredVoices,
          ),
          voiceId: choice.voiceId,
        };
      }
      continue;
    }
    const list = getServerVoiceList(choice.providerId);
    const allVoiceIds = new Set([...list, ...fromEnabled.voices.map((v) => v.id)]);
    const matchingModelGroup = choice.modelId
      ? fromEnabled.modelGroups.find((group) => group.modelId === choice.modelId)
      : undefined;
    const provider = TTS_PROVIDERS[choice.providerId as keyof typeof TTS_PROVIDERS];
    const declaredVoice = provider?.voices.find((voice) => voice.id === choice.voiceId);
    const defaultModelGroup = provider
      ? fromEnabled.modelGroups.find((group) => group.modelId === provider.defaultModelId)
      : undefined;
    const staleModelCanUseDefault = declaredVoice?.compatibleModels
      ? defaultModelGroup?.voices.some((voice) => voice.id === choice.voiceId) === true
      : true;
    // Without compatibility metadata, legacy providers are assumed to accept
    // their known voices on the configured default model, preserving prior behavior.
    const configuredLegacyVoice =
      fromEnabled.configuredVoiceList &&
      !!declaredVoice &&
      voiceServesModel(choice.providerId, choice.voiceId, fromEnabled.modelGroups[0]?.modelId);
    // Explicit provider-local membership is authoritative even when its id
    // collides with a built-in voice restricted to a different vendor model.
    const configuredCatalogueVoice =
      fromEnabled.configuredVoiceList &&
      fromEnabled.modelGroups.some((group) =>
        group.voices.some((voice) => voice.id === choice.voiceId),
      );
    const modelCompatible =
      configuredCatalogueVoice ||
      configuredLegacyVoice ||
      (matchingModelGroup?.voices.some((voice) => voice.id === choice.voiceId) ??
        staleModelCanUseDefault);
    // The provider's list holds only the voices its model in use can speak.
    const offered =
      configuredLegacyVoice ||
      !declaredVoice ||
      fromEnabled.voices.some((voice) => voice.id === choice.voiceId);
    // The server validated the roster when it was saved. A personal catalogue
    // can be offline while synthesis still accepts that voice.
    const rosterBinding =
      choice === agent.voiceConfig &&
      (isProviderCloneVoice(choice.providerId, choice.voiceId) ||
        (!declaredVoice && choice.providerId === unverifiedProviderId && !!choice.voiceId.trim()));
    if (rosterBinding || (allVoiceIds.has(choice.voiceId) && modelCompatible && offered)) {
      return {
        providerId: choice.providerId,
        ...(matchingModelGroup ? { modelId: choice.modelId } : {}),
        voiceId: choice.voiceId,
      };
    }
  }

  // Fallback: index inside the agent's gender when the catalogue lists it.
  // No male/female data, or an unknown agent gender, keeps the full-list index.
  return resolveDeterministicFallbackVoice(
    enabledProviders,
    agentIndex,
    agentBinaryGender(agent),
    agent.voiceDesign,
  );
}

/** Explicit voiceDesign.gender wins. A missing field keeps the English identity words. */
function agentBinaryGender(agent: AgentConfig): 'male' | 'female' | undefined {
  const explicit = agent.voiceDesign?.gender;
  if (explicit === 'male' || explicit === 'female') return explicit;
  const identity = agent.voiceDesign?.identity;
  if (!identity) return undefined;
  const female = /\bfemale\b/i.test(identity);
  const male = /\bmale\b/i.test(identity);
  if (female === male) return undefined;
  return female ? 'female' : 'male';
}

/**
 * The deterministic last-resort voice pick shared by `resolveAgentVoice` and
 * the narrator fallback: the first ENABLED provider in canonical order and one
 * of its catalog voices (Qwen clones are excluded — only catalog voices are
 * guaranteed usable without account state). When `agentGender` is male or
 * female and this provider lists voices of that gender, the index is taken
 * inside that subset. Otherwise the index is taken on the full fallback list:
 * a catalogue with no male/female data, an unknown agent gender, or a gender
 * the catalogue does not list. Returns null when no enabled provider can serve
 * a voice.
 */
export function resolveDeterministicFallbackVoice(
  enabledProviders: ProviderWithVoices[],
  index: number,
  agentGender?: 'male' | 'female',
  voiceDesign?: VoiceDesign,
): ResolvedVoice | null {
  if (enabledProviders.length === 0) return null;
  const first = enabledProviders[0];
  if (first.roleVoicePolicy) {
    const voiceId = first.roleVoicePolicy.resolveAgentFallbackVoice(
      voiceDesign ??
        (agentGender
          ? { gender: agentGender, identity: '', texture: '', delivery: '' }
          : undefined),
    );
    if (!voiceId) return null;
    return {
      providerId: first.providerId,
      ...(first.modelGroups[0]?.modelId ? { modelId: first.modelGroups[0].modelId } : {}),
      voiceId,
    };
  }
  const fallbackVoices =
    first.providerId === 'qwen-tts'
      ? first.voices.filter((voice) => isQwenCatalogVoice(voice.id, first.configuredVoices))
      : first.voices;
  if (fallbackVoices.length === 0) return null;
  const sameGender = agentGender
    ? fallbackVoices.filter((voice) => voice.gender === agentGender)
    : [];
  const pool = sameGender.length > 0 ? sameGender : fallbackVoices;
  return {
    providerId: first.providerId,
    voiceId: pool[index % pool.length].id,
  };
}

/** Whether a narrator binding names a voice other than the global one. */
export function narratorBindingDiffers(
  bound: { providerId: string; voiceId: string } | undefined,
  globalVoice: { providerId: string; voiceId: string },
): boolean {
  return (
    !!bound &&
    (bound.providerId !== globalVoice.providerId || bound.voiceId !== globalVoice.voiceId)
  );
}

/** The deterministic last-resort narrator voice among the enabled providers, or null. */
export function deterministicNarratorVoice(
  providerConfigs: ProviderConfigMap,
  isUnavailable: (voice: ResolvedVoice) => boolean,
): ResolvedVoice | null {
  const providers = getEnabledProvidersWithVoices(
    providerConfigs as Parameters<typeof getEnabledProvidersWithVoices>[0],
  );
  for (const provider of providers) {
    provider.voices = provider.voices.filter(
      (voice) => !isUnavailable({ providerId: provider.providerId, voiceId: voice.id }),
    );
  }
  return resolveDeterministicFallbackVoice(
    providers.filter((provider) => provider.voices.length),
    0,
  );
}

/**
 * The one voice a narration clip is retried with after the provider said the
 * voice it used is unavailable for the account, or null when
 * no retry applies. Only a clip that used the bound narrator voice is
 * retried. Prefer the global voice, then a voice from the enabled catalogue,
 * skipping any voice the account already rejected.
 */
export function narratorVoiceAfterMissingClone(input: {
  bound: AgentConfig['voiceConfig'] | undefined;
  globalVoice: ResolvedVoice;
  failed: ResolvedVoice;
  providerConfigs: ProviderConfigMap;
  usedFallbackVoice: boolean;
  isUnavailable?: (voice: ResolvedVoice) => boolean;
}): ResolvedVoice | null {
  const { bound, globalVoice, failed } = input;
  if (input.usedFallbackVoice || !bound || narratorBindingDiffers(bound, failed)) {
    return null;
  }
  const isUnavailable = (voice: ResolvedVoice) =>
    !narratorBindingDiffers(failed, voice) || !!input.isUnavailable?.(voice);
  if (
    !isUnavailable(globalVoice) &&
    isTTSProviderEnabled(globalVoice.providerId, input.providerConfigs[globalVoice.providerId])
  ) {
    return resolveNarratorVoiceBinding(undefined, globalVoice, input.providerConfigs);
  }
  return deterministicNarratorVoice(input.providerConfigs, isUnavailable);
}

/**
 * The narrator (teacher) voice to pin at agent-profile generation time.
 *
 * Returns undefined when the global voice is unusable — no voice selected, or
 * its provider disabled/unconfigured — so the teacher is never pinned to a
 * voice the fallback machinery cannot serve. The advertised list contains only
 * enabled providers, so an unpinned narrator lets the LLM pick a working voice;
 * and because the pin makes bound == global, pinning an unusable voice would
 * defeat `resolveNarratorVoiceBinding`'s enabled-provider fallback at narration.
 */
export function resolveNarratorVoiceForGeneration(
  providerId: TTSProviderId,
  voiceId: string | undefined,
  providerConfig:
    | (TTSEnablementConfig & { modelId?: string; voices?: ConfiguredTTSVoice[] })
    | undefined,
): ResolvedVoice | undefined {
  const trimmed = voiceId?.trim();
  if (!providerId || !trimmed) return undefined;
  if (!isTTSProviderEnabled(providerId, providerConfig)) return undefined;
  if (!voiceServesModel(providerId, trimmed, providerConfig?.modelId, providerConfig?.voices))
    return undefined;
  const modelId =
    providerId === 'qwen-tts' && isQwenCloneVoice(trimmed, providerConfig?.voices)
      ? resolveTTSModelForVoice(
          providerId,
          trimmed,
          providerConfig?.modelId,
          providerConfig?.voices,
        )
      : undefined;
  return { providerId, voiceId: trimmed, ...(modelId ? { modelId } : {}) };
}

/**
 * Get the list of voice IDs for a TTS provider.
 * For browser-native-tts, returns empty (browser voices are dynamic).
 * For custom providers, reads from ttsProvidersConfig.customVoices.
 */
export function getServerVoiceList(
  providerId: TTSProviderId,
  ttsProvidersConfig?: Record<string, Record<string, unknown>>,
): string[] {
  if (providerId === 'browser-native-tts') return [];
  if (isCustomTTSProvider(providerId) && ttsProvidersConfig) {
    const customVoices = ttsProvidersConfig[providerId]?.customVoices as
      | Array<{ id: string }>
      | undefined;
    return customVoices?.map((v) => v.id) || [];
  }
  const provider = TTS_PROVIDERS[providerId as keyof typeof TTS_PROVIDERS];
  if (!provider) return [];
  return provider.voices.map((v) => v.id);
}

export interface ModelVoiceGroup {
  modelId: string;
  modelName: string;
  voices: Array<{ id: string; name: string; language?: string }>;
}

export interface ProviderWithVoices {
  /** Optional provider-local policy for automatic role-voice fallback. */
  roleVoicePolicy?: RoleVoicePolicy;
  providerId: TTSProviderId;
  providerName: string;
  voices: Array<{
    id: string;
    name: string;
    language?: string;
    /** Catalogue gender, when the provider lists one. `neutral` is explicit. */
    gender?: 'male' | 'female' | 'neutral';
  }>;
  /** A display-only replacement; existing compatible built-in bindings remain valid. */
  configuredVoiceList?: true;
  /** Ordinary catalogue entries, excluding merged user clones. */
  configuredVoices?: ConfiguredTTSVoice[];
  modelGroups: ModelVoiceGroup[]; // voices grouped by model
}

export interface UserVoiceProfile {
  id: string;
  providerId?: string;
  name: string;
  kind?: string;
}

/**
 * Get all ENABLED providers and their voices for the voice picker UI and for
 * deterministic auto-assignment.
 *
 * A provider is included only when {@link isTTSProviderEnabled} holds:
 * configured (server-managed, client API key, or explicit base URL — the
 * registry `defaultBaseUrl` no longer counts), not server-disabled, and the
 * user's per-provider `enabled` flag is not false (#665). Browser-native is
 * excluded here (no static voice list); the agent UI injects its dynamic voices
 * separately, gated on the same predicate.
 */
export function getEnabledProvidersWithVoices(
  ttsProvidersConfig: Record<
    string,
    TTSEnablementConfig & {
      modelId?: string;
      providerOptions?: Record<string, unknown>;
      customName?: string;
      voices?: ConfiguredTTSVoice[];
      accountVoices?: AccountVoice[];
    }
  >,
  voiceProfiles: UserVoiceProfile[] = [],
): ProviderWithVoices[] {
  const result: ProviderWithVoices[] = [];

  // Built-in providers
  for (const [id, config] of Object.entries(TTS_PROVIDERS)) {
    const providerId = id as TTSProviderId;
    if (providerId === 'browser-native-tts') continue;
    if (config.voices.length === 0) continue;

    const providerConfig = ttsProvidersConfig[providerId];
    if (!isTTSProviderEnabled(providerId, providerConfig)) continue;
    const providerProfiles = voiceProfiles.filter(
      (profile) =>
        (profile.providerId || VOXCPM_TTS_PROVIDER_ID) === providerId && profile.kind === 'clone',
    );
    const visibleVoxCPMProfiles =
      providerId === VOXCPM_TTS_PROVIDER_ID
        ? voiceProfiles.filter((profile) => {
            if ((profile.providerId || VOXCPM_TTS_PROVIDER_ID) !== providerId) return false;
            const backend = normalizeVoxCPMBackend(providerConfig?.providerOptions?.backend);
            return profile.kind !== 'clone' || voxCPMBackendSupportsReferenceAudio(backend);
          })
        : [];
    const userVoices =
      providerId === VOXCPM_TTS_PROVIDER_ID
        ? visibleVoxCPMProfiles.map((profile) => ({
            id: getVoxCPMProfileVoiceId(profile.id),
            name: profile.name,
            language: 'auto',
          }))
        : providerProfiles.map((profile) => ({
            id: profile.id,
            name: profile.name,
            language: 'auto',
          }));

    // Only an explicit provider-local list replaces the built-in catalogue.
    if (providerConfig?.voices?.length) {
      const voices = providerConfig.voices.map((voice) => ({
        ...voice,
        language: voice.language ?? 'auto',
      }));
      const modelId = providerConfig.modelId ?? config.defaultModelId ?? '';
      const extraVoices = userVoices.filter(
        (voice) => !voices.some((entry) => entry.id === voice.id),
      );
      const allVoices = [...voices, ...extraVoices];
      const roleVoicePolicy = getRoleVoicePolicy({
        providerId,
        managed: providerConfig.isServerConfigured,
        options: providerConfig.providerOptions,
        voices: providerConfig.voices,
      });
      result.push({
        providerId,
        providerName: config.name,
        configuredVoiceList: true,
        ...(roleVoicePolicy ? { roleVoicePolicy } : {}),
        configuredVoices: providerConfig.voices,
        voices: allVoices,
        modelGroups: [
          {
            modelId,
            modelName: modelId || config.name,
            voices:
              providerId === VOXCPM_TTS_PROVIDER_ID || config.supportsAccountVoices
                ? allVoices
                : voices,
          },
          ...(providerId === 'qwen-tts' && extraVoices.length
            ? [
                {
                  modelId: QWEN_VOICE_CLONE_GROUP_ID,
                  modelName: 'CosyVoice Voice Clone',
                  voices: extraVoices,
                },
              ]
            : []),
        ],
      });
      continue;
    }

    {
      // A browser-saved clone keeps its friendly name when the account lists
      // the same ID. Registry voices retain their model compatibility metadata.
      const additionalVoices = uniqBy(
        [
          ...userVoices,
          ...(providerConfig?.accountVoices ?? []).map((voice) => ({
            ...voice,
            language: voice.language ?? 'auto',
          })),
        ],
        'id',
      ).filter((voice) => !config.voices.some((preset) => preset.id === voice.id));
      const allVoices = [
        ...config.voices.map((v) => ({
          id: v.id,
          name: v.name,
          language: v.language,
          ...(v.gender ? { gender: v.gender } : {}),
        })),
        ...additionalVoices,
      ];

      // Build model groups
      const modelGroups: ModelVoiceGroup[] = [];
      if (config.models.length > 0) {
        for (const model of config.models) {
          const compatibleVoices =
            providerId === 'qwen-tts' && isQwenVoiceCloneModel(model.id)
              ? []
              : config.voices
                  .filter((v) => !v.compatibleModels || v.compatibleModels.includes(model.id))
                  .map((v) => ({ id: v.id, name: v.name, language: v.language }));
          if (providerId !== 'qwen-tts' || isQwenVoiceCloneModel(model.id)) {
            compatibleVoices.push(...additionalVoices);
          }
          modelGroups.push({
            modelId: model.id,
            modelName: model.name,
            voices: compatibleVoices,
          });
        }
      } else {
        modelGroups.push({
          modelId: '',
          modelName: config.name,
          voices: allVoices,
        });
      }

      // A provider used with one model (the tts slot's) offers only the
      // voices that model can speak, under that model.
      const inUse = providerConfig?.modelId;
      if (inUse) {
        const speaks = (voice: { id: string }) => voiceServesModel(providerId, voice.id, inUse);
        const voices = allVoices.filter(speaks);
        const own = modelGroups.filter(
          (group) =>
            group.modelId === inUse ||
            // Qwen clones switch to the clone model whatever the slot's model.
            (providerId === 'qwen-tts' && isQwenVoiceCloneModel(group.modelId)),
        );
        result.push({
          providerId,
          providerName: config.name,
          voices,
          modelGroups: own.length
            ? own.map((group) => ({ ...group, voices: group.voices.filter(speaks) }))
            : [{ modelId: inUse, modelName: inUse, voices }],
        });
        continue;
      }

      result.push({
        providerId,
        providerName: config.name,
        voices: allVoices,
        modelGroups,
      });
    }
  }

  // Custom providers
  for (const [id, providerConfig] of Object.entries(ttsProvidersConfig)) {
    if (!isCustomTTSProvider(id)) continue;
    const customVoices = providerConfig.customVoices || [];
    if (customVoices.length === 0) continue;
    if (!isTTSProviderEnabled(id as TTSProviderId, providerConfig)) continue;

    const providerId = id as TTSProviderId;
    const providerName = providerConfig.customName || id;
    const voices = customVoices.map((v) => ({ id: v.id, name: v.name }));

    result.push({
      providerId,
      providerName,
      voices,
      modelGroups: [{ modelId: '', modelName: providerName, voices }],
    });
  }

  return result;
}

/** A browser SpeechSynthesisVoice, narrowed to what the picker needs. */
export interface BrowserVoiceLike {
  voiceURI: string;
  name: string;
}

/**
 * The single source of truth for "which provider+voice options are selectable
 * on the client" — used by BOTH the voice picker (AgentBar) and discussion TTS
 * resolution, so the teacher and student agents never diverge (#665).
 *
 * = enabled server/custom providers (getEnabledProvidersWithVoices) PLUS
 * browser-native when the user has enabled it and the browser exposes voices
 * (browser-native voices are dynamic, so they can only be supplied at the
 * client layer; server-side generation uses getEnabledProvidersWithVoices).
 */
export function getSelectableProvidersWithVoices(
  ttsProvidersConfig: Parameters<typeof getEnabledProvidersWithVoices>[0],
  voiceProfiles: UserVoiceProfile[] = [],
  browserVoices: BrowserVoiceLike[] = [],
): ProviderWithVoices[] {
  const providers = getEnabledProvidersWithVoices(ttsProvidersConfig, voiceProfiles);
  if (
    isTTSProviderEnabled(
      BROWSER_NATIVE_TTS_PROVIDER_ID,
      ttsProvidersConfig[BROWSER_NATIVE_TTS_PROVIDER_ID],
    ) &&
    browserVoices.length > 0
  ) {
    const voices = browserVoices.map((v) => ({ id: v.voiceURI, name: v.name }));
    providers.push({
      providerId: BROWSER_NATIVE_TTS_PROVIDER_ID,
      providerName: 'Browser Native',
      voices,
      modelGroups: [{ modelId: '', modelName: 'Browser Native', voices }],
    });
  }
  return providers;
}

/**
 * Find a voice display name across all providers.
 */
export function findVoiceDisplayName(
  providerId: TTSProviderId,
  voiceId: string,
  ttsProvidersConfig?: Record<string, Record<string, unknown>>,
): string {
  if (isCustomTTSProvider(providerId) && ttsProvidersConfig) {
    const customVoices = ttsProvidersConfig[providerId]?.customVoices as
      | Array<{ id: string; name: string }>
      | undefined;
    const voice = customVoices?.find((v) => v.id === voiceId);
    return voice?.name ?? voiceId;
  }
  // Object.hasOwn, not a bare index: a prototype-chain key ('toString', …)
  // would resolve to a function and crash the `.voices` access below.
  const provider = Object.hasOwn(TTS_PROVIDERS, providerId)
    ? TTS_PROVIDERS[providerId as keyof typeof TTS_PROVIDERS]
    : undefined;
  if (!provider) return voiceId;
  const voice = provider.voices.find((v) => v.id === voiceId);
  return voice?.name ?? voiceId;
}
