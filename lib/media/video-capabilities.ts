/**
 * Per-model video option validation: the values a video model accepts, checked
 * before any provider call.
 *
 * Static models fill in defaults. Live catalogs may list only some fields
 * and leave defaults to the provider. Only unlisted IDs keep the old fallback.
 *
 * Browser-safe: plain data and pure functions only.
 */

import type {
  VideoAspectRatio,
  VideoCapabilities,
  VideoGenerationOptions,
  VideoOptionRule,
  VideoOptionValues,
  VideoProviderConfig,
  VideoProviderId,
  VideoResolution,
} from './types';
import { VIDEO_PROVIDERS } from './video-providers';

/** Where the capabilities that apply to a model came from. */
export type VideoCapabilitySource = 'model' | 'alias' | 'provider' | 'legacy' | 'unavailable';

export interface VideoCapabilityLookup {
  source: VideoCapabilitySource;
  /** Absent only for `legacy`. */
  capabilities?: VideoCapabilities;
  /** The catalog id of the matched model entry (`model` and `alias`). */
  entryId?: string;
}

/**
 * The capabilities for a model of a provider: its own entry by id, then by
 * alias, then the provider's. A provider without capabilities is `legacy`.
 */
export function findVideoCapabilities(
  provider: VideoProviderConfig,
  model: string,
): VideoCapabilityLookup {
  if (!provider.videoCapabilities) return { source: 'legacy' };
  const byId = provider.models.find((entry) => entry.id === model);
  if (byId?.videoCapabilities) {
    return { source: 'model', capabilities: byId.videoCapabilities, entryId: byId.id };
  }
  const byAlias = provider.models.find((entry) => entry.aliases?.includes(model));
  if (byAlias?.videoCapabilities) {
    return { source: 'alias', capabilities: byAlias.videoCapabilities, entryId: byAlias.id };
  }
  return { source: 'provider', capabilities: provider.videoCapabilities };
}

export type VideoOptionField = 'resolution' | 'aspectRatio' | 'duration';

/** The same choices drive prompts, the agent schema and option validation. */
export interface VideoOptionChoices {
  source: VideoCapabilitySource;
  /** Without a list, check only the field's type and leave its value to the provider. */
  aspectRatios?: readonly VideoAspectRatio[];
  resolutions?: readonly VideoResolution[];
  /** A range of whole seconds (plus extras), or an explicit set of lengths. */
  durations?: VideoCapabilities['durations'] | { values: readonly number[] };
  /** The value an unset field gets, where one is known. */
  defaults: { aspectRatio?: VideoAspectRatio; resolution?: VideoResolution; duration?: number };
}

/** Static choices, including the compatibility fallback for unlisted IDs. */
export function videoOptionChoices(providerId: VideoProviderId, model: string): VideoOptionChoices {
  const provider = VIDEO_PROVIDERS[providerId];
  if (!provider) return { source: 'legacy', defaults: {} };
  const lookup = findVideoCapabilities(provider, model);
  if (lookup.capabilities) {
    const { aspectRatios, resolutions, durations, defaults } = lookup.capabilities;
    return {
      source: lookup.source,
      aspectRatios,
      resolutions,
      durations,
      defaults: { ...defaults },
    };
  }
  const fallback = provider.unlistedModelOptions;
  if (!fallback) return { source: 'legacy', defaults: {} };
  const { aspectRatios, resolutions, durations } = fallback;
  return {
    source: 'legacy',
    aspectRatios,
    resolutions,
    durations: { values: durations },
    defaults: { aspectRatio: aspectRatios[0], resolution: resolutions[0], duration: durations[0] },
  };
}

/**
 * `-1` is the duration extra the catalog uses for "let the model choose the
 * length"; the catalog stores the value only, so its meaning is spelled out
 * here for prompts and tool descriptions.
 */
function describeDurationExtra(value: number): string {
  return value === -1 ? '-1 (the model chooses)' : String(value);
}

/**
 * The values a field takes, as text for a prompt or a tool description, e.g.
 * `16:9, 9:16, adaptive (the model chooses)`; undefined when the catalog
 * lists none. Never names the provider or model.
 */
export function describeVideoOptionChoice(
  field: VideoOptionField,
  choices: VideoOptionChoices,
): string | undefined {
  if (field === 'aspectRatio') {
    return choices.aspectRatios
      ?.map((ratio) => (ratio === 'adaptive' ? 'adaptive (the model chooses)' : ratio))
      .join(', ');
  }
  if (field === 'resolution') return choices.resolutions?.join(', ');
  const durations = choices.durations;
  if (!durations) return undefined;
  if ('values' in durations) return `${durations.values.map(describeDurationExtra).join(', ')} s`;
  // A one-value range plus extras is a list of lengths, e.g. `5, 10 s`.
  if (durations.min === durations.max) {
    const extras = (durations.extra ?? []).map(describeDurationExtra);
    return `${[String(durations.min), ...extras].join(', ')} s`;
  }
  const range = `whole seconds ${durations.min}–${durations.max}`;
  return durations.extra?.length
    ? `${range}, or ${durations.extra.map(describeDurationExtra).join(', ')}`
    : range;
}

export interface VideoOptionIssue {
  field: VideoOptionField;
  /** The value the request named. */
  value: unknown;
  /** The values the model accepts for this field, as text. */
  supported: string;
  /** For a combination limit: the values that limit this field, as text. */
  when?: string;
}

const FIELD_LABELS: Record<VideoOptionField, string> = {
  resolution: 'resolution',
  aspectRatio: 'aspect ratio',
  duration: 'duration',
};

function describeValue(value: unknown): string {
  if (typeof value === 'number') return String(value);
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

function describeIssues(issues: readonly VideoOptionIssue[]): string {
  return issues
    .map(
      (issue) =>
        `${FIELD_LABELS[issue.field]} ${describeValue(issue.value)} is not supported${issue.when ? ` with ${issue.when}` : ''} (supported: ${issue.supported})`,
    )
    .join('; ');
}

/**
 * The public text for rejected options: fields, requested values and the
 * supported values only, never the provider or model, so it can reach a
 * response body or a persisted agent event.
 */
export function formatVideoOptionsIssues(issues: readonly VideoOptionIssue[]): string {
  return `Unsupported video options: ${describeIssues(issues)}.`;
}

/**
 * Options a model does not accept. The message names the provider and model
 * and is for server-side logs; callers answer with
 * {@link formatVideoOptionsIssues} instead.
 */
export class UnsupportedVideoOptionsError extends Error {
  constructor(
    readonly providerId: string,
    readonly model: string,
    readonly issues: readonly VideoOptionIssue[],
  ) {
    super(`Unsupported video options for ${providerId} model ${model}: ${describeIssues(issues)}`);
    this.name = 'UnsupportedVideoOptionsError';
  }
}

function acceptsDuration(
  durations: VideoOptionChoices['durations'],
  value: unknown,
  allowAuto: boolean,
): boolean {
  if (typeof value !== 'number' || !Number.isInteger(value)) return false;
  if (!durations) return value > 0 || (allowAuto && value === -1);
  if ('values' in durations) return durations.values.includes(value);
  return (value >= durations.min && value <= durations.max) || !!durations.extra?.includes(value);
}

function supportedDurations(durations: VideoOptionChoices['durations']): string {
  if (!durations) return 'a positive whole number of seconds';
  if ('values' in durations) return `${durations.values.join(', ')} s`;
  // A one-value range plus extras is a list of lengths, e.g. `5, 10 s`.
  if (durations.min === durations.max) {
    return `${[durations.min, ...(durations.extra ?? [])].join(', ')} s`;
  }
  const range = `${durations.min}–${durations.max} s in whole seconds`;
  return durations.extra?.length ? `${range}, or ${durations.extra.join(', ')}` : range;
}

function isUnset(value: unknown): value is null | undefined {
  return value === undefined || value === null;
}

/**
 * The combination limits the resolved options break. Checked after the
 * defaults are filled in, so a rule also sees a value the request left unset.
 */
function ruleIssues(
  rules: readonly VideoOptionRule[],
  values: VideoOptionValues,
): VideoOptionIssue[] {
  const issues: VideoOptionIssue[] = [];
  for (const rule of rules) {
    const when = Object.entries(rule.when) as [VideoOptionField, string | number][];
    if (!when.every(([field, value]) => values[field] === value)) continue;
    const condition = when.map(([field, value]) => `${FIELD_LABELS[field]} ${value}`).join(' and ');
    for (const [field, allowed] of Object.entries(rule.allow) as [
      VideoOptionField,
      readonly (string | number)[],
    ][]) {
      if (allowed.includes(values[field])) continue;
      issues.push({
        field,
        value: values[field],
        supported: field === 'duration' ? `${allowed.join(', ')} s` : allowed.join(', '),
        when: condition,
      });
    }
  }
  return issues;
}

/**
 * Resolve options against capabilities: an unset (`undefined` or `null`)
 * field gets the default; any other value must be one the capabilities list.
 * The filled-in options must then meet the capabilities' combination rules.
 * Throws when a value or a combination is not accepted.
 */
export function resolveVideoOptions(
  capabilities: VideoCapabilities | VideoOptionChoices,
  options: VideoGenerationOptions,
  identity: { providerId: string; model: string },
): VideoGenerationOptions {
  const { resolutions, aspectRatios, durations, defaults } = capabilities;
  const issues: VideoOptionIssue[] = [];
  const raw = options as unknown as Record<VideoOptionField, unknown>;

  function checkString(field: 'resolution' | 'aspectRatio', allowed?: readonly string[]) {
    const value = raw[field];
    if (isUnset(value)) return;
    if (typeof value !== 'string' || !value.trim() || (allowed && !allowed.includes(value))) {
      issues.push({ field, value, supported: allowed?.join(', ') ?? 'a non-empty string' });
    }
  }
  checkString('resolution', resolutions);
  checkString('aspectRatio', aspectRatios);

  const duration = raw.duration;
  // A failed lookup cannot rule out the model's automatic duration.
  const allowAuto = 'source' in capabilities && capabilities.source === 'unavailable';
  if (!isUnset(duration) && !acceptsDuration(durations, duration, allowAuto)) {
    const supported = supportedDurations(durations) + (allowAuto ? ', or -1' : '');
    issues.push({ field: 'duration', value: duration, supported });
  }

  if (issues.length > 0) {
    throw new UnsupportedVideoOptionsError(identity.providerId, identity.model, issues);
  }

  const resolved = {
    ...options,
    resolution: options.resolution ?? defaults.resolution,
    aspectRatio: options.aspectRatio ?? defaults.aspectRatio,
    duration: options.duration ?? defaults.duration,
  };
  if (!('rules' in capabilities) || !capabilities.rules) return resolved;
  const broken = ruleIssues(capabilities.rules, resolved as VideoOptionValues);
  if (broken.length > 0) {
    throw new UnsupportedVideoOptionsError(identity.providerId, identity.model, broken);
  }
  return resolved;
}

export interface ValidatedVideoOptions {
  /** The options to send; prompt, stage and signal are passed through. */
  options: VideoGenerationOptions;
  source: VideoCapabilitySource;
  /** The catalog id of the matched model entry, when one matched. */
  entryId?: string;
}

/** Check the selected model, preferring its live catalog entry over static data. */
export function validateVideoOptions(
  providerId: VideoProviderId,
  model: string,
  options: VideoGenerationOptions,
  live?: VideoOptionChoices,
): ValidatedVideoOptions {
  const provider = VIDEO_PROVIDERS[providerId];
  const lookup: VideoCapabilityLookup = provider
    ? findVideoCapabilities(provider, model)
    : { source: 'legacy' };
  // Catalog spellings such as 4K correspond to the lowercase resolution in tools.
  if (live?.resolutions && typeof options.resolution === 'string') {
    options = { ...options, resolution: options.resolution.toLowerCase() as VideoResolution };
  }
  const capabilities = live ?? lookup.capabilities;
  if (capabilities) {
    return {
      options: resolveVideoOptions(capabilities, options, { providerId, model }),
      source: live?.source ?? lookup.source,
      ...(lookup.entryId ? { entryId: lookup.entryId } : {}),
    };
  }

  const fallback = provider?.unlistedModelOptions;
  if (!fallback) return { options, source: 'legacy' };
  const firstIfUnsupported = <T>(values: readonly T[], value?: T) =>
    value != null && values.includes(value) ? value : values[0];
  return {
    source: 'legacy',
    options: {
      ...options,
      resolution: firstIfUnsupported(fallback.resolutions, options.resolution),
      aspectRatio: firstIfUnsupported(fallback.aspectRatios, options.aspectRatio),
      duration: firstIfUnsupported(fallback.durations, options.duration),
    },
  };
}

/** Options as text for a server-side log line. */
export function describeVideoOptions(options: VideoGenerationOptions): string {
  const raw = options as unknown as Record<VideoOptionField, unknown>;
  const show = (value: unknown) => (isUnset(value) ? 'unset' : describeValue(value));
  return `duration=${show(raw.duration)}, aspect=${show(raw.aspectRatio)}, resolution=${show(raw.resolution)}`;
}
