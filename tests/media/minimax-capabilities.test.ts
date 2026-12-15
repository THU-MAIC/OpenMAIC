/**
 * MiniMax's per-model option values, as its v1 text-to-video and v2 (H3)
 * references list them.
 */
import { describe, expect, it } from 'vitest';

import type { VideoCapabilities, VideoGenerationOptions } from '@/lib/media/types';
import {
  formatVideoOptionsIssues,
  UnsupportedVideoOptionsError,
  validateVideoOptions,
} from '@/lib/media/video-capabilities';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';

const HAILUO = ['MiniMax-Hailuo-2.3', 'MiniMax-Hailuo-02'];
const T2V = ['T2V-01', 'T2V-01-Director'];
const H3 = 'MiniMax-H3';
const H3_MAX = 'MiniMax-H3-Max';
const H3_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];

function options(fields: Record<string, unknown>): VideoGenerationOptions {
  return { prompt: 'p', ...fields } as unknown as VideoGenerationOptions;
}

function validated(model: string, fields: Record<string, unknown>) {
  return validateVideoOptions('minimax-video', model, options(fields));
}

function rejectionText(model: string, fields: Record<string, unknown>): string {
  try {
    validated(model, fields);
  } catch (error) {
    if (error instanceof UnsupportedVideoOptionsError)
      return formatVideoOptionsIssues(error.issues);
    throw error;
  }
  throw new Error('expected the options to be rejected');
}

function combos(resolutions: string[], ratios: string[], durations: number[]) {
  return resolutions.flatMap((resolution) =>
    ratios.flatMap((aspectRatio) =>
      durations.map((duration) => ({ resolution, aspectRatio, duration })),
    ),
  );
}

describe('MiniMax option values', () => {
  const HAILUO_COMBOS = [
    { resolution: '768p', aspectRatio: '16:9', duration: 6 },
    { resolution: '768p', aspectRatio: '16:9', duration: 10 },
    { resolution: '1080p', aspectRatio: '16:9', duration: 6 },
  ];

  it.each(HAILUO.flatMap((model) => HAILUO_COMBOS.map((fields) => [model, fields] as const)))(
    '%s accepts %o',
    (model, fields) => {
      expect(validated(model, fields).options).toEqual(options(fields));
    },
  );

  it.each(T2V)('%s accepts 720p, 16:9 and 6 s', (model) => {
    const fields = { resolution: '720p', aspectRatio: '16:9', duration: 6 };
    expect(validated(model, fields).options).toEqual(options(fields));
  });

  it.each(combos(['768p', '2k'], H3_RATIOS, [4, 6, 15]))('H3 accepts %o', (fields) => {
    expect(validated(H3, fields).options).toEqual(options(fields));
  });

  it.each(combos(['480p', '768p'], H3_RATIOS, [5, 6, 15]))('H3 Max accepts %o', (fields) => {
    expect(validated(H3_MAX, fields).options).toEqual(options(fields));
  });

  it.each([
    [HAILUO[0], { resolution: '768p', aspectRatio: '16:9', duration: 6 }, 'model'],
    [HAILUO[1], { resolution: '768p', aspectRatio: '16:9', duration: 6 }, 'model'],
    [T2V[0], { resolution: '720p', aspectRatio: '16:9', duration: 6 }, 'model'],
    [T2V[1], { resolution: '720p', aspectRatio: '16:9', duration: 6 }, 'model'],
    [H3, { resolution: '768p', aspectRatio: '16:9', duration: 6 }, 'model'],
    ['minimax-h3', { resolution: '768p', aspectRatio: '16:9', duration: 6 }, 'alias'],
    [H3_MAX, { resolution: '768p', aspectRatio: '16:9', duration: 6 }, 'model'],
    ['minimax-h3-max', { resolution: '768p', aspectRatio: '16:9', duration: 6 }, 'alias'],
    ['MiniMax-custom', { resolution: '768p', aspectRatio: '16:9', duration: 6 }, 'provider'],
  ])('fills unset fields of %s with %o (%s values)', (model, filled, source) => {
    expect(validated(model, {})).toMatchObject({ options: options(filled), source });
  });

  it('gives the gateway ids the H3 values', () => {
    expect(validated('minimax-h3', { resolution: '2k', duration: 15 })).toEqual({
      options: options({ resolution: '2k', aspectRatio: '16:9', duration: 15 }),
      source: 'alias',
      entryId: H3,
    });
    expect(validated('minimax-h3-max', { resolution: '480p' })).toMatchObject({
      entryId: H3_MAX,
    });
  });

  it.each([
    [HAILUO[0], { resolution: '720p' }],
    [HAILUO[0], { resolution: '2k' }],
    [HAILUO[1], { aspectRatio: '4:3' }],
    [HAILUO[1], { aspectRatio: '9:16' }],
    [HAILUO[0], { duration: 8 }],
    [T2V[0], { resolution: '1080p' }],
    [T2V[0], { resolution: '768p' }],
    [T2V[1], { duration: 10 }],
    [H3, { resolution: '1080p' }],
    [H3, { resolution: '480p' }],
    [H3, { aspectRatio: 'adaptive' }],
    [H3, { duration: 3 }],
    [H3, { duration: 16 }],
    [H3, { duration: 7.5 }],
    [H3_MAX, { resolution: '2k' }],
    [H3_MAX, { duration: 4 }],
    ['MiniMax-custom', { aspectRatio: '9:16' }],
  ])('%s rejects %o', (model, fields) => {
    expect(() => validated(model, fields)).toThrow(UnsupportedVideoOptionsError);
  });

  it.each(['3:2', '2:3', '5:2', '4:5', '5:4', '9:21'])(
    'rejects aspect ratio %s, added for Grok and HappyHorse',
    (aspectRatio) => {
      for (const model of [HAILUO[0], T2V[0], H3, H3_MAX]) {
        expect(() => validated(model, { aspectRatio })).toThrow(UnsupportedVideoOptionsError);
      }
    },
  );

  it.each(HAILUO)('%s rejects 1080p at 10 s as a combination', (model) => {
    expect(rejectionText(model, { resolution: '1080p', duration: 10 })).toBe(
      'Unsupported video options: duration 10 is not supported with resolution 1080p (supported: 6 s).',
    );
  });
});

describe('MiniMax catalog invariants', () => {
  const minimax = VIDEO_PROVIDERS['minimax-video'];
  const declared = [
    ...minimax.models.map((model) => [model.id, model.videoCapabilities] as const),
    ['provider', minimax.videoCapabilities] as const,
  ];

  function durationsOf({ durations }: VideoCapabilities): number[] {
    const range = Array.from(
      { length: durations.max - durations.min + 1 },
      (_, i) => durations.min + i,
    );
    return [...range, ...(durations.extra ?? [])];
  }

  it.each(declared)('%s declares values whose defaults it accepts', (_id, capabilities) => {
    expect(capabilities).toBeDefined();
    const { resolutions, aspectRatios, durations, defaults } = capabilities!;
    expect(resolutions).toContain(defaults.resolution);
    expect(aspectRatios).toContain(defaults.aspectRatio);
    expect(Number.isInteger(defaults.duration)).toBe(true);
    expect(defaults.duration).toBeGreaterThanOrEqual(durations.min);
    expect(defaults.duration).toBeLessThanOrEqual(durations.max);
  });

  it.each(declared)('%s lists the values its rules name', (_id, capabilities) => {
    for (const rule of capabilities!.rules ?? []) {
      for (const part of [rule.when, rule.allow]) {
        for (const value of [part.resolution ?? []].flat()) {
          expect(capabilities!.resolutions).toContain(value);
        }
        for (const value of [part.aspectRatio ?? []].flat()) {
          expect(capabilities!.aspectRatios).toContain(value);
        }
        for (const value of [part.duration ?? []].flat()) {
          expect(durationsOf(capabilities!)).toContain(value);
        }
      }
    }
  });

  // This holds for the one rule declared here (Hailuo's), so no request is
  // refused for a value it left unset. A rule added later must be checked
  // against the defaults on its own: this covers one field set at a time only.
  it.each(declared)('%s takes any one listed value with the other defaults', (id, capabilities) => {
    const { resolutions, aspectRatios } = capabilities!;
    const model = id === 'provider' ? 'MiniMax-custom' : id;
    const singles = [
      ...resolutions.map((resolution) => ({ resolution })),
      ...aspectRatios.map((aspectRatio) => ({ aspectRatio })),
      ...durationsOf(capabilities!).map((duration) => ({ duration })),
    ];
    for (const fields of singles) {
      expect(() => validated(model, fields)).not.toThrow();
    }
  });

  it('keeps every model id and alias distinct', () => {
    const ids = minimax.models.flatMap((model) => [model.id, ...(model.aliases ?? [])]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps Hailuo 2.3 first, the model a slot without one uses', () => {
    expect(minimax.models[0]!.id).toBe('MiniMax-Hailuo-2.3');
  });

  it('declares no legacy lists alongside its capabilities', () => {
    expect(minimax.supportedAspectRatios).toBeUndefined();
    expect(minimax.supportedDurations).toBeUndefined();
    expect(minimax.supportedResolutions).toBeUndefined();
  });
});
