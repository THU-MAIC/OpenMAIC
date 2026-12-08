/**
 * Grok Imagine Video's option values, as the REST reference and the video
 * generation guide list them.
 */
import { describe, expect, it } from 'vitest';

import type { VideoGenerationOptions } from '@/lib/media/types';
import { UnsupportedVideoOptionsError, validateVideoOptions } from '@/lib/media/video-capabilities';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';

const MODEL = 'grok-imagine-video';
const CUSTOM = 'grok-imagine-video-1.5';
const RATIOS = ['16:9', '1:1', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '5:2'];

function options(fields: Record<string, unknown>): VideoGenerationOptions {
  return { prompt: 'p', ...fields } as unknown as VideoGenerationOptions;
}

function validated(model: string, fields: Record<string, unknown>) {
  return validateVideoOptions('grok-video', model, options(fields));
}

describe('Grok option values', () => {
  it.each(
    ['480p', '720p'].flatMap((resolution) =>
      RATIOS.flatMap((aspectRatio) =>
        [1, 8, 15].map((duration) => ({ resolution, aspectRatio, duration })),
      ),
    ),
  )('accepts %o', (fields) => {
    expect(validated(MODEL, fields).options).toEqual(options(fields));
  });

  it.each([
    [MODEL, 'model'],
    [CUSTOM, 'provider'],
  ])('fills unset fields of %s with the defaults (%s values)', (model, source) => {
    // An unset duration stays the 6 s this app has always requested, not
    // Grok's documented 8 s, so deployments' cost does not change unasked.
    expect(validated(model, {})).toMatchObject({
      options: options({ resolution: '480p', aspectRatio: '16:9', duration: 6 }),
      source,
    });
  });

  it('still sends an explicit 8 s', () => {
    expect(validated(MODEL, { duration: 8 }).options).toEqual(
      options({ resolution: '480p', aspectRatio: '16:9', duration: 8 }),
    );
  });

  it.each([
    { resolution: '1080p' },
    { resolution: '768p' },
    { resolution: '4k' },
    { aspectRatio: 'adaptive' },
    { aspectRatio: '4:5' },
    { aspectRatio: '9:21' },
    { duration: 0 },
    { duration: 16 },
    { duration: 7.5 },
    { duration: -1 },
  ])('rejects %o', (fields) => {
    for (const model of [MODEL, CUSTOM]) {
      expect(() => validated(model, fields)).toThrow(UnsupportedVideoOptionsError);
    }
  });
});

describe('Grok catalog invariants', () => {
  const grok = VIDEO_PROVIDERS['grok-video'];

  it('declares the same values for its model and any other id', () => {
    expect(grok.models.map((model) => model.id)).toEqual([MODEL]);
    expect(grok.models[0]!.videoCapabilities).toBe(grok.videoCapabilities);
  });

  it('lists its defaults', () => {
    const { resolutions, aspectRatios, durations, defaults } = grok.videoCapabilities!;
    expect(resolutions).toContain(defaults.resolution);
    expect(aspectRatios).toContain(defaults.aspectRatio);
    expect(defaults.duration).toBeGreaterThanOrEqual(durations.min);
    expect(defaults.duration).toBeLessThanOrEqual(durations.max);
  });

  it('declares no legacy lists alongside its capabilities', () => {
    expect(grok.supportedAspectRatios).toBeUndefined();
    expect(grok.supportedDurations).toBeUndefined();
    expect(grok.supportedResolutions).toBeUndefined();
    expect(grok.maxDuration).toBeUndefined();
  });
});
