/**
 * Kling's per-model option values, as the legacy /v1/videos/text2video
 * reference and the capability map list them for V2.6 (2026-10-20).
 */
import { describe, expect, it } from 'vitest';

import type { VideoGenerationOptions } from '@/lib/media/types';
import { UnsupportedVideoOptionsError, validateVideoOptions } from '@/lib/media/video-capabilities';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';

const V2_6 = 'kling-v2-6';
/** Listed without values of its own: checked against the provider-wide ones. */
const V1_6 = 'kling-v1-6';
const CUSTOM = 'kling-custom';

function options(fields: Record<string, unknown>): VideoGenerationOptions {
  return { prompt: 'p', ...fields } as unknown as VideoGenerationOptions;
}

function validated(model: string, fields: Record<string, unknown>) {
  return validateVideoOptions('kling', model, options(fields));
}

const COMBOS = ['720p', '1080p'].flatMap((resolution) =>
  ['16:9', '9:16', '1:1'].flatMap((aspectRatio) =>
    [5, 10].map((duration) => ({ resolution, aspectRatio, duration })),
  ),
);

describe('Kling option values', () => {
  it.each(COMBOS)('V2.6 accepts %o', (fields) => {
    expect(validated(V2_6, fields).options).toEqual(options(fields));
  });

  it.each([
    [V2_6, 'model'],
    [V1_6, 'provider'],
    [CUSTOM, 'provider'],
  ])('fills unset fields of %s with 720p, 16:9 and 5 s (%s values)', (model, source) => {
    expect(validated(model, {})).toMatchObject({
      options: options({ resolution: '720p', aspectRatio: '16:9', duration: 5 }),
      source,
    });
  });

  it.each([
    { resolution: '480p' },
    { resolution: '4k' },
    { resolution: '768p' },
    { resolution: '2k' },
    { aspectRatio: '4:3' },
    { aspectRatio: '21:9' },
    { aspectRatio: 'adaptive' },
    // Added for Grok and HappyHorse.
    ...['3:2', '2:3', '5:2', '4:5', '5:4', '9:21'].map((aspectRatio) => ({ aspectRatio })),
    { duration: 6 },
    { duration: 15 },
    { duration: 7.5 },
    { duration: 0 },
    { duration: -1 },
  ])('rejects %o', (fields) => {
    for (const model of [V2_6, V1_6, CUSTOM]) {
      expect(() => validated(model, fields)).toThrow(UnsupportedVideoOptionsError);
    }
  });
});

describe('Kling catalog invariants', () => {
  const kling = VIDEO_PROVIDERS.kling;
  const declared = [
    ...kling.models.flatMap((model) =>
      model.videoCapabilities ? [[model.id, model.videoCapabilities] as const] : [],
    ),
    ['provider', kling.videoCapabilities] as const,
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

  it('declares no legacy lists alongside its capabilities', () => {
    expect(kling.supportedAspectRatios).toBeUndefined();
    expect(kling.supportedDurations).toBeUndefined();
    expect(kling.supportedResolutions).toBeUndefined();
  });
});
