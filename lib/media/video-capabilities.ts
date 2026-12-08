/**
 * Per-model video option validation: the values a video model accepts, checked
 * before any provider call.
 *
 * A provider that declares `videoCapabilities` in the catalog is validated per
 * model: an unset field gets the model's default, and a value the model does
 * not accept is rejected with the supported values rather than adjusted. A
 * provider that does not declare them keeps the legacy normalization
 * (`normalizeVideoOptions`) unchanged.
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
import { normalizeVideoOptions, VIDEO_PROVIDERS } from './video-providers';

/** Where the capabilities that apply to a model came from. */
export type VideoCapabilitySource = 'model' | 'alias' | 'provider' | 'legacy';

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

/** Whether a provider validates options per model rather than normalizing them. */
export function hasVideoCapabilities(providerId: VideoProviderId): boolean {
  return !!VIDEO_PROVIDERS[providerId]?.videoCapabilities;
}

export type VideoOptionField = 'resolution' | 'aspectRatio' | 'duration';

/**
 * The option values one model takes, in one shape for a provider that
 * declares `videoCapabilities` and for one that does not (`legacy`, read from
 * its provider-wide `supported*` lists, which the legacy normalization adjusts
 * to rather than enforces). For prompts and tool descriptions.
 */
export interface VideoOptionChoices {
  source: VideoCapabilitySource;
  /** Absent: the catalog lists no values for the field; any value passes unchanged. */
  aspectRatios?: readonly VideoAspectRatio[];
  resolutions?: readonly VideoResolution[];
  /** A range of whole seconds (plus extras), or a legacy list of seconds. */
  durations?: VideoCapabilities['durations'] | { values: readonly number[] };
  /** The value an unset field gets, where one is known. */
  defaults: { aspectRatio?: VideoAspectRatio; resolution?: VideoResolution; duration?: number };
}

function listed<T>(values: readonly T[] | undefined): readonly T[] | undefined {
  return values && values.length > 0 ? values : undefined;
}

/**
 * The option values a provider's model takes: its capabilities (by id, alias,
 * then the provider's), or for a legacy provider its `supported*` lists, whose
 * first value is what the legacy normalization gives an unset field.
 */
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
  const aspectRatios = listed(provider.supportedAspectRatios);
  const resolutions = listed(provider.supportedResolutions);
  const durations = listed(provider.supportedDurations);
  return {
    source: 'legacy',
    ...(aspectRatios ? { aspectRatios } : {}),
    ...(resolutions ? { resolutions } : {}),
    ...(durations ? { durations: { values: durations } } : {}),
    defaults: {
      ...(aspectRatios ? { aspectRatio: aspectRatios[0] } : {}),
      ...(resolutions ? { resolution: resolutions[0] } : {}),
      ...(durations ? { duration: durations[0] } : {}),
    },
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
  if ('values' in durations) return `${durations.values.join(', ')} s`;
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

function supportedDurations(durations: VideoCapabilities['durations']): string {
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
  capabilities: VideoCapabilities,
  options: VideoGenerationOptions,
  identity: { providerId: string; model: string },
): VideoGenerationOptions {
  const { resolutions, aspectRatios, durations, defaults } = capabilities;
  const issues: VideoOptionIssue[] = [];
  const raw = options as unknown as Record<VideoOptionField, unknown>;

  const resolution = raw.resolution;
  if (
    !isUnset(resolution) &&
    !(typeof resolution === 'string' && (resolutions as readonly string[]).includes(resolution))
  ) {
    issues.push({ field: 'resolution', value: resolution, supported: resolutions.join(', ') });
  }

  const aspectRatio = raw.aspectRatio;
  if (
    !isUnset(aspectRatio) &&
    !(typeof aspectRatio === 'string' && (aspectRatios as readonly string[]).includes(aspectRatio))
  ) {
    issues.push({ field: 'aspectRatio', value: aspectRatio, supported: aspectRatios.join(', ') });
  }

  const duration = raw.duration;
  if (
    !isUnset(duration) &&
    !(
      typeof duration === 'number' &&
      Number.isInteger(duration) &&
      ((duration >= durations.min && duration <= durations.max) ||
        !!durations.extra?.includes(duration))
    )
  ) {
    issues.push({ field: 'duration', value: duration, supported: supportedDurations(durations) });
  }

  if (issues.length > 0) {
    throw new UnsupportedVideoOptionsError(identity.providerId, identity.model, issues);
  }

  const resolved = {
    ...options,
    resolution: isUnset(resolution) ? defaults.resolution : options.resolution,
    aspectRatio: isUnset(aspectRatio) ? defaults.aspectRatio : options.aspectRatio,
    duration: isUnset(duration) ? defaults.duration : options.duration,
  };
  // Each field holds one of its listed values now, so the rules see real values.
  const broken = ruleIssues(capabilities.rules ?? [], resolved as VideoOptionValues);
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

/**
 * Validate video options for a provider's model before the provider call. A
 * provider without capabilities gets the legacy normalization, unchanged and
 * before any check. The model is only looked up, never returned or rewritten.
 * Throws {@link UnsupportedVideoOptionsError} for a value the model does not
 * accept.
 */
export function validateVideoOptions(
  providerId: VideoProviderId,
  model: string,
  options: VideoGenerationOptions,
): ValidatedVideoOptions {
  const provider = VIDEO_PROVIDERS[providerId];
  const lookup = provider ? findVideoCapabilities(provider, model) : { source: 'legacy' as const };
  if (!lookup.capabilities) {
    return { options: normalizeVideoOptions(providerId, options), source: 'legacy' };
  }
  return {
    options: resolveVideoOptions(lookup.capabilities, options, { providerId, model }),
    source: lookup.source,
    ...(lookup.entryId ? { entryId: lookup.entryId } : {}),
  };
}

/** Options as text for a server-side log line. */
export function describeVideoOptions(options: VideoGenerationOptions): string {
  const raw = options as unknown as Record<VideoOptionField, unknown>;
  const show = (value: unknown) => (isUnset(value) ? 'unset' : describeValue(value));
  return `duration=${show(raw.duration)}, aspect=${show(raw.aspectRatio)}, resolution=${show(raw.resolution)}`;
}
