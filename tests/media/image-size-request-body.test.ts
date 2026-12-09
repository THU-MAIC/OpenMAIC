/**
 * What reaches the provider: a request sized by `validateImageSize`, handed to
 * the real adapter, with the provider call captured. Catches an adapter that
 * still rewrites a size the model's rules already accepted.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { generateWithComfyuiImage } from '@/lib/media/adapters/comfyui-image-adapter';
import { generateWithGlmImage } from '@/lib/media/adapters/glm-image-adapter';
import { generateWithGrokImage } from '@/lib/media/adapters/grok-image-adapter';
import { generateWithLemonadeImage } from '@/lib/media/adapters/lemonade-image-adapter';
import { generateWithSeedream } from '@/lib/media/adapters/seedream-adapter';
import { validateImageSize } from '@/lib/media/image-size-rules';
import type {
  ImageGenerationConfig,
  ImageGenerationOptions,
  ImageProviderId,
} from '@/lib/media/types';

const fetchMock = vi.fn() as Mock;
vi.stubGlobal('fetch', fetchMock);
// The ComfyUI adapter loads its workflow from the app's own origin.
vi.stubGlobal('window', { location: { origin: 'http://localhost:3000' } });

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

function config(providerId: ImageProviderId, model?: string): ImageGenerationConfig {
  return {
    providerId,
    apiKey: 'test-key',
    baseUrl: 'https://provider.example',
    ...(model ? { model } : {}),
  };
}

function sized(
  providerId: ImageProviderId,
  model: string | undefined,
  fields: Partial<ImageGenerationOptions>,
): ImageGenerationOptions {
  return validateImageSize(providerId, model, { prompt: 'a diagram', ...fields }).options;
}

function respondWith(payload: unknown) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }));
}

function sentBody(call = 0): Record<string, unknown> {
  return JSON.parse(fetchMock.mock.calls[call][1].body as string);
}

describe('image requests as the provider receives them', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('sends Seedream an explicit 1280x720 as given, not scaled up', async () => {
    const model = 'doubao-seedream-5-5-261028';
    respondWith({ data: [{ url: 'https://cdn.example/a.png' }] });

    const result = await generateWithSeedream(
      config('seedream', model),
      sized('seedream', model, { width: 1280, height: 720 }),
    );

    expect(sentBody().size).toBe('1280x720');
    expect(result).toMatchObject({ width: 1280, height: 720 });
  });

  it("sends Seedream a 16:9 request at the model's 2K size", async () => {
    const model = 'doubao-seedream-5-5-261028';
    respondWith({ data: [{ url: 'https://cdn.example/a.png' }] });

    const result = await generateWithSeedream(
      config('seedream', model),
      sized('seedream', model, { aspectRatio: '16:9' }),
    );

    expect(sentBody().size).toBe('2816x1584');
    expect(result).toMatchObject({ width: 2816, height: 1584 });
  });

  it('sends CogView an explicit 1280x720 as given, not snapped to a recommended size', async () => {
    const model = 'cogview-4';
    respondWith({ data: [{ url: 'https://cdn.example/a.png' }] });

    const result = await generateWithGlmImage(
      config('glm-image', model),
      sized('glm-image', model, { width: 1280, height: 720 }),
    );

    expect(sentBody().size).toBe('1280x720');
    expect(result).toMatchObject({ width: 1280, height: 720 });
  });

  it('sends Lemonade an explicit 1536x1536 as given', async () => {
    const model = 'SD-Turbo';
    respondWith({ data: [{ b64_json: PNG_B64 }] });

    await generateWithLemonadeImage(
      config('lemonade', model),
      sized('lemonade', model, { width: 1536, height: 1536 }),
    );

    expect(sentBody().size).toBe('1536x1536');
  });

  it.each([
    ['16:9', 1024, 576],
    ['9:16', 1024, 1820],
    [undefined, 1024, 1024],
  ] as const)('reports a Grok %s image as %ix%i', async (aspectRatio, width, height) => {
    const model = 'grok-imagine-image';
    respondWith({ data: [{ b64_json: PNG_B64 }] });

    const result = await generateWithGrokImage(
      config('grok-image', model),
      sized('grok-image', model, aspectRatio ? { aspectRatio } : {}),
    );

    // Grok documents no pixel sizes, so it is sent the ratio alone and the
    // reported size is an estimate in that ratio.
    expect(sentBody()).not.toHaveProperty('size');
    expect(result).toMatchObject({ width, height });
  });

  it("patches a ComfyUI 9:16 request into the workflow at the provider's size", async () => {
    const workflow = readFileSync(resolve(__dirname, '../../public/comfyui-workflow.json'), 'utf8');
    fetchMock.mockResolvedValueOnce(new Response(workflow, { status: 200 }));
    // Stop at the queue submission: its body is what ComfyUI would run.
    fetchMock.mockResolvedValueOnce(new Response('stop', { status: 500 }));

    await expect(
      generateWithComfyuiImage(
        { ...config('comfyui-image'), model: 'comfyui-workflow.json' },
        sized('comfyui-image', undefined, { aspectRatio: '9:16' }),
      ),
    ).rejects.toThrow('/prompt failed');

    const prompt = sentBody(1).prompt as Record<
      string,
      { _meta?: { title?: string }; inputs: Record<string, unknown> }
    >;
    const latent = Object.values(prompt).find(
      (node) => node._meta?.title === 'Empty Flux 2 Latent',
    );
    expect(latent?.inputs).toMatchObject({ width: 1080, height: 1920 });
  });
});
