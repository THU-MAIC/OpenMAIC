/**
 * Pure helpers behind the model settings UI: reading a slot's state, turning
 * an editor choice into a change, the first-run wizard's assignments and the
 * provider form's change. Kept apart from the components so they can be
 * tested without a DOM.
 */
import { isOfficialWebSearchBaseUrl } from '@/lib/web-search/constants';
import type { SlotCapability } from '@/lib/config/model-slots';
import { pdfProviderName } from '@/lib/pdf/constants';

import {
  isLlmConfigured,
  type ModelSettingsChange,
  type ModelSettingsView,
  type PresetView,
  type ProviderView,
  type SlotView,
} from './client';

/** A slot's own assignment: null turns it off. */
type SlotAssignment = Exclude<SlotView['assignment'], undefined>;

/** Capabilities whose providers serve without a model to pick. */
export const PROVIDER_ONLY_CAPABILITIES: readonly SlotCapability[] = [
  'webSearch',
  'webFetch',
  'document',
];

/** `providerId:modelId`, or the provider alone for its default model. */
export function modelRef(providerId: string, modelId?: string): string {
  return modelId ? `${providerId}:${modelId}` : providerId;
}

/** Split a reference at its first colon: model ids may contain colons. */
export function splitRef(ref: string): { providerId: string; modelId?: string } {
  const at = ref.indexOf(':');
  return at < 0
    ? { providerId: ref }
    : { providerId: ref.slice(0, at), modelId: ref.slice(at + 1) || undefined };
}

/** The model and fallback references an assignment names. */
export function assignmentRefs(assignment: SlotAssignment | undefined): {
  model?: string;
  fallback?: string;
} {
  if (assignment === undefined || assignment === null) return {};
  if (typeof assignment === 'string') return { model: assignment };
  return { model: assignment.model, fallback: assignment.fallback };
}

/** What the card editor can set a slot to. */
export type SlotChoice =
  | { kind: 'follow' }
  | { kind: 'off' }
  | { kind: 'model'; model: string; fallback?: string };

/** Whether a reference is complete for a capability: chat needs a model. */
export function refComplete(ref: string | undefined, capability: SlotCapability): boolean {
  if (!ref) return false;
  const { providerId, modelId } = splitRef(ref);
  return !!providerId && (capability !== 'chat' || !!modelId);
}

/** The editor's starting choice: what the workspace itself wrote for the slot. */
export function currentChoice(slot: SlotView): SlotChoice {
  if (slot.assignment === undefined) return { kind: 'follow' };
  if (slot.assignment === null) return { kind: 'off' };
  const { model, fallback } = assignmentRefs(slot.assignment);
  return { kind: 'model', model: model ?? '', ...(fallback ? { fallback } : {}) };
}

/**
 * The change that sets a slot to a choice. An object assignment keeps its
 * other fields (agent transport, context window); thinking settings stay only
 * while the model stays the same, since they are specific to it.
 */
export function slotChange(slot: SlotView, choice: SlotChoice): ModelSettingsChange {
  if (choice.kind === 'follow') return { kind: 'slots', clear: [slot.slot] };
  if (choice.kind === 'off') return { kind: 'slots', set: { [slot.slot]: null } };

  const existing =
    slot.assignment && typeof slot.assignment === 'object' ? slot.assignment : undefined;
  const {
    model: previousModel,
    fallback: _fallback,
    thinking,
    ...rest
  } = existing ?? { model: undefined };
  const keep = {
    ...rest,
    ...(thinking && previousModel === choice.model ? { thinking } : {}),
  };
  const fallback = slot.capability === 'chat' ? choice.fallback : undefined;
  const assignment: SlotAssignment =
    fallback || Object.keys(keep).length
      ? { ...keep, model: choice.model, ...(fallback ? { fallback } : {}) }
      : choice.model;
  return { kind: 'slots', set: { [slot.slot]: assignment } };
}

/** Pick a model for a slot, keeping the fallback it has. */
export function modelChange(slot: SlotView, ref: string): ModelSettingsChange {
  const { fallback } = assignmentRefs(slot.assignment);
  return slotChange(slot, { kind: 'model', model: ref, ...(fallback ? { fallback } : {}) });
}

/** Set or drop the fallback of a slot that has a model of its own. */
export function fallbackChange(slot: SlotView, ref: string | undefined): ModelSettingsChange {
  const { model } = assignmentRefs(slot.assignment);
  if (!model) throw new Error(`${slot.slot} has no model of its own`);
  return slotChange(slot, { kind: 'model', model, ...(ref ? { fallback: ref } : {}) });
}

/**
 * What a slot held before its card's switch turned it off, so turning it on
 * restores exactly that: its own assignment, or nothing of its own (follow
 * the parent, the server's value or default). Kept per page, by slot.
 */
export type OffMemory = Map<string, SlotAssignment | undefined>;

/** The change that turns a slot off, remembering what it held. */
export function switchOffChange(slot: SlotView, memory: OffMemory): ModelSettingsChange {
  memory.set(slot.slot, slot.assignment);
  return { kind: 'slots', set: { [slot.slot]: null } };
}

/**
 * The change that turns a slot back on: what it held before it was turned
 * off here. Undefined when that is not known (turned off elsewhere or
 * earlier): the caller asks the user to pick instead of guessing.
 */
export function switchOnChange(slot: SlotView, memory: OffMemory): ModelSettingsChange | undefined {
  if (!memory.has(slot.slot)) return undefined;
  const previous = memory.get(slot.slot);
  return previous === undefined || previous === null
    ? { kind: 'slots', clear: [slot.slot] }
    : { kind: 'slots', set: { [slot.slot]: previous } };
}

/** Providers that offer a capability, deployment ones first as the server lists them. */
export function providersFor(view: ModelSettingsView, capability: SlotCapability): ProviderView[] {
  return view.providers.filter((provider) => provider.capabilities[capability]);
}

/** The display name of a model a provider offers, else its id. */
export function modelName(
  view: ModelSettingsView,
  capability: SlotCapability,
  providerId: string,
  modelId: string,
): string {
  const provider = view.providers.find((entry) => entry.id === providerId);
  return provider?.capabilities[capability]?.models.find((m) => m.id === modelId)?.name ?? modelId;
}

/** The preset a provider was made from, when the view lists it. */
export function presetOf(view: ModelSettingsView, provider: ProviderView): PresetView | undefined {
  return view.presets.find((preset) => preset.id === provider.preset);
}

/** Slots the first-run wizard may fill: shown, unlocked, not set and resolving to nothing. */
export function isFillable(slot: SlotView | undefined): slot is SlotView {
  return (
    !!slot &&
    !slot.locked &&
    !slot.configOnly &&
    slot.assignment === undefined &&
    slot.effective.status === 'unassigned'
  );
}

/**
 * The assignments the first-run wizard writes after adding a provider of a
 * preset: the preset's recommendations for every slot still empty (prefixed
 * with the new provider's id), and at least `llm` on one of the provider's
 * chat models.
 *
 * Checked against the provider as the server answered it, not the preset: a
 * provider with its own endpoint serves chat only, and a model list the user
 * gave replaces the catalogue, so a recommendation for a capability it does
 * not offer, or a model it does not list, is left out.
 */
export function wizardAssignments(
  view: ModelSettingsView,
  preset: PresetView,
  providerId: string,
): Record<string, string> {
  const provider = view.providers.find((entry) => entry.id === providerId);
  if (!provider) return {};
  const slots = new Map<string, SlotView>(view.slots.map((slot) => [slot.slot, slot]));
  const set: Record<string, string> = {};
  for (const [slotId, model] of Object.entries(preset.recommended)) {
    const slot = slots.get(slotId);
    if (!model || !isFillable(slot)) continue;
    const offered = provider.capabilities[slot.capability];
    if (!offered) continue;
    if (
      slot.capability === 'webSearch' &&
      !isOfficialWebSearchBaseUrl(offered.registryId ?? model, provider.baseUrl)
    )
      continue;
    if (offered.models.some((entry) => entry.id === model)) {
      set[slotId] = modelRef(providerId, model);
    } else if (offered.models.length === 0 && slot.capability !== 'chat') {
      // No catalogue to check against: the provider's default model.
      set[slotId] = providerId;
    }
  }
  const first = provider.capabilities.chat?.models[0]?.id;
  if (!set.llm && first && isFillable(slots.get('llm'))) set.llm = modelRef(providerId, first);
  return set;
}

const PROVIDER_ID_MAX = 63;

/** A provider id for a new provider of a preset, unique among the view's providers. */
export function newProviderId(view: ModelSettingsView, presetId: string): string {
  const base =
    presetId
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, PROVIDER_ID_MAX - 4) || 'provider';
  const taken = new Set(view.providers.map((provider) => provider.id));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** What the provider form holds. */
export interface ProviderDraft {
  preset: string;
  /** For an existing provider: keep the stored key, replace it, or remove it. */
  keyAction: 'keep' | 'replace' | 'remove';
  apiKey: string;
  baseUrl: string;
  /** Model ids, separated by commas or new lines. */
  models: string;
}

export function emptyDraft(preset: string): ProviderDraft {
  return { preset, keyAction: 'replace', apiKey: '', baseUrl: '', models: '' };
}

export function draftFor(provider: ProviderView): ProviderDraft {
  return {
    preset: provider.preset,
    // A key the server can no longer read is worth nothing kept: ask for a new one.
    keyAction: provider.key?.set && !provider.key.unreadable ? 'keep' : 'replace',
    apiKey: '',
    baseUrl: provider.baseUrl ?? '',
    models: (provider.models ?? []).join(', '),
  };
}

export function parseModelList(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Which of the provider form's optional fields apply to a preset (and, when
 * editing, to the provider as it is: a model list it has stays editable).
 */
export function providerFields(
  preset: PresetView | undefined,
  draft?: ProviderDraft,
  existing?: ProviderView,
) {
  if (!preset) {
    return { baseUrl: false, baseUrlRequired: false, models: false, chatOnlyEndpoint: false };
  }
  const chat = preset.capabilities.chat;
  const baseUrl = preset.requiresBaseUrl || preset.customEndpoint;
  const ownEndpoint = !!draft?.baseUrl.trim();
  return {
    baseUrl,
    baseUrlRequired: preset.requiresBaseUrl,
    // A chat provider needs its model list when the preset has no catalogue
    // or points somewhere the catalogue may not describe.
    models:
      !!chat &&
      (preset.requiresBaseUrl ||
        chat.models.length === 0 ||
        ownEndpoint ||
        !!existing?.models?.length),
    // With its own endpoint a workspace provider serves chat only (a
    // regional service's official endpoint is its own, not a custom one).
    chatOnlyEndpoint:
      ownEndpoint &&
      !preset.regionalEndpoint &&
      Object.keys(preset.capabilities).some((capability) => capability !== 'chat'),
  };
}

/** Why the form cannot be saved yet, or undefined when it can. */
export function draftProblem(
  preset: PresetView | undefined,
  draft: ProviderDraft,
): 'preset' | 'baseUrl' | 'models' | undefined {
  if (!preset) return 'preset';
  const fields = providerFields(preset, draft);
  if (fields.baseUrlRequired && !draft.baseUrl.trim()) return 'baseUrl';
  if (
    fields.models &&
    preset.capabilities.chat?.models.length === 0 &&
    !parseModelList(draft.models).length
  ) {
    return 'models';
  }
  return undefined;
}

/** Which fields of an edit differ from the provider it started from. */
export function draftEdits(draft: ProviderDraft, basis: ProviderDraft) {
  return {
    key: draft.keyAction !== basis.keyAction || draft.apiKey.trim() !== '',
    baseUrl: draft.baseUrl.trim() !== basis.baseUrl.trim(),
    models: parseModelList(draft.models).join('\n') !== parseModelList(basis.models).join('\n'),
  };
}

/**
 * An edit moved onto the provider as it is now (changed elsewhere meanwhile):
 * what the user changed is kept, everything else is taken from `fresh`.
 */
export function rebaseDraft(
  draft: ProviderDraft,
  basis: ProviderDraft,
  fresh: ProviderDraft,
): ProviderDraft {
  const edits = draftEdits(draft, basis);
  return {
    preset: fresh.preset,
    keyAction: edits.key ? draft.keyAction : fresh.keyAction,
    apiKey: edits.key ? draft.apiKey : '',
    baseUrl: edits.baseUrl ? draft.baseUrl : fresh.baseUrl,
    models: edits.models ? draft.models : fresh.models,
  };
}

/**
 * The change that saves the form: adds the provider (`existing` undefined) or
 * updates it. An update carries only what the form shows: a field it hides is
 * left out (the server keeps it), a shown field emptied is removed, and the
 * key follows `keyAction` (an empty replacement keeps the stored key). With
 * `basis` (the provider as the edit began), an update carries only the fields
 * the user changed, so it cannot put back values another session changed.
 * For a new provider empty fields are left out.
 */
export function providerChange(
  id: string,
  draft: ProviderDraft,
  preset: PresetView | undefined,
  existing?: ProviderView,
  basis?: ProviderDraft,
): ModelSettingsChange {
  const fields = providerFields(preset, draft, existing);
  const baseUrl = fields.baseUrl ? draft.baseUrl.trim() : '';
  const models = fields.models ? parseModelList(draft.models) : [];
  const apiKey = draft.apiKey.trim();
  const change: Extract<ModelSettingsChange, { kind: 'provider' }> = {
    kind: 'provider',
    id,
    preset: draft.preset,
  };
  if (existing) {
    if (draft.keyAction === 'remove') change.apiKey = '';
    else if (draft.keyAction === 'replace' && apiKey) change.apiKey = apiKey;
    const edits = basis ? draftEdits(draft, basis) : undefined;
    if (fields.baseUrl && (!edits || edits.baseUrl)) change.baseUrl = baseUrl || null;
    if (fields.models && (!edits || edits.models)) change.models = models.length ? models : null;
  } else {
    if (apiKey) change.apiKey = apiKey;
    if (baseUrl) change.baseUrl = baseUrl;
    if (models.length) change.models = models;
  }
  return change;
}

/** Presets grouped for the picker: bundles first, then by what they offer. */
export const PRESET_GROUPS = [
  'bundle',
  'chat',
  'tts',
  'asr',
  'image',
  'video',
  'webFetch',
  'webSearch',
  'document',
] as const;
export type PresetGroup = (typeof PRESET_GROUPS)[number];

export function presetGroup(preset: PresetView): PresetGroup {
  if (preset.kind === 'token-plan') return 'bundle';
  const capabilities = Object.keys(preset.capabilities) as SlotCapability[];
  return capabilities.includes('chat') ? 'chat' : (capabilities[0] ?? 'chat');
}

export function groupPresets(
  presets: readonly PresetView[],
): { group: PresetGroup; presets: PresetView[] }[] {
  return PRESET_GROUPS.map((group) => ({
    group,
    presets: presets.filter((preset) => presetGroup(preset) === group),
  })).filter((entry) => entry.presets.length > 0);
}

/** An assignment in one comparable form: a bare reference is `{ model }`, keys sorted. */
function normalizedAssignment(assignment: SlotAssignment | undefined): string {
  if (assignment === undefined || assignment === null) return String(assignment);
  const value = typeof assignment === 'string' ? { model: assignment } : assignment;
  const sorted = (entry: unknown): unknown =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry as Record<string, unknown>)
            .filter(([, inner]) => inner !== undefined)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, inner]) => [key, sorted(inner)]),
        )
      : entry;
  return JSON.stringify(sorted(value));
}

/** Whether two assignments say the same: model, fallback, thinking and parameters. */
export function sameAssignment(
  a: SlotAssignment | undefined,
  b: SlotAssignment | undefined,
): boolean {
  return normalizedAssignment(a) === normalizedAssignment(b);
}

/** Whether a slot is set on itself (by the workspace, a server default or a lock), not inherited. */
export function setOnSlot(slot: SlotView): boolean {
  return slot.source.kind !== 'inherited' && slot.source.kind !== 'unconfigured';
}

/** The i18n key segment for a slot id (`course.content.slide` → `courseContentSlide`). */
export function slotKey(slot: string): string {
  return slot.replace(/\.(\w)/g, (_, char: string) => char.toUpperCase());
}

/**
 * Without a custom name, show the preset's name when the provider is named
 * after the preset, else its own id (two providers of one preset stay apart).
 */
export function providerLabel(
  view: ModelSettingsView,
  providerId: string,
  t?: (key: string) => string,
): string {
  const provider = view.providers.find((entry) => entry.id === providerId);
  if (provider?.name) return provider.name;
  if (provider && provider.preset === providerId && t) {
    const metadata = view.webFetchProviders?.find(
      (entry) => entry.id === provider.capabilities.webFetch?.registryId,
    );
    if (metadata?.nameKey) {
      const name = t(metadata.nameKey);
      if (name !== metadata.nameKey) return name;
    }
    const parser = provider.capabilities.document?.registryId;
    if (parser && provider.presetKind === 'single') return pdfProviderName(parser, t);
  }
  return provider && provider.preset === providerId ? provider.presetName : providerId;
}

/** A client's apply: the change, and the view it was worked out from. */
type Apply = (
  change: ModelSettingsChange,
  basis?: ModelSettingsView,
) => Promise<
  | { ok: true; view: ModelSettingsView }
  | { ok: false; reason: string; message: string; view?: ModelSettingsView }
>;

export type FirstRunResult =
  | { status: 'done'; providerId: string; assigned: string[] }
  /** The provider could not be added. */
  | { status: 'failed'; reason: string; code?: string; message: string }
  /**
   * The provider was added but the slots could not be filled: the server
   * refused them (`reason`, `message`), or the provider offers no chat model
   * to use (neither). {@link fillRecommended} tries the filling again.
   *
   * `reason: 'llm-missing'`: slots were filled but the default model is
   * still not set (changed elsewhere meanwhile); it is for the user to pick.
   *
   * `reason: 'unconfirmed-add'`: whether the provider was added at all is not
   * known (its answer was lost and the settings could not be read again);
   * {@link resumeFirstRun} finds out.
   */
  | { status: 'partial'; providerId: string; reason?: string; code?: string; message?: string };

/**
 * Fill the slots still empty with a provider's recommendations, against the
 * view as it is now (after a reload, say).
 */
export async function fillRecommended(
  apply: Apply,
  view: ModelSettingsView,
  preset: PresetView,
  providerId: string,
): Promise<Exclude<FirstRunResult, { status: 'failed' }>> {
  const set = wizardAssignments(view, preset, providerId);
  const assigned = Object.keys(set);
  // Nothing left to fill because an earlier attempt did it (its answer lost).
  if (!assigned.length) {
    return isLlmConfigured(view)
      ? { status: 'done', providerId, assigned }
      : { status: 'partial', providerId };
  }
  const filled = await apply({ kind: 'slots', set }, view);
  if (!filled.ok) {
    // An answer lost after the write: the reloaded view tells whether it landed.
    if (filled.reason === 'unconfirmed' && filled.view && isLlmConfigured(filled.view)) {
      return { status: 'done', providerId, assigned };
    }
    return { status: 'partial', providerId, reason: filled.reason, message: filled.message };
  }
  // Done means a default model: the write may have filled only media slots
  // (llm set, or switched off, elsewhere meanwhile).
  if (!isLlmConfigured(filled.view)) {
    return { status: 'partial', providerId, reason: 'llm-missing' };
  }
  return { status: 'done', providerId, assigned };
}

/**
 * The first-run wizard: add a provider of the preset, then fill the slots
 * still empty with its recommendations (see {@link wizardAssignments}).
 */
export async function runFirstRunSetup(
  apply: Apply,
  view: ModelSettingsView,
  preset: PresetView,
  draft: ProviderDraft,
): Promise<FirstRunResult> {
  const providerId = newProviderId(view, preset.id);
  const added = await apply(providerChange(providerId, draft, preset), view);
  if (added.ok) return fillRecommended(apply, added.view, preset, providerId);
  if (added.reason === 'unconfirmed') {
    // The answer was lost: the reloaded view tells whether the provider landed.
    if (!added.view) {
      return { status: 'partial', providerId, reason: 'unconfirmed-add', message: added.message };
    }
    if (added.view.providers.some((provider) => provider.id === providerId)) {
      return fillRecommended(apply, added.view, preset, providerId);
    }
  }
  return { status: 'failed', reason: added.reason, message: added.message };
}

/**
 * Pick up a first-run setup whose outcome was left open, against the view as
 * it now is: fill the slots if the provider is there; when an unconfirmed add
 * turns out not to have landed, say so (`reason: 'not-added'`).
 */
export async function resumeFirstRun(
  apply: Apply,
  view: ModelSettingsView,
  preset: PresetView,
  providerId: string,
): Promise<Exclude<FirstRunResult, { status: 'failed' }>> {
  if (!view.providers.some((provider) => provider.id === providerId)) {
    return { status: 'partial', providerId, reason: 'not-added' };
  }
  return fillRecommended(apply, view, preset, providerId);
}
