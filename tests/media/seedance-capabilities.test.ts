/**
 * The Seedance 2.0 family's per-model option values, as Volcengine Ark's
 * create-video-generation-task reference lists them (2026-11-27).
 */
import { describe, expect, it } from 'vitest';

import type { VideoGenerationOptions } from '@/lib/media/types';
import { UnsupportedVideoOptionsError, validateVideoOptions } from '@/lib/media/video-capabilities';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';

const STANDARD = 'doubao-seedance-2-0-260128';
const FAST = 'doubao-seedance-2-0-fast-260128';
const MINI = 'doubao-seedance-2-0-mini-260615';
const PLAN_ALIAS = 'doubao-seedance-2.0';
/** Not registered as an alias: the plan's Mini id is unconfirmed. */
const PLAN_MINI = 'doubao-seedance-2.0-mini';

const RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'] as const;
const DURATIONS = [4, 15, -1];

function options(fields: Record<string, unknown>): VideoGenerationOptions {
  return { prompt: 'p', ...fields } as unknown as VideoGenerationOptions;
}

function accepts(model: string, fields: Record<string, unknown>): VideoGenerationOptions {
  return validateVideoOptions('seedance', model, options(fields)).options;
}

function rejects(model: string, fields: Record<string, unknown>): void {
  expect(() => validateVideoOptions('seedance', model, options(fields))).toThrow(
    UnsupportedVideoOptionsError,
  );
}

const combos = (resolutions: readonly string[]) =>
  resolutions.flatMap((resolution) =>
    RATIOS.flatMap((aspectRatio) =>
      DURATIONS.map((duration) => ({ resolution, aspectRatio, duration })),
    ),
  );

describe('Seedance 2.0 family option values', () => {
  it.each(combos(['480p', '720p', '1080p', '4k']))('2.0 accepts %o', (fields) => {
    expect(accepts(STANDARD, fields)).toEqual(options(fields));
  });

  it.each(
    [FAST, MINI].flatMap((model) => combos(['480p', '720p']).map((f) => [model, f] as const)),
  )('%s accepts %o', (model, fields) => {
    expect(accepts(model, fields)).toEqual(options(fields));
  });

  it.each([STANDARD, FAST, MINI, PLAN_ALIAS, 'ep-20261201-abc'])(
    'fills unset fields of %s with 720p, adaptive and 5 s',
    (model) => {
      expect(accepts(model, {})).toEqual(
        options({ resolution: '720p', aspectRatio: 'adaptive', duration: 5 }),
      );
    },
  );

  it('gives the token-plan alias the 2.0 values, 4k included', () => {
    expect(validateVideoOptions('seedance', PLAN_ALIAS, options({ resolution: '4k' }))).toEqual({
      options: options({ resolution: '4k', aspectRatio: 'adaptive', duration: 5 }),
      source: 'alias',
      entryId: STANDARD,
    });
  });

  it.each([PLAN_MINI, 'ep-20261201-abc'])(
    'checks an unlisted id (%s) against the provider-wide values',
    (model) => {
      expect(validateVideoOptions('seedance', model, options({ resolution: '1080p' }))).toEqual({
        options: options({ resolution: '1080p', aspectRatio: 'adaptive', duration: 5 }),
        source: 'provider',
      });
    },
  );

  it.each([
    [STANDARD, { resolution: '2k' }],
    [STANDARD, { resolution: '768p' }],
    [FAST, { resolution: '768p' }],
    [FAST, { resolution: '1080p' }],
    [FAST, { resolution: '4k' }],
    [MINI, { resolution: '1080p' }],
    [MINI, { resolution: '4k' }],
    [STANDARD, { duration: 3 }],
    [STANDARD, { duration: 16 }],
    [STANDARD, { duration: 7.5 }],
    [STANDARD, { duration: 0 }],
    [STANDARD, { duration: -2 }],
    [STANDARD, { aspectRatio: '2:1' }],
    [PLAN_MINI, { resolution: '2k' }],
  ])('%s rejects %o', (model, fields) => {
    rejects(model, fields);
  });

  it.each(['3:2', '2:3', '5:2', '4:5', '5:4', '9:21'])(
    'rejects aspect ratio %s, added for Grok and HappyHorse',
    (aspectRatio) => {
      for (const model of [STANDARD, FAST, MINI]) rejects(model, { aspectRatio });
    },
  );

  it('returns no model', () => {
    const result = validateVideoOptions('seedance', PLAN_ALIAS, options({}));
    expect(result.options).not.toHaveProperty('model');
    expect(Object.keys(result).sort()).toEqual(['entryId', 'options', 'source']);
  });
});

describe('Seedance catalog invariants', () => {
  const seedance = VIDEO_PROVIDERS.seedance;
  const declared = [
    ...seedance.models.map((model) => [model.id, model.videoCapabilities] as const),
    ['provider', seedance.videoCapabilities] as const,
  ];

  it.each(declared)('%s declares values whose defaults it accepts', (_id, capabilities) => {
    expect(capabilities).toBeDefined();
    const { resolutions, aspectRatios, durations, defaults } = capabilities!;
    expect(resolutions).toContain(defaults.resolution);
    expect(aspectRatios).toContain(defaults.aspectRatio);
    expect(Number.isInteger(defaults.duration)).toBe(true);
    expect(defaults.duration).toBeGreaterThanOrEqual(durations.min);
    expect(defaults.duration).toBeLessThanOrEqual(durations.max);
  });

  it('keeps every model id and alias distinct', () => {
    const ids = seedance.models.flatMap((model) => [model.id, ...(model.aliases ?? [])]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
