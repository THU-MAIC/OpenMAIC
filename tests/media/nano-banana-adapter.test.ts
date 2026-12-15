import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { generateWithNanoBanana } from '@/lib/media/adapters/nano-banana-adapter';
import type { ImageGenerationConfig } from '@/lib/media/types';

const mockFetch = vi.fn() as Mock;
vi.stubGlobal('fetch', mockFetch);

const config: ImageGenerationConfig = {
  providerId: 'nano-banana',
  apiKey: 'test-key',
  model: 'gemini-nano-banana-2.1',
};

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

function respondWithImage() {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [
        { content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG_B64 } }] } },
      ],
    }),
  });
}

function sentGenerationConfig(): Record<string, unknown> {
  return JSON.parse(mockFetch.mock.calls[0][1].body).generationConfig;
}

describe('nano-banana-adapter', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it.each(['16:9', '4:3', '1:1', '9:16'] as const)(
    'sends the requested %s aspect ratio and leaves the image size to the model',
    async (aspectRatio) => {
      respondWithImage();

      await generateWithNanoBanana(config, { prompt: 'a classroom diagram', aspectRatio });

      expect(sentGenerationConfig()).toEqual({
        responseModalities: ['IMAGE'],
        imageConfig: { aspectRatio },
      });
    },
  );

  it('sends no image config when the request names no aspect ratio', async () => {
    respondWithImage();

    await generateWithNanoBanana(config, { prompt: 'a classroom diagram' });

    expect(sentGenerationConfig()).toEqual({ responseModalities: ['IMAGE'] });
  });
});
