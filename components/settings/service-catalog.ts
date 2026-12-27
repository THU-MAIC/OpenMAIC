/**
 * What a capability's view lists: the services added to it, the ones that can be
 * added, and the plans that serve it. Data only.
 */
import type { SlotCapability } from '@/lib/config/model-slots';
import { ASR_PROVIDERS, TTS_PROVIDERS } from '@/lib/audio/constants';
import { PROVIDERS } from '@/lib/ai/providers';
import { OPENAI_COMPATIBLE_IMAGE_PRESET_ID, tokenPlanPresetId } from '@/lib/config/preset-ids';
import {
  isAccountPlanPreset,
  TOKEN_PLAN_PRESETS,
  type TokenPlanPreset,
} from '@/lib/config/token-plan-presets';
import { IMAGE_PROVIDERS } from '@/lib/media/image-providers';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import type { ModelSettingsView, PresetView } from '@/lib/model-settings/client';
import { isServerAccount } from '@/lib/model-settings/server-accounts';
import { planProvider, serviceEntries, type ServiceEntry } from '@/lib/model-settings/services';
import { canAddService, tokenPlanListed } from '@/lib/model-settings/shape';
import { PDF_PROVIDERS } from '@/lib/pdf/constants';
import { WEB_SEARCH_PROVIDERS } from '@/lib/web-search/constants';
import { kimiSearchEndpoint } from '@/lib/web-search/kimi-endpoint';

import type { CapabilityGroup } from './capability-groups';
import { registryIdsFor, registryInfoFor } from './service-display';

/** The services of a capability; an account's own service is a plan, not one of these. */
export function capabilityServices(
  view: ModelSettingsView,
  capability: SlotCapability,
): { added: ServiceEntry[]; services: ServiceEntry[] } {
  const entries = serviceEntries(view, capability, registryIdsFor(view, capability));
  return {
    added: entries.filter((entry) => !!entry.provider),
    services: entries.filter(
      (entry) => (!entry.provider || !!entry.serviceId) && !isServerAccount(entry.registryId),
    ),
  };
}

export interface CapabilityPlan {
  preset: PresetView;
  plan: TokenPlanPreset;
}

/** The plans that serve a group and are not connected yet. */
export function capabilityPlans(view: ModelSettingsView, group: CapabilityGroup): CapabilityPlan[] {
  return TOKEN_PLAN_PRESETS.flatMap((plan) => {
    const preset = view.presets.find((entry) => entry.id === tokenPlanPresetId(plan.id));
    if (!preset || planProvider(view, preset.id) || !tokenPlanListed(view, preset)) return [];
    return group.parts.some((part) => preset.capabilities[part.capability])
      ? [{ preset, plan }]
      : [];
  });
}

/** Whether an endpoint of the workspace's own can serve a capability. */
export function canAddCustom(view: ModelSettingsView, capability: SlotCapability): boolean {
  if (!canAddService(view, capability)) return false;
  if (capability === 'chat') return true;
  return (
    capability === 'image' &&
    view.presets.some((preset) => preset.id === OPENAI_COMPATIBLE_IMAGE_PRESET_ID)
  );
}

type Registry = Record<
  string,
  { defaultBaseUrl?: string; endpointPath?: string; displayEndpoint?: string } | undefined
>;

/** The address a built-in service is called at, as far as this app knows it. */
export function defaultAddress(
  entry: ServiceEntry,
  capability: SlotCapability,
): string | undefined {
  const registries: Partial<Record<SlotCapability, unknown>> = {
    chat: PROVIDERS,
    image: IMAGE_PROVIDERS,
    video: VIDEO_PROVIDERS,
    tts: TTS_PROVIDERS,
    asr: ASR_PROVIDERS,
    document: PDF_PROVIDERS,
    webSearch: WEB_SEARCH_PROVIDERS,
  };
  const registry = registries[capability] as Registry | undefined;
  const service =
    registry && Object.hasOwn(registry, entry.registryId) ? registry[entry.registryId] : undefined;
  // Prefer the current provider endpoint, then the preset's per-capability
  // plan URL, then the registry default. Read-only fields follow these props
  // so a cleared override updates without remounting the form.
  const override = entry.provider?.baseUrl?.replace(/\/$/, '');
  const plan = entry.preset?.capabilityBaseUrls?.[capability]?.replace(/\/$/, '');
  const source = override || plan;
  if (capability === 'webSearch' && entry.registryId === 'kimi') {
    const base = source || service?.defaultBaseUrl;
    return base ? kimiSearchEndpoint(base).url : undefined;
  }
  if (!source && service?.displayEndpoint) return service.displayEndpoint;
  const base = (source || service?.defaultBaseUrl)?.replace(/\/$/, '');
  if (!base) return undefined;
  const path = capability === 'chat' ? '' : (service?.endpointPath ?? '');
  return path && !base.endsWith(path) ? `${base}${path}` : base;
}

/** Whether a service runs on the user's own machine. */
export const isLocalService = (entry: ServiceEntry, capability: SlotCapability) =>
  /^https?:\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(defaultAddress(entry, capability) ?? '');

export const needsKey = (
  view: ModelSettingsView,
  entry: ServiceEntry,
  capability: SlotCapability,
) =>
  entry.provider?.preset !== 'openai-compatible' &&
  entry.preset?.id !== 'openai-compatible' &&
  entry.preset?.id !== OPENAI_COMPATIBLE_IMAGE_PRESET_ID &&
  registryInfoFor(view, capability).requiresApiKey(entry.registryId);

/**
 * Whether a service has something to set here: its connection, or for the server's own
 * services and the accounts what belongs to the user (voice, language, a workflow).
 */
export function hasSettings(entry: ServiceEntry, capability: SlotCapability): boolean {
  if (entry.state === 'server-only') return false;
  if (capability === 'tts' || capability === 'asr') return true;
  if (entry.registryId === 'comfyui-image') return true;
  return (
    entry.state !== 'deployment' && !(entry.provider && isAccountPlanPreset(entry.provider.preset))
  );
}
