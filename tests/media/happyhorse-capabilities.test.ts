/**
 * HappyHorse's option values, as Model Studio's API reference lists them.
 */
import { describe, expect, it } from 'vitest';

import type { VideoGenerationOptions } from '@/lib/media/types';
import { UnsupportedVideoOptionsError, validateVideoOptions } from '@/lib/media/video-capabilities';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';

const MODEL = 'happyhorse-1.0-t2v';
const CUSTOM = 'happyhorse-1.1-t2v';
const RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4', '9:21', '21:9'];

function options(fields: Record<string, unknown>): VideoGenerationOptions {
  return { prompt: 'p', ...fields } as unknown as VideoGenerationOptions;
}

function validated(model: string, fields: Record<string, unknown>) {
  return validateVideoOptions('happyhorse', model, options(fields));
}

describe('HappyHorse option values', () => {
  it.each(
    ['480p', '720p', '1080p'].flatMap((resolution) =>
      RATIOS.flatMap((aspectRatio) =>
        [3, 5, 15].map((duration) => ({ resolution, aspectRatio, duration })),
      ),
    ),
  )('accepts %o', (fields) => {
    expect(validated(MODEL, fields).options).toEqual(options(fields));
  });

  it.each([
    [MODEL, 'model'],
    [CUSTOM, 'provider'],
  ])('fills unset fields of %s with the defaults (%s values)', (model, source) => {
    // An unset resolution stays the 720p this app has always requested, not
    // HappyHorse's documented 1080P, so deployments' cost does not change unasked.
    expect(validated(model, {})).toMatchObject({
      options: options({ resolution: '720p', aspectRatio: '16:9', duration: 5 }),
      source,
    });
  });

  it('still sends an explicit 1080p', () => {
    expect(validated(MODEL, { resolution: '1080p' }).options).toEqual(
      options({ resolution: '1080p', aspectRatio: '16:9', duration: 5 }),
    );
  });

  it.each([
    { resolution: '2k' },
    { resolution: '768p' },
    { resolution: '4k' },
    { aspectRatio: 'adaptive' },
    { aspectRatio: '3:2' },
    { aspectRatio: '5:2' },
    { duration: 2 },
    { duration: 16 },
    { duration: 7.5 },
    { duration: -1 },
  ])('rejects %o', (fields) => {
    for (const model of [MODEL, CUSTOM]) {
      expect(() => validated(model, fields)).toThrow(UnsupportedVideoOptionsError);
    }
  });
});

describe('HappyHorse catalog invariants', () => {
  const happyhorse = VIDEO_PROVIDERS.happyhorse;

  it('declares the same values for its model and any other id', () => {
    expect(happyhorse.models.map((model) => model.id)).toEqual([MODEL]);
    expect(happyhorse.models[0]!.videoCapabilities).toBe(happyhorse.videoCapabilities);
  });

  it('lists its defaults', () => {
    const { resolutions, aspectRatios, durations, defaults } = happyhorse.videoCapabilities!;
    expect(resolutions).toContain(defaults.resolution);
    expect(aspectRatios).toContain(defaults.aspectRatio);
    expect(defaults.duration).toBeGreaterThanOrEqual(durations.min);
    expect(defaults.duration).toBeLessThanOrEqual(durations.max);
  });

  it('declares no legacy lists alongside its capabilities', () => {
    expect(happyhorse.supportedAspectRatios).toBeUndefined();
    expect(happyhorse.supportedDurations).toBeUndefined();
    expect(happyhorse.supportedResolutions).toBeUndefined();
    expect(happyhorse.maxDuration).toBeUndefined();
  });
});
