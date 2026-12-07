/**
 * Contract: video providers without per-model capabilities keep the option
 * normalization they had before per-model validation existed. Values outside a
 * provider's lists are replaced with its first listed value, and a provider
 * without a resolution list passes the resolution through untouched (Grok,
 * including `4k`). These expectations were taken from
 * `normalizeVideoOptions` before any provider was migrated.
 */
import { describe, expect, it } from 'vitest';

import type { VideoGenerationOptions, VideoProviderId } from '@/lib/media/types';
import { validateVideoOptions } from '@/lib/media/video-capabilities';
import { normalizeVideoOptions, VIDEO_PROVIDERS } from '@/lib/media/video-providers';

type LegacyProviderId = Exclude<VideoProviderId, 'seedance' | 'kling' | 'minimax-video'>;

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
  'grok-video': { prompt: 'p', duration: 6, aspectRatio: '1:1' },
  happyhorse: { prompt: 'p', duration: 15, aspectRatio: '3:4', resolution: '1080p' },
  'openrouter-video': { prompt: 'p', duration: 8, aspectRatio: '21:9', resolution: '720p' },
};

const EXPECTED: Record<LegacyProviderId, Record<InputName, Record<string, unknown>>> = {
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

// `768p` and `2k` joined the resolution values for MiniMax; the legacy
// providers treat them as any other value outside their lists.
const ADDED_RESOLUTIONS: Array<[LegacyProviderId, string, string]> = [
  ['grok-video', '768p', '768p'],
  ['grok-video', '2k', '2k'],
  ['happyhorse', '768p', '720p'],
  ['happyhorse', '2k', '720p'],
  ['openrouter-video', '768p', '480p'],
  ['openrouter-video', '2k', '480p'],
];

// Six aspect ratios joined the values for Grok and HappyHorse; until each is
// migrated, the legacy providers replace them like any other value outside
// their lists.
const ADDED_RATIOS = ['3:2', '2:3', '5:2', '4:5', '5:4', '9:21'].flatMap((ratio) =>
  PROVIDERS.map((provider) => [provider, ratio, '16:9'] as [LegacyProviderId, string, string]),
);

describe('legacy video option normalization', () => {
  it.each(ADDED_RATIOS)('normalizes %s aspect ratio %s to %s', (provider, input, expected) => {
    const options = { prompt: 'p', aspectRatio: input } as unknown as VideoGenerationOptions;
    expect(normalizeVideoOptions(provider, options).aspectRatio).toBe(expected);
  });

  it.each(ADDED_RESOLUTIONS)('normalizes %s resolution %s to %s', (provider, input, expected) => {
    const options = { prompt: 'p', resolution: input } as unknown as VideoGenerationOptions;
    expect(normalizeVideoOptions(provider, options).resolution).toBe(expected);
  });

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
