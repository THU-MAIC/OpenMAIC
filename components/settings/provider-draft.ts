/**
 * What the provider form holds and what saving it changes. Kept apart from the form
 * so it can be tested without a DOM.
 */
import type { CatalogueModel } from '@/lib/config/provider-presets';
import type {
  ModelSettingsChange,
  ModelSettingsView,
  PresetView,
  ProviderView,
} from '@/lib/model-settings/client';
import { assignmentRefs, modelRef, slotChange, splitRef } from '@/lib/model-settings/edit';
import { slotEditable } from '@/lib/model-settings/shape';

import { parseWindow, type ModelDraft } from './model-list-field';
import type { ProviderFields } from './server-settings';

/** The capabilities whose models a workspace provider can narrow or name itself. */
export type ListedCapability = 'chat' | 'image';

const own = <Value>(record: Record<string, Value> | null | undefined, id: string) =>
  record && Object.hasOwn(record, id) ? record[id] : undefined;

/** The built-in models of a service, and the ones the workspace gave it. */
export function modelDrafts(
  preset: PresetView | undefined,
  provider: ProviderView | undefined,
  capability: ListedCapability,
): ModelDraft[] {
  const catalogue = preset?.capabilities[capability]?.models ?? [];
  const served = provider?.capabilities[capability]?.models;
  const known = new Map<string, CatalogueModel>(
    [...catalogue, ...(served ?? [])].map((model) => [model.id, model]),
  );
  const enabled = new Set((served ?? catalogue).map((model) => model.id));
  const builtIn = new Set(catalogue.map((model) => model.id));
  return [...known.values()].map((model) => {
    const window = own(provider?.modelContextWindows, model.id);
    return {
      id: model.id,
      name: model.name,
      enabled: enabled.has(model.id),
      ...(builtIn.has(model.id) ? {} : { added: true }),
      knownWindow: model.contextWindow,
      knownVision: model.capabilities?.vision,
      window: window === undefined ? '' : String(window),
      vision: own(provider?.modelVision, model.id),
    };
  });
}

const enabledOf = (models: readonly ModelDraft[]) => models.filter((model) => model.enabled);
const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/** What of the model list differs from where the form began, as the server takes it. */
export function modelFields(
  models: readonly ModelDraft[],
  basis: readonly ModelDraft[],
  preset: PresetView | undefined,
  capability: ListedCapability,
): Pick<ProviderFields, 'models' | 'modelContextWindows' | 'modelVision'> {
  const enabled = enabledOf(models);
  const ids = enabled.map((model) => model.id);
  const fields: ProviderFields = {};
  if (
    !sameList(
      ids,
      enabledOf(basis).map((model) => model.id),
    )
  ) {
    const catalogue = (preset?.capabilities[capability]?.models ?? []).map((model) => model.id);
    // The whole built-in list, and nothing else, is the service's own: it keeps up
    // with what later versions add.
    fields.models = !ids.length || (catalogue.length && sameList(ids, catalogue)) ? null : ids;
  }
  const windows = (list: readonly ModelDraft[]) =>
    enabledOf(list).flatMap((model): [string, number][] => {
      const value = parseWindow(model.window);
      return value ? [[model.id, value]] : [];
    });
  const visions = (list: readonly ModelDraft[]) =>
    enabledOf(list).flatMap((model): [string, boolean][] =>
      model.vision === undefined ? [] : [[model.id, model.vision]],
    );
  const changed = (a: unknown[], b: unknown[]) => JSON.stringify(a) !== JSON.stringify(b);
  // Built from entries, so no model id can reach the prototype.
  if (changed(windows(models), windows(basis))) {
    const next = windows(models);
    fields.modelContextWindows = next.length ? Object.fromEntries(next) : null;
  }
  if (changed(visions(models), visions(basis))) {
    const next = visions(models);
    fields.modelVision = next.length ? Object.fromEntries(next) : null;
  }
  return fields;
}

/**
 * The slots that still name a model the provider no longer has: the capability's own
 * slot moves to the first one it has, and any other goes back to following. Undefined
 * when there is none.
 */
export function droppedModelChange(
  view: ModelSettingsView,
  providerId: string,
  capability: ListedCapability,
): ModelSettingsChange | undefined {
  const provider = view.providers.find((entry) => entry.id === providerId);
  const models = provider?.capabilities[capability]?.models ?? [];
  const missing = (ref: string | undefined) => {
    if (!ref) return false;
    const { providerId: id, modelId } = splitRef(ref);
    return id === providerId && !!modelId && !models.some((model) => model.id === modelId);
  };
  const root = capability === 'chat' ? 'llm' : 'image';
  const set: Extract<ModelSettingsChange, { kind: 'slots' }>['set'] = {};
  const clear: string[] = [];
  for (const slot of view.slots) {
    if (slot.capability !== capability || !slotEditable(slot)) continue;
    const { model, fallback } = assignmentRefs(slot.assignment);
    const keptFallback = fallback && !missing(fallback) ? { fallback } : {};
    if (missing(model)) {
      if (slot.slot === root && models[0]) {
        const next = slotChange(slot, {
          kind: 'model',
          model: modelRef(providerId, models[0].id),
          ...keptFallback,
        });
        if (next.kind === 'slots') Object.assign(set, next.set);
      } else {
        clear.push(slot.slot);
      }
    } else if (model && missing(fallback)) {
      const next = slotChange(slot, { kind: 'model', model });
      if (next.kind === 'slots') Object.assign(set, next.set);
    }
  }
  if (!Object.keys(set).length && !clear.length) return undefined;
  return {
    kind: 'slots',
    ...(Object.keys(set).length ? { set } : {}),
    ...(clear.length ? { clear } : {}),
  };
}
