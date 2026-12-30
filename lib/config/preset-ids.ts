/**
 * Preset ids (RFC #1701), as plain data: which preset a capability's registry
 * entry or a token plan becomes. Client-safe (no registry imports), so the
 * browser settings import can name presets without loading provider code;
 * `provider-presets.ts` builds the presets from the same tables.
 */
import type { SlotCapability } from '@/lib/config/model-slots';

/** Preset id for user- or operator-configured OpenAI-compatible image endpoints. */
export const OPENAI_COMPATIBLE_IMAGE_PRESET_ID = 'openai-compatible-image';

/**
 * Preset ids for registry entries whose own id is taken: web search entries
 * that share an id with a chat provider, and image entries that share an id
 * with a token plan offering a different endpoint.
 */
export const PRESET_ID_OVERRIDES: Partial<Record<SlotCapability, Record<string, string>>> = {
  webSearch: { minimax: 'minimax-search', doubao: 'doubao-search' },
  image: { lemonade: 'lemonade-image' },
};

/**
 * Token plans whose id matches another preset, so the plan gets its own preset
 * id and the other preset keeps its id: the Kimi coding plan is not the
 * Moonshot open platform, the Xiaomi MiMo plan is not the pay-as-you-go API,
 * and the DeepSeek plan's provider stays apart from a personal DeepSeek
 * provider on the same endpoint.
 */
export const TOKEN_PLAN_ID_OVERRIDES: Record<string, string> = {
  kimi: 'kimi-coding-plan',
  xiaomi: 'xiaomi-token-plan',
  deepseek: 'deepseek-token-plan',
};

/** The preset of a capability's built-in registry entry. */
export function presetIdFor(capability: SlotCapability, registryId: string): string {
  return PRESET_ID_OVERRIDES[capability]?.[registryId] ?? registryId;
}

/** The preset of a token plan. */
export function tokenPlanPresetId(planId: string): string {
  return TOKEN_PLAN_ID_OVERRIDES[planId] ?? planId;
}

/**
 * Presets earlier versions offered and this build no longer has, with why
 * they were removed and the environment prefix the legacy variables used. A
 * configuration that still declares a provider with one of them keeps
 * loading: the provider resolves nothing, and the slots that named it follow
 * their parents again (see retiredProviderIds in resolve-slot.ts).
 */
export const RETIRED_PRESETS: Readonly<Record<string, { reason: string; envPrefix?: string }>> = {
  veo: {
    reason:
      'the Veo video provider was removed because Google shut down its Veo 3.1 preview models on October 22, 2026',
    envPrefix: 'VIDEO_VEO',
  },
  baidu: {
    reason: 'the Baidu web search provider has been retired; configure another search provider',
    envPrefix: 'BAIDU',
  },
  brave: {
    reason: 'the Brave web search provider has been retired; configure another search provider',
    envPrefix: 'BRAVE',
  },
  'grok-image': {
    reason: 'the Grok image provider has been retired; configure another image provider',
    envPrefix: 'IMAGE_GROK',
  },
  'grok-video': {
    reason: 'the Grok video provider has been retired; configure another video provider',
    envPrefix: 'VIDEO_GROK',
  },
  happyhorse: {
    reason: 'the HappyHorse video provider has been retired; configure another video provider',
    envPrefix: 'VIDEO_HAPPYHORSE',
  },
};

/** Why a preset was removed, when it is one this build retired. */
export function retiredPresetReason(presetId: string): string | undefined {
  return Object.hasOwn(RETIRED_PRESETS, presetId) ? RETIRED_PRESETS[presetId].reason : undefined;
}
