/**
 * Contract: video providers without per-model capabilities keep the option
 * normalization they had before per-model validation existed. Values outside a
 * provider's lists are replaced with its first listed value, and a provider
 * without a resolution list passes the resolution through untouched (Kling and
 * Grok, including `4k`). These expectations were taken from
 * `normalizeVideoOptions` before any provider was migrated.
 */
import { describe, expect, it } from 'vitest';

import type { VideoGenerationOptions, VideoProviderId } from '@/lib/media/types';
import { validateVideoOptions } from '@/lib/media/video-capabilities';
import { normalizeVideoOptions, VIDEO_PROVIDERS } from '@/lib/media/video-providers';

type LegacyProviderId = Exclude<VideoProviderId, 'seedance'>;

/** Inputs as a JSON body may carry them, including values outside the option types. */
const INPUTS = {
  unset: { prompt: 'p' },
  null: { prompt: 'p', duration: null, aspectRatio: null, resolution: null },
  invalid: { prompt: 'p', duration: 3, aspectRatio: '2:1', resolution: '8k' },
  newValues: { prompt: 'p', duration: -1, aspectRatio: 'adaptive', resolution: '4k' },
  zero: { prompt: 'p', duration: 0 },
} as const;

type InputName = keyof typeof INPUTS | 'valid';

const VALID: Record<LegacyProviderId, Record<string, unknown>> = {
  kling: { prompt: 'p', duration: 10, aspectRatio: '9:16' },
  'minimax-video': { prompt: 'p', duration: 10, aspectRatio: '4:3', resolution: '1080p' },
  'grok-video': { prompt: 'p', duration: 6, aspectRatio: '1:1' },
  happyhorse: { prompt: 'p', duration: 15, aspectRatio: '3:4', resolution: '1080p' },
  'openrouter-video': { prompt: 'p', duration: 8, aspectRatio: '21:9', resolution: '720p' },
};

const EXPECTED: Record<LegacyProviderId, Record<InputName, Record<string, unknown>>> = {
  kling: {
    unset: { prompt: 'p', duration: 5, aspectRatio: '16:9' },
    null: { prompt: 'p', duration: 5, aspectRatio: '16:9', resolution: null },
    invalid: { prompt: 'p', duration: 5, aspectRatio: '16:9', resolution: '8k' },
    newValues: { prompt: 'p', duration: 5, aspectRatio: '16:9', resolution: '4k' },
    zero: { prompt: 'p', duration: 5, aspectRatio: '16:9' },
    valid: VALID.kling,
  },
  'minimax-video': {
    unset: { prompt: 'p', duration: 6, aspectRatio: '16:9', resolution: '720p' },
    null: { prompt: 'p', duration: 6, aspectRatio: '16:9', resolution: '720p' },
    invalid: { prompt: 'p', duration: 6, aspectRatio: '16:9', resolution: '720p' },
    newValues: { prompt: 'p', duration: 6, aspectRatio: '16:9', resolution: '720p' },
    zero: { prompt: 'p', duration: 6, aspectRatio: '16:9', resolution: '720p' },
    valid: VALID['minimax-video'],
  },
  'grok-video': {
    unset: { prompt: 'p', duration: 6, aspectRatio: '16:9' },
    null: { prompt: 'p', duration: 6, aspectRatio: '16:9', resolution: null },
    invalid: { prompt: 'p', duration: 6, aspectRatio: '16:9', resolution: '8k' },
    newValues: { prompt: 'p', duration: 6, aspectRatio: '16:9', resolution: '4k' },
    zero: { prompt: 'p', duration: 6, aspectRatio: '16:9' },
    valid: VALID['grok-video'],
  },
  happyhorse: {
    unset: { prompt: 'p', duration: 5, aspectRatio: '16:9', resolution: '720p' },
    null: { prompt: 'p', duration: 5, aspectRatio: '16:9', resolution: '720p' },
    invalid: { prompt: 'p', duration: 5, aspectRatio: '16:9', resolution: '720p' },
    newValues: { prompt: 'p', duration: 5, aspectRatio: '16:9', resolution: '720p' },
    zero: { prompt: 'p', duration: 5, aspectRatio: '16:9', resolution: '720p' },
    valid: VALID.happyhorse,
  },
  'openrouter-video': {
    unset: { prompt: 'p', duration: 4, aspectRatio: '16:9', resolution: '480p' },
    null: { prompt: 'p', duration: 4, aspectRatio: '16:9', resolution: '480p' },
    invalid: { prompt: 'p', duration: 4, aspectRatio: '16:9', resolution: '480p' },
    newValues: { prompt: 'p', duration: 4, aspectRatio: '16:9', resolution: '480p' },
    zero: { prompt: 'p', duration: 4, aspectRatio: '16:9', resolution: '480p' },
    valid: VALID['openrouter-video'],
  },
};

const PROVIDERS = Object.keys(EXPECTED) as LegacyProviderId[];
const INPUT_NAMES: InputName[] = [...(Object.keys(INPUTS) as (keyof typeof INPUTS)[]), 'valid'];

function inputFor(provider: LegacyProviderId, name: InputName): VideoGenerationOptions {
  const input = name === 'valid' ? VALID[provider] : INPUTS[name];
  return { ...input } as unknown as VideoGenerationOptions;
}

const CASES = PROVIDERS.flatMap((provider) => INPUT_NAMES.map((name) => [provider, name] as const));

describe('legacy video option normalization', () => {
  it.each(CASES)('normalizes %s options (%s) as before', (provider, name) => {
    expect(normalizeVideoOptions(provider, inputFor(provider, name))).toEqual(
      EXPECTED[provider][name],
    );
  });

  // What callers use: the per-model validator hands these providers to the
  // legacy normalization unchanged, for their catalog models and any other id.
  it.each(CASES)('validates %s options (%s) as before', (provider, name) => {
    for (const model of [VIDEO_PROVIDERS[provider].models[0]!.id, 'custom-model']) {
      expect(validateVideoOptions(provider, model, inputFor(provider, name))).toEqual({
        options: EXPECTED[provider][name],
        source: 'legacy',
      });
    }
  });
});
