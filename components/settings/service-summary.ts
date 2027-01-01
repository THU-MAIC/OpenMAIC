/**
 * What serves a capability now, in the words of the settings: the target of one
 * slot, and the one a whole capability row shows. Data only.
 */
import { isAccountPlanPreset } from '@/lib/config/token-plan-presets';
import type { SlotCapability } from '@/lib/config/model-slots';
import {
  findSlot,
  type ModelSettingsView,
  type ProviderView,
  type SlotView,
} from '@/lib/model-settings/client';
import { modelName, providerLabel } from '@/lib/model-settings/edit';

import type { CapabilityGroup, CapabilityPart } from './capability-groups';
import { providerLogo, registryInfoFor } from './service-display';

type T = (key: string, options?: Record<string, unknown>) => string;

export interface SlotTarget {
  part: CapabilityPart;
  slot: SlotView;
  /** Provider and model in one line; what is wrong or off otherwise. */
  text: string;
  /** Unset when nothing serves it: switched off, or no longer valid. */
  providerId?: string;
  provider?: string;
  model?: string;
  logo?: string;
  invalid?: boolean;
}

/** The name of a provider as the rows and the picker show it. */
export function serviceName(
  view: ModelSettingsView,
  capability: SlotCapability,
  providerId: string,
  t: T,
): string {
  const provider = view.providers.find((entry) => entry.id === providerId);
  const registryId = provider?.capabilities[capability]?.registryId;
  // A built-in service under its own name goes by that name in the user's language.
  if (provider && !provider.name && provider.presetKind === 'single' && registryId) {
    if (provider.preset === providerId && provider.preset !== 'openai-compatible') {
      return registryInfoFor(view, capability).name(registryId, t);
    }
  }
  return providerLabel(view, providerId, t);
}

/**
 * Whether a provider is a signed-in plan with one model for a capability. The plan
 * manages which model that is, so its own name says everything there is to choose.
 */
export function isManagedModel(provider: ProviderView, capability: SlotCapability): boolean {
  return (
    isAccountPlanPreset(provider.preset) && provider.capabilities[capability]?.models.length === 1
  );
}

/** What a slot uses; undefined while nothing was chosen for it. */
export function slotTarget(
  view: ModelSettingsView,
  part: CapabilityPart,
  t: T,
): SlotTarget | undefined {
  const slot = findSlot(view, part.slot);
  if (!slot) return undefined;
  const { effective } = slot;
  if (effective.status === 'assigned') {
    const provider = serviceName(view, part.capability, effective.providerId, t);
    const served = view.providers.find((entry) => entry.id === effective.providerId);
    const managed =
      !!served &&
      isManagedModel(served, part.capability) &&
      served.capabilities[part.capability]?.models[0]?.id === effective.modelId;
    const model =
      effective.modelId && !managed
        ? modelName(view, part.capability, effective.providerId, effective.modelId)
        : undefined;
    return {
      part,
      slot,
      text: model ? `${provider} · ${model}` : provider,
      providerId: effective.providerId,
      provider,
      model,
      logo: providerLogo(view, effective.providerId, part.capability),
    };
  }
  if (effective.status === 'disabled') {
    return { part, slot, text: t('settings.modelServices.off') };
  }
  if (effective.status === 'invalid') {
    return { part, slot, text: t('settings.modelSettings.card.invalid'), invalid: true };
  }
  return undefined;
}

/**
 * What a capability's row shows: its first part that has something chosen. The
 * built-in page reader is there without anyone choosing it, so it alone does not
 * make the web capability set up.
 */
export function groupTarget(
  view: ModelSettingsView,
  group: CapabilityGroup,
  t: T,
): SlotTarget | undefined {
  const [first, ...rest] = group.parts;
  const target = slotTarget(view, first, t);
  if (target) return target;
  for (const part of rest) {
    const other = slotTarget(view, part, t);
    const effective = other?.slot.effective;
    if (effective?.status === 'assigned' && effective.registryId !== 'builtin') return other;
  }
  return undefined;
}
