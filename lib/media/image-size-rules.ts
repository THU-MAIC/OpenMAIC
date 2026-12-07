/**
 * Per-model image size validation: the sizes an image model takes, checked
 * before any provider call.
 *
 * Every image provider declares `imageSize` in the catalog, and a model whose
 * sizes differ declares its own. A request that names only an aspect ratio is
 * given the model's documented size for that ratio; an explicit width × height
 * is sent as given when the model accepts it and rejected when it does not,
 * never adjusted.
 *
 * Browser-safe: plain data and pure functions only.
 */

import { IMAGE_PROVIDERS } from './image-providers';
import type {
  ImageAspectRatio,
  ImageGenerationOptions,
  ImageProviderConfig,
  ImageProviderId,
  ImageSizeRules,
} from './types';

/** The aspect ratios an image request may name. */
export const IMAGE_ASPECT_RATIOS: readonly ImageAspectRatio[] = ['16:9', '4:3', '1:1', '9:16'];

/** Where the rules that apply to a model came from. */
export type ImageSizeRulesSource = 'model' | 'provider';

export interface ImageSizeRulesLookup {
  source: ImageSizeRulesSource;
  rules: ImageSizeRules;
  /** The catalog id of the matched model entry (`model` only). */
  entryId?: string;
}

/** The rules for a model of a provider: its own entry's, else the provider's. */
export function findImageSizeRules(
  provider: ImageProviderConfig,
  model: string | undefined,
): ImageSizeRulesLookup {
  const entry = model ? provider.models.find((candidate) => candidate.id === model) : undefined;
  if (entry?.imageSize) return { source: 'model', rules: entry.imageSize, entryId: entry.id };
  return { source: 'provider', rules: provider.imageSize };
}

export type ImageSizeField = 'aspectRatio' | 'size';

export interface ImageSizeIssue {
  field: ImageSizeField;
  /** The value the request named. */
  value: unknown;
  /** What the model accepts for this field, as text. */
  supported: string;
}

function describeValue(value: unknown): string {
  if (typeof value === 'number') return String(value);
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

function describeIssues(issues: readonly ImageSizeIssue[]): string {
  return issues
    .map((issue) => {
      const label = issue.field === 'aspectRatio' ? 'aspect ratio ' : 'size ';
      const value =
        issue.field === 'size' && typeof issue.value === 'string'
          ? issue.value
          : describeValue(issue.value);
      return `${label}${value} is not supported (supported: ${issue.supported})`;
    })
    .join('; ');
}

/**
 * The public text for a rejected size: the requested values and what the
 * model accepts only, never the provider or model, so it can reach a response
 * body or a persisted agent event.
 */
export function formatImageSizeIssues(issues: readonly ImageSizeIssue[]): string {
  return `Unsupported image size: ${describeIssues(issues)}.`;
}

/**
 * A size a model does not take. The message names the provider and model and
 * is for server-side logs; callers answer with {@link formatImageSizeIssues}
 * instead.
 */
export class UnsupportedImageSizeError extends Error {
  constructor(
    readonly providerId: string,
    readonly model: string,
    readonly issues: readonly ImageSizeIssue[],
  ) {
    super(`Unsupported image size for ${providerId} model ${model}: ${describeIssues(issues)}`);
    this.name = 'UnsupportedImageSizeError';
  }
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

function describeRange(name: string, range: { min?: number; max?: number }): string | undefined {
  const { min, max } = range;
  if (min !== undefined && max !== undefined) {
    return `${name} ${formatCount(min)}–${formatCount(max)}`;
  }
  if (min !== undefined) return `${name} at least ${formatCount(min)}`;
  if (max !== undefined) return `${name} at most ${formatCount(max)}`;
  return undefined;
}

/** The sizes a model accepts, as text, e.g. `total pixels 921,600–8,294,400; …`. */
function describePixels(pixels: NonNullable<ImageSizeRules['pixels']>): string {
  const parts = [
    pixels.area ? describeRange('total pixels', pixels.area) : undefined,
    pixels.edge ? describeRange('each edge', pixels.edge) : undefined,
    pixels.multipleOf ? `edges a multiple of ${pixels.multipleOf}` : undefined,
    pixels.maxRatio ? `long edge at most ${pixels.maxRatio}× the short edge` : undefined,
  ].filter((part): part is string => !!part);
  return parts.length > 0
    ? `width x height in whole pixels, ${parts.join(', ')}`
    : 'width x height in whole pixels';
}

function isUnset(value: unknown): value is null | undefined {
  return value === undefined || value === null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** Whether a width × height meets every limit. */
function meetsPixels(
  width: number,
  height: number,
  pixels: NonNullable<ImageSizeRules['pixels']>,
): boolean {
  const area = width * height;
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const { area: areaRange, edge, multipleOf, maxRatio } = pixels;
  if (areaRange?.min !== undefined && area < areaRange.min) return false;
  if (areaRange?.max !== undefined && area > areaRange.max) return false;
  if (edge?.min !== undefined && short < edge.min) return false;
  if (edge?.max !== undefined && long > edge.max) return false;
  if (multipleOf && (width % multipleOf !== 0 || height % multipleOf !== 0)) return false;
  if (maxRatio !== undefined && long > short * maxRatio) return false;
  return true;
}

/**
 * Resolve the size of a request against a model's rules:
 *
 * - An explicit width or height needs both, in whole pixels, within the
 *   model's limits; it is returned unchanged, and the aspect ratio is ignored.
 *   A model that takes no pixel size rejects it.
 * - An aspect ratio alone must be one of {@link IMAGE_ASPECT_RATIOS}; it gets
 *   the model's documented size for that ratio, where there is one.
 * - Neither is returned unchanged.
 *
 * Throws when the request names a size the model does not take.
 */
export function applyImageSizeRules<T extends ImageGenerationOptions>(
  rules: ImageSizeRules,
  options: T,
  identity: { providerId: string; model: string },
): T {
  const raw = options as unknown as Record<'width' | 'height' | 'aspectRatio', unknown>;
  const { width, height, aspectRatio } = raw;

  if (!isUnset(width) || !isUnset(height)) {
    const pixels = rules.pixels;
    const show = (edge: unknown) => (isUnset(edge) ? 'unset' : describeValue(edge));
    const value = `${show(width)}x${show(height)}`;
    if (!pixels) {
      throw new UnsupportedImageSizeError(identity.providerId, identity.model, [
        {
          field: 'size',
          value,
          supported: `an aspect ratio (${IMAGE_ASPECT_RATIOS.join(', ')}), not a pixel size`,
        },
      ]);
    }
    if (
      !isPositiveInteger(width) ||
      !isPositiveInteger(height) ||
      !meetsPixels(width, height, pixels)
    ) {
      throw new UnsupportedImageSizeError(identity.providerId, identity.model, [
        { field: 'size', value, supported: describePixels(pixels) },
      ]);
    }
    return { ...options };
  }

  if (!isUnset(aspectRatio)) {
    if (!(IMAGE_ASPECT_RATIOS as readonly unknown[]).includes(aspectRatio)) {
      throw new UnsupportedImageSizeError(identity.providerId, identity.model, [
        { field: 'aspectRatio', value: aspectRatio, supported: IMAGE_ASPECT_RATIOS.join(', ') },
      ]);
    }
    const size = rules.ratioSizes?.[aspectRatio as ImageAspectRatio];
    return size ? { ...options, width: size.width, height: size.height } : { ...options };
  }

  return { ...options };
}

export interface ValidatedImageSize<T extends ImageGenerationOptions> {
  /** The options to send; everything but the size is passed through. */
  options: T;
  source: ImageSizeRulesSource;
  /** The catalog id of the matched model entry, when one matched. */
  entryId?: string;
}

/**
 * Validate an image request's size for a provider's model before the provider
 * call. The model is only looked up, never returned or rewritten; a provider
 * without a model catalog (a workflow-based one) has no model. Throws
 * {@link UnsupportedImageSizeError} for a size the model does not take.
 */
export function validateImageSize<T extends ImageGenerationOptions>(
  providerId: ImageProviderId,
  model: string | undefined,
  options: T,
): ValidatedImageSize<T> {
  const provider = IMAGE_PROVIDERS[providerId];
  if (!provider) return { options: { ...options }, source: 'provider' };
  const lookup = findImageSizeRules(provider, model);
  return {
    options: applyImageSizeRules(lookup.rules, options, { providerId, model: model ?? '' }),
    source: lookup.source,
    ...(lookup.entryId ? { entryId: lookup.entryId } : {}),
  };
}
