/**
 * The retry model that belongs to a language model instance.
 *
 * A model resolved through a capability slot (RFC #1701) carries its slot's
 * `fallback` with it. Keyed by the instance, so every call that uses the model
 * retries on the right fallback without each call site passing it along; a
 * model with nothing attached is on the older request path.
 */
import type { LanguageModel } from 'ai';

export interface FallbackModel {
  model: LanguageModel;
  /** Canonical `provider:model`, for logs. */
  modelString: string;
  /** Known maximum output tokens of the fallback; absent for unknown models. */
  outputWindow?: number;
}

/**
 * The conservative output budget reserved for a model whose output window is
 * unknown (#2450). The agent driver already reserves this much input-side
 * space for unknown models; the fallback path reserves the same amount on the
 * wire, so a long tool-calling turn is not silently truncated at the unknown
 * model's real (smaller) limit while asking for the primary's window.
 */
export const UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS = 8_192;

/**
 * Keep a caller's smaller limit. A fallback with a known window is capped at
 * it; a fallback whose window is unknown reserves the conservative budget
 * instead of inheriting the primary's limit unchanged.
 */
export function fallbackMaxOutputTokens(
  requested: number | undefined,
  outputWindow: number | undefined,
): number {
  if (outputWindow === undefined) {
    const reserved = UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS;
    return Math.min(requested ?? reserved, reserved);
  }
  return Math.min(requested ?? outputWindow, outputWindow);
}

export type FallbackLoader = () => Promise<FallbackModel | null>;

const attached = new WeakMap<object, FallbackLoader>();

/** Record `load` as the retry model of `model`; resolves to null for none. */
export function attachModelFallback(model: LanguageModel, load: FallbackLoader): void {
  if (typeof model === 'object' && model !== null) attached.set(model, load);
}

export function attachedModelFallback(model: unknown): FallbackLoader | undefined {
  return typeof model === 'object' && model !== null ? attached.get(model) : undefined;
}

