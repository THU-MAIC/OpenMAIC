/**
 * The size rules of every catalog image model, against the numbers each
 * provider's documentation gives (2026-12-07). Expected values are written out
 * here rather than read from the catalog, so a catalog edit that drifts from
 * the documentation fails.
 */
import { describe, expect, it } from 'vitest';

import { IMAGE_PROVIDERS } from '@/lib/media/image-providers';
import {
  formatImageSizeIssues,
  UnsupportedImageSizeError,
  validateImageSize,
} from '@/lib/media/image-size-rules';
import type { ImageGenerationOptions, ImageProviderId } from '@/lib/media/types';

type Size = readonly [number, number];
type Ratios = Record<'16:9' | '4:3' | '1:1' | '9:16', Size>;

interface Expected {
  /** The size each ratio gets, or `null` when the model is sent the ratio alone. */
  ratioSizes: Ratios | null;
  /** Explicit sizes the documentation allows (empty: the model takes no pixel size). */
  accepts: readonly Size[];
  /** Explicit sizes the documentation does not allow. */
  rejects: readonly Size[];
}

const SEEDREAM_5_2K: Ratios = {
  '16:9': [2816, 1584],
  '4:3': [2368, 1776],
  '1:1': [2048, 2048],
  '9:16': [1584, 2816],
};
const QWEN_2: Ratios = {
  '16:9': [2688, 1536],
  '4:3': [2368, 1728],
  '1:1': [2048, 2048],
  '9:16': [1536, 2688],
};
const GPT_IMAGE_2: Expected = {
  ratioSizes: {
    '16:9': [1536, 864],
    '4:3': [1536, 1152],
    '1:1': [1024, 1024],
    '9:16': [864, 1536],
  },
  // Edges multiples of 16, long edge <= 3840, long/short <= 3, area 655,360-8,294,400.
  accepts: [
    [1536, 864],
    [1024, 1024],
    [2048, 1152],
    [3840, 1280],
    [2160, 3840],
    [1024, 640],
  ],
  rejects: [
    [1024, 576],
    [1024, 1820],
    [3856, 1280],
    [3840, 1264],
    [3840, 2176],
    [1000, 1000],
  ],
};
const QWEN_2_0: Expected = {
  ratioSizes: QWEN_2,
  // Area 512*512-2048*2048; no aspect-ratio limit documented.
  accepts: [
    [512, 512],
    [2048, 2048],
    [2688, 1536],
    [1024, 576],
    [4104, 512],
  ],
  rejects: [
    [511, 512],
    [2049, 2048],
  ],
};
const NANO_BANANA_3: Expected = {
  ratioSizes: { '16:9': [1376, 768], '4:3': [1200, 896], '1:1': [1024, 1024], '9:16': [768, 1376] },
  accepts: [],
  rejects: [[1024, 1024]],
};
const MINIMAX: Expected = {
  ratioSizes: { '16:9': [1280, 720], '4:3': [1152, 864], '1:1': [1024, 1024], '9:16': [720, 1280] },
  accepts: [],
  rejects: [[1280, 720]],
};
const COGVIEW: Expected = {
  ratioSizes: { '16:9': [1344, 768], '4:3': [1152, 864], '1:1': [1024, 1024], '9:16': [768, 1344] },
  // Edges 512-2048, multiples of 16, area <= 2^21.
  accepts: [
    [1024, 576],
    [1280, 720],
    [2048, 1024],
    [512, 512],
    [1440, 720],
  ],
  rejects: [
    [2048, 1040],
    [1000, 1000],
    [496, 1024],
    [2064, 512],
  ],
};

const EXPECTED: Record<ImageProviderId, Record<string, Expected>> = {
  seedream: {
    'doubao-seedream-5-5-261028': {
      ratioSizes: SEEDREAM_5_2K,
      // Area 921,600-8,294,400, ratio 1/16-16.
      accepts: [
        [1280, 720],
        [2880, 2880],
        [3840, 2160],
        [4096, 256],
      ],
      rejects: [
        [1279, 720],
        [2881, 2880],
        [4112, 256],
        [1024, 576],
      ],
    },
    'doubao-seedream-4-0-260415': {
      ratioSizes: {
        '16:9': [2848, 1600],
        '4:3': [2304, 1728],
        '1:1': [2048, 2048],
        '9:16': [1600, 2848],
      },
      // Area 921,600-16,777,216, ratio 1/16-16.
      accepts: [
        [1280, 720],
        [4096, 4096],
        [5504, 3040],
        [1600, 600],
      ],
      rejects: [
        [800, 800],
        [4097, 4096],
        [4112, 256],
      ],
    },
  },
  'openai-image': { 'gpt-image-2': GPT_IMAGE_2, 'gpt-image-2-2026-04-21': GPT_IMAGE_2 },
  'qwen-image': {
    'qwen-image-3.0': {
      ratioSizes: QWEN_2,
      // Area 512*512-2048*2048, ratio 1:8-8:1.
      accepts: [
        [512, 512],
        [2048, 2048],
        [4096, 512],
      ],
      rejects: [
        [511, 512],
        [2049, 2048],
        [4104, 512],
      ],
    },
    'qwen-image-2.0-pro': QWEN_2_0,
    'qwen-image-2.0-pro-2026-03-03': QWEN_2_0,
    'qwen-image-2.0': QWEN_2_0,
    'qwen-image-2.0-2026-03-03': QWEN_2_0,
    'z-image-turbo': {
      ratioSizes: {
        '16:9': [1536, 864],
        '4:3': [1472, 1104],
        '1:1': [1280, 1280],
        '9:16': [864, 1536],
      },
      accepts: [
        [1024, 1536],
        [512, 512],
        [2048, 2048],
      ],
      rejects: [
        [511, 512],
        [2049, 2048],
      ],
    },
  },
  'nano-banana': {
    'gemini-nano-banana-2.1': NANO_BANANA_3,
    'gemini-3-pro-image': NANO_BANANA_3,
    'gemini-2.5-flash-image': {
      ratioSizes: {
        '16:9': [1344, 768],
        '4:3': [1184, 864],
        '1:1': [1024, 1024],
        '9:16': [768, 1344],
      },
      accepts: [],
      rejects: [[1024, 1024]],
    },
  },
  'minimax-image': { 'image-01': MINIMAX, 'image-01-live': MINIMAX },
  'grok-image': {
    'grok-imagine-image': { ratioSizes: null, accepts: [], rejects: [[1024, 1024]] },
  },
  'glm-image': { 'cogview-3-flash': COGVIEW, 'cogview-4': COGVIEW },
  // Meshy is sent the ratio and reports no pixel size, like Grok.
  'meshy-image': {
    'nano-banana-2': { ratioSizes: null, accepts: [], rejects: [[1024, 1024]] },
    'nano-banana-2-lite': { ratioSizes: null, accepts: [], rejects: [[1024, 1024]] },
    'nano-banana-pro': { ratioSizes: null, accepts: [], rejects: [[1024, 1024]] },
    'gpt-image-2': { ratioSizes: null, accepts: [], rejects: [[1024, 1024]] },
  },
  'comfyui-image': {
    // No catalog models: every workflow gets the provider's rules.
    '': {
      ratioSizes: {
        '16:9': [1920, 1080],
        '4:3': [1920, 1440],
        '1:1': [1920, 1920],
        '9:16': [1080, 1920],
      },
      accepts: [
        [1920, 1920],
        [16, 16],
        [1000, 1000],
      ],
      rejects: [
        [1921, 1080],
        [1080, 1921],
      ],
    },
  },
  lemonade: {
    ...Object.fromEntries(
      ['Qwen-Image-GGUF', 'SD-Turbo'].map((model) => [
        model,
        {
          ratioSizes: {
            '16:9': [1024, 576],
            '4:3': [1024, 768],
            '1:1': [1024, 1024],
            '9:16': [576, 1024],
          },
          // No documented limit: any whole-pixel size is sent as given.
          accepts: [
            [1536, 1536],
            [1024, 1820],
            [256, 256],
          ],
          rejects: [],
        } satisfies Expected,
      ]),
    ),
  },
  'openrouter-image': Object.fromEntries(
    ['google/gemini-3-pro-image', 'openai/gpt-image-2', 'bytedance-seed/seedream-5-0-pro'].map(
      (model) => [
        model,
        { ratioSizes: null, accepts: [], rejects: [[1024, 1024]] } satisfies Expected,
      ],
    ),
  ),
};

const RATIOS = ['16:9', '4:3', '1:1', '9:16'] as const;

function sized(fields: Record<string, unknown>): ImageGenerationOptions {
  return { prompt: 'p', ...fields } as unknown as ImageGenerationOptions;
}

function validate(providerId: ImageProviderId, model: string, fields: Record<string, unknown>) {
  return validateImageSize(providerId, model || undefined, sized(fields)).options;
}

const cases = Object.entries(EXPECTED).flatMap(([providerId, models]) =>
  Object.entries(models).map(([model, expected]) => ({
    providerId: providerId as ImageProviderId,
    model,
    expected,
  })),
);

describe('image size rules per catalog model', () => {
  it('cover every catalog model, and nothing else', () => {
    const catalog = Object.values(IMAGE_PROVIDERS).flatMap((provider) =>
      provider.models.length > 0
        ? provider.models.map((model) => `${provider.id}/${model.id}`)
        : [`${provider.id}/`],
    );
    expect(cases.map(({ providerId, model }) => `${providerId}/${model}`).sort()).toEqual(
      catalog.sort(),
    );
  });

  describe.each(cases)('$providerId $model', ({ providerId, model, expected }) => {
    it.each(RATIOS)('gives %s its documented size', (aspectRatio) => {
      const size = expected.ratioSizes?.[aspectRatio];
      expect(validate(providerId, model, { aspectRatio })).toEqual(
        sized(size ? { aspectRatio, width: size[0], height: size[1] } : { aspectRatio }),
      );
    });

    it.each(expected.accepts.map((size) => [...size]))(
      'sends an explicit %ix%i as given',
      (width, height) => {
        expect(validate(providerId, model, { width, height, aspectRatio: '16:9' })).toEqual(
          sized({ width, height, aspectRatio: '16:9' }),
        );
      },
    );

    it.each(expected.rejects.map((size) => [...size]))(
      'rejects an explicit %ix%i',
      (width, height) => {
        expect(() => validate(providerId, model, { width, height })).toThrow(
          UnsupportedImageSizeError,
        );
      },
    );

    it('leaves a request with neither a ratio nor a size unchanged', () => {
      expect(validate(providerId, model, {})).toEqual(sized({}));
    });
  });
});

describe('image size rules for ids the catalog does not list', () => {
  it('holds a token plan Seedream id to the limits every current Seedream model meets', () => {
    // Seedream 5.0 Pro's maximum area is 4,624,220.
    expect(validate('seedream', 'doubao-seedream-5.0-pro', { aspectRatio: '16:9' })).toEqual(
      sized({ aspectRatio: '16:9', width: 2816, height: 1584 }),
    );
    expect(() =>
      validate('seedream', 'doubao-seedream-5.0-pro', { width: 2880, height: 2880 }),
    ).toThrow(UnsupportedImageSizeError);
    // Seedream 5.5's own entry allows it.
    expect(
      validate('seedream', 'doubao-seedream-5-5-261028', { width: 2880, height: 2880 }),
    ).toEqual(sized({ width: 2880, height: 2880 }));
  });

  it('gives another GPT Image id the GPT Image 2 limits', () => {
    expect(validate('openai-image', 'gpt-image-2.6-flare', { aspectRatio: '9:16' })).toEqual(
      sized({ aspectRatio: '9:16', width: 864, height: 1536 }),
    );
    expect(() =>
      validate('openai-image', 'gpt-image-2.6-flare', { width: 1024, height: 576 }),
    ).toThrow(UnsupportedImageSizeError);
  });

  it('gives another Qwen id the Qwen Image 3.0 ratio limit', () => {
    expect(() =>
      validate('qwen-image', 'qwen-image-3.0-pro', { width: 4104, height: 512 }),
    ).toThrow(UnsupportedImageSizeError);
  });
});

describe('image size requests', () => {
  it('passes the size each adapter falls back to when a request names none', () => {
    // An adapter that sends a pixel size by default sends one its models take.
    const fallbacks: Array<[ImageProviderId, string, number, number]> = [
      ['openai-image', 'gpt-image-2', 1024, 1024],
      ...['qwen-image-3.0', 'qwen-image-2.0-pro', 'qwen-image-2.0', 'z-image-turbo'].map(
        (model) => ['qwen-image', model, 1024, 576] as [ImageProviderId, string, number, number],
      ),
      ['glm-image', 'cogview-4', 1024, 1024],
      ['lemonade', 'SD-Turbo', 1024, 1024],
    ];
    for (const [providerId, model, width, height] of fallbacks) {
      expect(validate(providerId, model, { width, height })).toEqual(sized({ width, height }));
    }
  });

  it.each([
    [{ width: 1280 }],
    [{ height: 720 }],
    [{ width: 1280.5, height: 720 }],
    [{ width: -1280, height: 720 }],
    [{ width: '1280', height: 720 }],
  ])('rejects an incomplete or non-integer size %o', (fields) => {
    expect(() => validate('glm-image', 'cogview-4', fields)).toThrow(UnsupportedImageSizeError);
  });

  it('rejects an aspect ratio outside the four a request may name', () => {
    expect(() => validate('qwen-image', 'qwen-image-3.0', { aspectRatio: '3:2' })).toThrow(
      UnsupportedImageSizeError,
    );
  });

  it('keeps the provider and model out of the public message', () => {
    try {
      validate('seedream', 'doubao-seedream-5-5-261028', { width: 1024, height: 576 });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(UnsupportedImageSizeError);
      const issues = (error as UnsupportedImageSizeError).issues;
      const text = formatImageSizeIssues(issues);
      expect(text).toBe(
        'Unsupported image size: size 1024x576 is not supported (supported: width x height in whole pixels, total pixels 921,600–8,294,400, long edge at most 16× the short edge).',
      );
      expect(text).not.toMatch(/seedream|doubao/i);
      // The server-side message names them.
      expect((error as Error).message).toContain('seedream model doubao-seedream-5-5-261028');
    }
  });

  it('says a ratio-only model takes an aspect ratio, not a pixel size', () => {
    try {
      validate('nano-banana', 'gemini-3-pro-image', { width: 1024, height: 1024 });
      expect.unreachable();
    } catch (error) {
      expect(formatImageSizeIssues((error as UnsupportedImageSizeError).issues)).toBe(
        'Unsupported image size: size 1024x1024 is not supported (supported: an aspect ratio (16:9, 4:3, 1:1, 9:16), not a pixel size).',
      );
    }
  });

  it('gives every documented ratio size within its own model limits', () => {
    for (const provider of Object.values(IMAGE_PROVIDERS)) {
      for (const rules of [provider.imageSize, ...provider.models.map((m) => m.imageSize)]) {
        if (!rules?.pixels || !rules.ratioSizes) continue;
        for (const { width, height } of Object.values(rules.ratioSizes)) {
          const model = provider.models.find((m) => m.imageSize === rules)?.id;
          expect(() =>
            validateImageSize(provider.id, model, sized({ width, height })),
          ).not.toThrow();
        }
      }
    }
  });
});
