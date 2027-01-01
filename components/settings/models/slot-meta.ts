import { errorText } from '@/lib/i18n/error-text';
import type { ModelSettingsView, SlotView } from '@/lib/model-settings/client';
import { modelName, providerLabel, slotKey } from '@/lib/model-settings/edit';

export const MS = 'settings.modelSettings';

/** Why a change did not go through, in the user's language where it is ours to say. */
export function applyErrorText(
  result: { reason: string; code?: string },
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (result.reason === 'conflict') return t(`${MS}.picker.conflict`);
  if (result.reason === 'locked') return t(`${MS}.picker.lockedNow`);
  if (result.reason === 'unconfirmed') return t(`${MS}.picker.unconfirmed`);
  return errorText(t, result.code, 'sandbox.requestFailed');
}

/** A slot's name, or its id for a slot this build has no name for. */
export function slotName(t: (key: string) => string, slot: string): string {
  const key = `${MS}.slots.${slotKey(slot)}.name`;
  const name = t(key);
  return name === key ? slot : name;
}

export function slotValue(
  view: ModelSettingsView,
  slot: SlotView,
  t: (key: string) => string,
): string {
  const effective = slot.effective;
  if (effective.status === 'assigned') {
    return effective.modelId
      ? modelName(view, slot.capability, effective.providerId, effective.modelId)
      : providerLabel(view, effective.providerId, t);
  }
  if (effective.status === 'disabled') return t(`${MS}.card.off`);
  if (effective.status === 'invalid') return t(`${MS}.card.invalid`);
  return t(`${MS}.card.unassigned`);
}
