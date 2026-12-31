/**
 * Contract: the option values the catalog reports for a model (what the
 * outline prompt and the agent tool describe) are exactly values the option
 * validator passes through unchanged, and the defaults it reports are what the
 * validator gives an unset field.
 */
import { describe, expect, it } from 'vitest';

import type { VideoGenerationOptions, VideoProviderId } from '@/lib/media/types';
import {
  describeVideoOptionChoice,
  validateVideoOptions,
  videoOptionChoices,
  type VideoOptionChoices,
} from '@/lib/media/video-capabilities';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';

const SEEDANCE_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'];
const SEEDANCE_DURATIONS = { min: 4, max: 15, extra: [-1] };
const SEEDANCE_DEFAULTS = { resolution: '720p', aspectRatio: 'adaptive', duration: 5 };

const EXPECTED: Array<[VideoProviderId, string, VideoOptionChoices]> = [
  [
    'seedance',
    'doubao-seedance-2-0-260128',
    {
      source: 'model',
      aspectRatios: SEEDANCE_RATIOS,
      resolutions: ['480p', '720p', '1080p', '4k'],
      durations: SEEDANCE_DURATIONS,
      defaults: SEEDANCE_DEFAULTS,
    } as VideoOptionChoices,
  ],
  [
    'seedance',
    'doubao-seedance-2.0',
    {
      source: 'alias',
      aspectRatios: SEEDANCE_RATIOS,
      resolutions: ['480p', '720p', '1080p', '4k'],
      durations: SEEDANCE_DURATIONS,
      defaults: SEEDANCE_DEFAULTS,
    } as VideoOptionChoices,
  ],
  [
    'seedance',
    'doubao-seedance-2-0-fast-260128',
    {
      source: 'model',
      aspectRatios: SEEDANCE_RATIOS,
      resolutions: ['480p', '720p'],
      durations: SEEDANCE_DURATIONS,
      defaults: SEEDANCE_DEFAULTS,
    } as VideoOptionChoices,
  ],
  [
    'seedance',
    'doubao-seedance-2-0-mini-260615',
    {
      source: 'model',
      aspectRatios: SEEDANCE_RATIOS,
      resolutions: ['480p', '720p'],
      durations: SEEDANCE_DURATIONS,
      defaults: SEEDANCE_DEFAULTS,
    } as VideoOptionChoices,
  ],
  [
    'seedance',
    'ep-abc',
    {
      source: 'provider',
      aspectRatios: SEEDANCE_RATIOS,
      resolutions: ['480p', '720p', '1080p', '4k'],
      durations: SEEDANCE_DURATIONS,
      defaults: SEEDANCE_DEFAULTS,
    } as VideoOptionChoices,
  ],
  [
    'kling',
    'kling-v2-6',
    {
      source: 'model',
      aspectRatios: ['16:9', '9:16', '1:1'],
      resolutions: ['720p', '1080p'],
      durations: { min: 5, max: 5, extra: [10] },
      defaults: { resolution: '720p', aspectRatio: '16:9', duration: 5 },
    } as VideoOptionChoices,
  ],
  [
    'minimax-video',
    'MiniMax-Hailuo-2.3',
    {
      source: 'model',
      aspectRatios: ['16:9'],
      resolutions: ['768p', '1080p'],
      durations: { min: 6, max: 6, extra: [10] },
      defaults: { resolution: '768p', aspectRatio: '16:9', duration: 6 },
    } as VideoOptionChoices,
  ],
  [
    'minimax-video',
    'T2V-01',
    {
      source: 'model',
      aspectRatios: ['16:9'],
      resolutions: ['720p'],
      durations: { min: 6, max: 6 },
      defaults: { resolution: '720p', aspectRatio: '16:9', duration: 6 },
    } as VideoOptionChoices,
  ],
  [
    'minimax-video',
    'minimax-h3',
    {
      source: 'alias',
      aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      resolutions: ['768p', '2k'],
      durations: { min: 4, max: 15 },
      defaults: { resolution: '768p', aspectRatio: '16:9', duration: 6 },
    } as VideoOptionChoices,
  ],
  [
    'grok-video',
    'grok-imagine-video',
    {
      source: 'model',
      aspectRatios: ['16:9', '1:1', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '5:2'],
      resolutions: ['480p', '720p'],
      durations: { min: 1, max: 15 },
      defaults: { resolution: '480p', aspectRatio: '16:9', duration: 6 },
    } as VideoOptionChoices,
  ],
  [
    'happyhorse',
    'happyhorse-1.0-t2v',
    {
      source: 'model',
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4', '9:21', '21:9'],
      resolutions: ['480p', '720p', '1080p'],
      durations: { min: 3, max: 15 },
      defaults: { resolution: '720p', aspectRatio: '16:9', duration: 5 },
    } as VideoOptionChoices,
  ],
  [
    'olive-video',
    'olive-video',
    {
      source: 'model',
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      resolutions: ['720p'],
      durations: { min: 4, max: 12 },
      defaults: { resolution: '720p', aspectRatio: '16:9', duration: 5 },
    } as VideoOptionChoices,
  ],
  [
    'olive-video',
    'custom-model',
    {
      source: 'provider',
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      resolutions: ['720p'],
      durations: { min: 4, max: 12 },
      defaults: { resolution: '720p', aspectRatio: '16:9', duration: 5 },
    } as VideoOptionChoices,
  ],
  ['openrouter-video', 'google/veo-3.1', { source: 'legacy', defaults: {} }],
];

/** Every catalog model of every provider, plus an id the catalog does not list. */
const MODELS = (Object.keys(VIDEO_PROVIDERS) as VideoProviderId[]).flatMap((providerId) =>
  [...VIDEO_PROVIDERS[providerId].models.map((model) => model.id), 'custom-model'].map(
    (model) => [providerId, model] as const,
  ),
);

function durationsOf(choices: VideoOptionChoices): number[] {
  const durations = choices.durations;
  if (!durations) return [];
  if ('values' in durations) return [...durations.values];
  return [durations.min, durations.max, ...(durations.extra ?? [])];
}

function validated(providerId: VideoProviderId, model: string, options: object) {
  return validateVideoOptions(providerId, model, {
    prompt: 'p',
    ...options,
  } as VideoGenerationOptions).options;
}

describe('videoOptionChoices', () => {
  it.each(EXPECTED)('reports %s %s', (providerId, model, expected) => {
    expect(videoOptionChoices(providerId, model)).toEqual(expected);
  });

  it('reports nothing for a provider the catalog does not know', () => {
    expect(videoOptionChoices('unknown' as VideoProviderId, 'm')).toEqual({
      source: 'legacy',
      defaults: {},
    });
  });

  it.each(MODELS)('lists only values %s %s passes unchanged', (providerId, model) => {
    const choices = videoOptionChoices(providerId, model);
    for (const aspectRatio of choices.aspectRatios ?? []) {
      expect(validated(providerId, model, { aspectRatio }).aspectRatio).toBe(aspectRatio);
    }
    for (const resolution of choices.resolutions ?? []) {
      expect(validated(providerId, model, { resolution }).resolution).toBe(resolution);
    }
    for (const duration of durationsOf(choices)) {
      expect(validated(providerId, model, { duration }).duration).toBe(duration);
    }
  });

  it.each(MODELS)('reports the defaults %s %s fills in', (providerId, model) => {
    const { defaults } = videoOptionChoices(providerId, model);
    const filled = validated(providerId, model, {});
    expect(filled.aspectRatio).toBe(defaults.aspectRatio);
    expect(filled.resolution).toBe(defaults.resolution);
    expect(filled.duration).toBe(defaults.duration);
  });

  // Only static providers get the course's landscape default.
  it.each(MODELS.filter(([id]) => VIDEO_PROVIDERS[id].videoCapabilities))(
    'accepts 16:9 for %s %s',
    (providerId, model) => {
      expect(videoOptionChoices(providerId, model).aspectRatios).toContain('16:9');
    },
  );
});

describe('describeVideoOptionChoice', () => {
  const seedance = videoOptionChoices('seedance', 'doubao-seedance-2-0-fast-260128');

  it('describes per-model values, with the meaning of adaptive and -1', () => {
    expect(describeVideoOptionChoice('aspectRatio', seedance)).toBe(
      '16:9, 4:3, 1:1, 3:4, 9:16, 21:9, adaptive (the model chooses)',
    );
    expect(describeVideoOptionChoice('resolution', seedance)).toBe('480p, 720p');
    expect(describeVideoOptionChoice('duration', seedance)).toBe(
      'whole seconds 4–15, or -1 (the model chooses)',
    );
    const olive = videoOptionChoices('olive-video', 'olive-video');
    expect(describeVideoOptionChoice('duration', olive)).toBe('whole seconds 4–12');
  });

  it('describes a one-value range plus extras as a list of lengths', () => {
    const lengths: VideoOptionChoices = {
      source: 'model',
      durations: { min: 5, max: 5, extra: [10] },
      defaults: { duration: 5 },
    };
    expect(describeVideoOptionChoice('duration', lengths)).toBe('5, 10 s');
    expect(describeVideoOptionChoice('duration', videoOptionChoices('kling', 'kling-v2-6'))).toBe(
      '5, 10 s',
    );
    const hailuo = videoOptionChoices('minimax-video', 'MiniMax-Hailuo-2.3');
    expect(describeVideoOptionChoice('duration', hailuo)).toBe('6, 10 s');
    const t2v = videoOptionChoices('minimax-video', 'T2V-01');
    expect(describeVideoOptionChoice('duration', t2v)).toBe('6 s');
  });

  it('describes discrete values and leaves unlisted fields out', () => {
    const choices: VideoOptionChoices = {
      source: 'model',
      aspectRatios: ['16:9', '9:16'],
      durations: { values: [4, 6, 8] },
      defaults: {},
    };
    expect(describeVideoOptionChoice('aspectRatio', choices)).toBe('16:9, 9:16');
    expect(describeVideoOptionChoice('duration', choices)).toBe('4, 6, 8 s');
    expect(describeVideoOptionChoice('resolution', choices)).toBeUndefined();
  });

  it('never names the provider or model', () => {
    for (const [providerId, model] of MODELS) {
      const choices = videoOptionChoices(providerId, model);
      for (const field of ['aspectRatio', 'resolution', 'duration'] as const) {
        const text = describeVideoOptionChoice(field, choices) ?? '';
        expect(text).not.toContain(providerId);
        expect(text.toLowerCase()).not.toContain(model.toLowerCase());
      }
    }
  });
});
