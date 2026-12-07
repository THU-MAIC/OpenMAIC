import { describe, expect, it } from 'vitest';
import { resolveImageSize } from '@/lib/server/image-sizing';
import type { ImageGenerationOptions } from '@/lib/media/types';

function options(overrides: Partial<ImageGenerationOptions> = {}): ImageGenerationOptions {
  return { prompt: 'a prompt', ...overrides };
}

describe('resolveImageSize', () => {
  it('resolves an aspect ratio to pixels when no explicit size is given', () => {
    const result = resolveImageSize(options({ aspectRatio: '16:9' }));
    expect(result.width).toBe(1024);
    expect(result.height).toBe(576);
  });

  it('normalizes GPT Image 2 landscape requests to an accepted OpenAI Images size', () => {
    const result = resolveImageSize(options({ aspectRatio: '16:9' }), {
      providerId: 'openai-image',
      modelId: 'gpt-image-2',
    });

    expect(result).toMatchObject({ width: 1536, height: 1024 });
  });

  it('normalizes GPT Image 2 snapshots as well as the model alias', () => {
    const result = resolveImageSize(options({ aspectRatio: '9:16' }), {
      providerId: 'openai-image',
      modelId: 'gpt-image-2-2026-04-21',
    });

    expect(result).toMatchObject({ width: 1024, height: 1536 });
  });

  it('leaves explicit width/height untouched (ratio ignored)', () => {
    const result = resolveImageSize(options({ width: 512, height: 768, aspectRatio: '16:9' }));
    expect(result).toMatchObject({ width: 512, height: 768 });
  });

  it('no longer reads IMAGE_MIN_PIXELS', () => {
    const original = process.env.IMAGE_MIN_PIXELS;
    process.env.IMAGE_MIN_PIXELS = '3686400';
    try {
      expect(resolveImageSize(options({ width: 1024, height: 576 }))).toMatchObject({
        width: 1024,
        height: 576,
      });
      expect(resolveImageSize(options({}))).toEqual(options({}));
    } finally {
      if (original === undefined) delete process.env.IMAGE_MIN_PIXELS;
      else process.env.IMAGE_MIN_PIXELS = original;
    }
  });

  it('never mutates the input options object', () => {
    const input = options({ aspectRatio: '4:3' });
    resolveImageSize(input);
    expect(input).toMatchObject({ prompt: 'a prompt', aspectRatio: '4:3' });
    expect(input.width).toBeUndefined();
    expect(input.height).toBeUndefined();
  });
});
