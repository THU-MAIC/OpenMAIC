/**
 * A workspace model settings view for tests of code that reads what the
 * server's model settings let the client do (lib/model-settings/capabilities).
 */
import { MODEL_SLOTS, type SlotId } from '@/lib/config/model-slots';
import type { ModelSettingsView } from '@/lib/model-settings/client';
import { modelSettingsClient } from '@/lib/model-settings/client';
import type { CommandReceipt, ModelSettings } from '@/runtime/contract/generated/sdk';

export interface TestSlotTarget {
  /** The registry id the slot's provider serves the capability with. */
  registryId: string;
  providerId?: string;
  presetId?: string;
  modelId?: string;
}

/** A view whose slots resolve to the given targets; every other slot is unassigned. */
export function modelSettingsViewFor(
  slots: Partial<Record<SlotId, TestSlotTarget | null>>,
): ModelSettingsView {
  return {
    revision: null,
    allowUserKeys: true,
    presets: [],
    providers: [],
    slots: MODEL_SLOTS.map((definition) => {
      const target = slots[definition.id];
      return {
        slot: definition.id,
        parent: definition.parent,
        capability: definition.capability,
        configOnly: false,
        locked: false,
        source: target ? { kind: 'default' as const } : { kind: 'unconfigured' as const },
        effective: target
          ? {
              status: 'assigned' as const,
              resolvedAt: definition.id,
              source: 'default' as const,
              requirements: [],
              providerId: target.providerId ?? target.registryId,
              providerSource: 'deployment' as const,
              presetId: target.presetId ?? target.registryId,
              registryId: target.registryId,
              ...(target.modelId ? { modelId: target.modelId } : {}),
            }
          : { status: 'unassigned' as const },
      };
    }),
  };
}

/** Make the page's model settings client answer with this view (null: nothing read yet). */
export function setModelSettingsViewForTests(
  slots: Partial<Record<SlotId, TestSlotTarget | null>> | null,
): void {
  modelSettingsClient.adopt(slots ? modelSettingsViewFor(slots) : null);
}

/** Where the browser reads the settings, and where it sends a change. */
export const MODEL_SETTINGS_URL = '/api/v1/model-settings';
export const MODEL_SETTINGS_UPDATE_URL = '/api/v1/model-settings/update';

/** The view as the Runtime answers it. */
export function modelSettingsAnswer({ revision, providers, ...view }: ModelSettingsView) {
  return {
    ...view,
    seq: revision ?? 0,
    providers: providers.map(({ accountModelsUrl, ...provider }) =>
      accountModelsUrl ? { ...provider, accountPlan: 'chatgpt-plan' } : provider,
    ),
  } as ModelSettings;
}

/** What the Runtime answers to a change that it saved as `seq`. */
export const modelSettingsReceipt = (seq: number): CommandReceipt => ({
  idempotencyKey: 'key',
  duplicate: false,
  resource: { type: 'model-settings', id: 'model-settings' },
  seq,
});
