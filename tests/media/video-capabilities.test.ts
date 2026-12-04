import { describe, expect, it } from 'vitest';

import type {
  VideoCapabilities,
  VideoGenerationOptions,
  VideoProviderConfig,
} from '@/lib/media/types';
import {
  UnsupportedVideoOptionsError,
  findVideoCapabilities,
  formatVideoOptionsIssues,
  resolveVideoOptions,
  validateVideoOptions,
} from '@/lib/media/video-capabilities';
import { normalizeVideoOptions } from '@/lib/media/video-providers';

const WIDE: VideoCapabilities = {
  resolutions: ['480p', '720p', '1080p'],
  aspectRatios: ['16:9', '9:16', 'adaptive'],
  durations: { min: 4, max: 12, extra: [-1] },
  defaults: { resolution: '720p', aspectRatio: 'adaptive', duration: 5 },
};

const NARROW: VideoCapabilities = {
  ...WIDE,
  resolutions: ['480p'],
  defaults: { ...WIDE.defaults, resolution: '480p' },
};

const PROVIDER: VideoProviderConfig = {
  id: 'seedance',
  name: 'Fixture',
  requiresApiKey: true,
  models: [
    { id: 'fixture-wide', name: 'Wide', aliases: ['fixture-wide-alias'], videoCapabilities: WIDE },
    { id: 'fixture-narrow', name: 'Narrow', videoCapabilities: NARROW },
  ],
  videoCapabilities: { ...WIDE, resolutions: ['480p', '720p'] },
};

const IDENTITY = { providerId: 'fixture-provider', model: 'fixture-model' };

function options(fields: Record<string, unknown>): VideoGenerationOptions {
  return { prompt: 'p', ...fields } as unknown as VideoGenerationOptions;
}

function rejection(run: () => unknown): UnsupportedVideoOptionsError {
  try {
    run();
  } catch (error) {
    if (error instanceof UnsupportedVideoOptionsError) return error;
    throw error;
  }
  throw new Error('expected the options to be rejected');
}

describe('video capability lookup', () => {
  it.each([
    ['fixture-wide', 'model', WIDE, 'fixture-wide'],
    ['fixture-wide-alias', 'alias', WIDE, 'fixture-wide'],
    ['fixture-narrow', 'model', NARROW, 'fixture-narrow'],
    ['ep-123', 'provider', PROVIDER.videoCapabilities, undefined],
    // Ids match exactly, as the provider matches them.
    ['FIXTURE-WIDE', 'provider', PROVIDER.videoCapabilities, undefined],
  ] as const)('finds %s through its %s', (model, source, capabilities, entryId) => {
    expect(findVideoCapabilities(PROVIDER, model)).toEqual({
      source,
      capabilities,
      ...(entryId ? { entryId } : {}),
    });
  });

  it('is legacy for a provider without capabilities', () => {
    expect(
      findVideoCapabilities({ ...PROVIDER, videoCapabilities: undefined }, 'fixture-wide'),
    ).toEqual({ source: 'legacy' });
  });
});

describe('resolving video options against capabilities', () => {
  it.each([
    ['unset', {}],
    ['null', { resolution: null, aspectRatio: null, duration: null }],
  ])('fills %s fields with the defaults', (_name, fields) => {
    expect(resolveVideoOptions(WIDE, options(fields), IDENTITY)).toEqual({
      prompt: 'p',
      resolution: '720p',
      aspectRatio: 'adaptive',
      duration: 5,
    });
  });

  it('keeps explicit supported values and passes the other fields through', () => {
    const signal = new AbortController().signal;
    const input = options({
      resolution: '1080p',
      aspectRatio: '9:16',
      duration: 12,
      stageId: 'stage-1',
      signal,
    });
    expect(resolveVideoOptions(WIDE, input, IDENTITY)).toEqual(input);
  });

  it.each([4, 12, -1])('accepts duration %s', (duration) => {
    expect(resolveVideoOptions(WIDE, options({ duration }), IDENTITY).duration).toBe(duration);
  });

  it.each([
    ['resolution', { resolution: '4k' }],
    ['resolution', { resolution: '' }],
    ['resolution', { resolution: 720 }],
    ['aspectRatio', { aspectRatio: '4:3' }],
    ['aspectRatio', { aspectRatio: '' }],
    ['duration', { duration: 3 }],
    ['duration', { duration: 13 }],
    ['duration', { duration: 4.5 }],
    ['duration', { duration: 0 }],
    ['duration', { duration: -2 }],
    ['duration', { duration: '5' }],
    ['duration', { duration: Number.NaN }],
  ])('rejects an explicit unsupported %s (%o)', (field, fields) => {
    const error = rejection(() => resolveVideoOptions(WIDE, options(fields), IDENTITY));
    expect(error.issues).toEqual([expect.objectContaining({ field })]);
  });

  it('lists every unsupported field with the supported values', () => {
    const error = rejection(() =>
      resolveVideoOptions(
        NARROW,
        options({ resolution: '1080p', aspectRatio: '4:3', duration: 20 }),
        IDENTITY,
      ),
    );
    expect(formatVideoOptionsIssues(error.issues)).toBe(
      'Unsupported video options: resolution "1080p" is not supported (supported: 480p); ' +
        'aspect ratio "4:3" is not supported (supported: 16:9, 9:16, adaptive); ' +
        'duration 20 is not supported (supported: 4–12 s in whole seconds, or -1).',
    );
  });

  describe('a set of lengths as a one-value range plus extras', () => {
    const LENGTHS: VideoCapabilities = {
      ...WIDE,
      durations: { min: 5, max: 5, extra: [10] },
    };

    it.each([5, 10])('accepts duration %s', (duration) => {
      expect(resolveVideoOptions(LENGTHS, options({ duration }), IDENTITY).duration).toBe(duration);
    });

    it.each([4, 6, 7.5, 9, 11, -1])('rejects duration %s, listing the lengths', (duration) => {
      const error = rejection(() => resolveVideoOptions(LENGTHS, options({ duration }), IDENTITY));
      expect(formatVideoOptionsIssues(error.issues)).toBe(
        `Unsupported video options: duration ${duration} is not supported (supported: 5, 10 s).`,
      );
    });
  });

  describe('combination rules', () => {
    const RULED: VideoCapabilities = {
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16'],
      durations: { min: 6, max: 6, extra: [10] },
      defaults: { resolution: '720p', aspectRatio: '16:9', duration: 6 },
      rules: [
        { when: { resolution: '1080p' }, allow: { duration: [6] } },
        { when: { aspectRatio: '9:16', duration: 10 }, allow: { resolution: ['720p'] } },
      ],
    };

    it.each([
      { resolution: '720p', aspectRatio: '16:9', duration: 6 },
      { resolution: '720p', aspectRatio: '16:9', duration: 10 },
      { resolution: '720p', aspectRatio: '9:16', duration: 10 },
      { resolution: '1080p', aspectRatio: '16:9', duration: 6 },
      { resolution: '1080p', aspectRatio: '9:16', duration: 6 },
    ])('accepts %o', (fields) => {
      expect(resolveVideoOptions(RULED, options(fields), IDENTITY)).toEqual(options(fields));
    });

    it('fills in the defaults before checking, so an unset field meets the rules', () => {
      expect(resolveVideoOptions(RULED, options({ resolution: '1080p' }), IDENTITY)).toEqual(
        options({ resolution: '1080p', aspectRatio: '16:9', duration: 6 }),
      );
      expect(resolveVideoOptions(RULED, options({ duration: 10 }), IDENTITY)).toEqual(
        options({ resolution: '720p', aspectRatio: '16:9', duration: 10 }),
      );
    });

    it('rejects a combination a rule limits, naming the limiting values', () => {
      const error = rejection(() =>
        resolveVideoOptions(RULED, options({ resolution: '1080p', duration: 10 }), IDENTITY),
      );
      expect(error.issues).toEqual([
        { field: 'duration', value: 10, supported: '6 s', when: 'resolution 1080p' },
      ]);
      expect(formatVideoOptionsIssues(error.issues)).toBe(
        'Unsupported video options: duration 10 is not supported with resolution 1080p (supported: 6 s).',
      );
      expect(error.message).toContain('fixture-provider');
      expect(formatVideoOptionsIssues(error.issues)).not.toContain('fixture');
    });

    it('applies a rule when a default supplies its condition', () => {
      const defaultsTo1080 = { ...RULED, defaults: { ...RULED.defaults, resolution: '1080p' } };
      const error = rejection(() =>
        resolveVideoOptions(
          defaultsTo1080 as VideoCapabilities,
          options({ duration: 10 }),
          IDENTITY,
        ),
      );
      expect(formatVideoOptionsIssues(error.issues)).toBe(
        'Unsupported video options: duration 10 is not supported with resolution 1080p (supported: 6 s).',
      );
    });

    it('reports every rule the options break', () => {
      const error = rejection(() =>
        resolveVideoOptions(
          RULED,
          options({ resolution: '1080p', aspectRatio: '9:16', duration: 10 }),
          IDENTITY,
        ),
      );
      expect(formatVideoOptionsIssues(error.issues)).toBe(
        'Unsupported video options: duration 10 is not supported with resolution 1080p (supported: 6 s); ' +
          'resolution "1080p" is not supported with aspect ratio 9:16 and duration 10 (supported: 720p).',
      );
    });

    it('reports a value outside its own list without checking the rules', () => {
      const error = rejection(() =>
        resolveVideoOptions(RULED, options({ resolution: '480p', duration: 10 }), IDENTITY),
      );
      expect(error.issues).toEqual([
        { field: 'resolution', value: '480p', supported: '720p, 1080p' },
      ]);
    });
  });

  it('names the provider and model only in the server-side message', () => {
    const error = rejection(() =>
      resolveVideoOptions(NARROW, options({ resolution: '1080p' }), IDENTITY),
    );
    expect(error.message).toContain('fixture-provider');
    expect(error.message).toContain('fixture-model');
    const text = formatVideoOptionsIssues(error.issues);
    expect(text).not.toContain('fixture-provider');
    expect(text).not.toContain('fixture-model');
  });
});

describe('validateVideoOptions', () => {
  it('hands a provider without capabilities to the legacy normalization first', () => {
    // Values the per-model check would reject are normalized, as before.
    const input = options({ resolution: '8k', aspectRatio: '2:1', duration: 3 });
    expect(validateVideoOptions('openrouter-video', 'google/veo-3.1', input)).toEqual({
      options: normalizeVideoOptions('openrouter-video', input),
      source: 'legacy',
    });
  });

  it('returns no model and leaves the input untouched', () => {
    const input = options({ duration: 3 });
    const result = validateVideoOptions('openrouter-video', 'google/veo-3.1', input);
    expect(Object.keys(result).sort()).toEqual(['options', 'source']);
    expect(result.options).not.toHaveProperty('model');
    expect(input).toEqual(options({ duration: 3 }));
  });
});
