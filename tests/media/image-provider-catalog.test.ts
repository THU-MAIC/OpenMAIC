import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ImageGenerationConfig,
  ImageGenerationOptions,
  ImageGenerationResult,
  ImageProviderId,
  MediaProviderFetch,
} from '@/lib/media/types';
import { IMAGE_PROVIDERS } from '@/lib/media/image-providers';
import {
  generateImage,
  getImageProvider,
  testImageConnectivity,
} from '@/lib/server/media/image-registry';

const adapterMocks = vi.hoisted(() => {
  const adapter = () => ({ generate: vi.fn(), test: vi.fn() });
  return {
    seedream: adapter(),
    'openai-image': adapter(),
    'qwen-image': adapter(),
    'nano-banana': adapter(),
    'minimax-image': adapter(),
    'grok-image': adapter(),
    'glm-image': adapter(),
    'comfyui-image': adapter(),
    lemonade: adapter(),
    'openrouter-image': adapter(),
    'atlascloud-image': adapter(),
  };
});

vi.mock('@/lib/media/adapters/seedream-adapter', () => ({
  generateWithSeedream: adapterMocks.seedream.generate,
  testSeedreamConnectivity: adapterMocks.seedream.test,
}));
vi.mock('@/lib/media/adapters/openai-image-adapter', () => ({
  generateWithOpenAIImage: adapterMocks['openai-image'].generate,
  testOpenAIImageConnectivity: adapterMocks['openai-image'].test,
}));
vi.mock('@/lib/media/adapters/qwen-image-adapter', () => ({
  generateWithQwenImage: adapterMocks['qwen-image'].generate,
  testQwenImageConnectivity: adapterMocks['qwen-image'].test,
}));
vi.mock('@/lib/media/adapters/nano-banana-adapter', () => ({
  generateWithNanoBanana: adapterMocks['nano-banana'].generate,
  testNanoBananaConnectivity: adapterMocks['nano-banana'].test,
}));
vi.mock('@/lib/media/adapters/minimax-image-adapter', () => ({
  generateWithMiniMaxImage: adapterMocks['minimax-image'].generate,
  testMiniMaxImageConnectivity: adapterMocks['minimax-image'].test,
}));
vi.mock('@/lib/media/adapters/grok-image-adapter', () => ({
  generateWithGrokImage: adapterMocks['grok-image'].generate,
  testGrokImageConnectivity: adapterMocks['grok-image'].test,
}));
vi.mock('@/lib/media/adapters/glm-image-adapter', () => ({
  generateWithGlmImage: adapterMocks['glm-image'].generate,
  testGlmImageConnectivity: adapterMocks['glm-image'].test,
}));
vi.mock('@/lib/media/adapters/comfyui-image-adapter', () => ({
  generateWithComfyuiImage: adapterMocks['comfyui-image'].generate,
  testComfyuiImageConnectivity: adapterMocks['comfyui-image'].test,
}));
vi.mock('@/lib/media/adapters/lemonade-image-adapter', () => ({
  generateWithLemonadeImage: adapterMocks.lemonade.generate,
  testLemonadeImageConnectivity: adapterMocks.lemonade.test,
}));
// Partial: the module also carries URL helpers other modules read.
vi.mock('@/lib/media/adapters/openrouter-image-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/media/adapters/openrouter-image-adapter')>()),
  generateWithOpenRouterImage: adapterMocks['openrouter-image'].generate,
  testOpenRouterImageConnectivity: adapterMocks['openrouter-image'].test,
}));
vi.mock('@/lib/media/adapters/atlascloud-image-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/media/adapters/atlascloud-image-adapter')>()),
  generateWithAtlasCloudImage: adapterMocks['atlascloud-image'].generate,
  testAtlasCloudImageConnectivity: adapterMocks['atlascloud-image'].test,
}));

const CATALOG_IDS = Object.keys(IMAGE_PROVIDERS) as ImageProviderId[];

function allAdapterCalls(): number {
  return Object.values(adapterMocks).reduce(
    (total, mocks) => total + mocks.generate.mock.calls.length + mocks.test.mock.calls.length,
    0,
  );
}

/** A config carrying a transport, as every server caller builds it. */
function configFor(providerId: ImageProviderId): ImageGenerationConfig {
  const fetchImpl: MediaProviderFetch = vi.fn();
  return { providerId, apiKey: 'test-key', model: 'test-model', fetchImpl };
}

beforeEach(() => {
  for (const mocks of Object.values(adapterMocks)) {
    mocks.generate.mockReset();
    mocks.test.mockReset();
  }
});

describe('image provider catalog', () => {
  it('has an adapter for every catalog id', () => {
    expect([...CATALOG_IDS].sort()).toEqual(Object.keys(adapterMocks).sort());
  });

  it.each([
    ['seedream', 'doubao-seedream-5-0-260128'],
    ['seedream', 'doubao-seedream-5-0-lite-260128'],
    ['seedream', 'doubao-seedream-4-5-251128'],
    ['seedream', 'doubao-seedream-4-0-250828'],
    ['openai-image', 'gpt-image-1.5'],
    ['openai-image', 'gpt-image-1'],
    ['openai-image', 'gpt-image-1-mini'],
    ['openai-image', 'chatgpt-image-latest'],
    ['lemonade', 'sd-cpp'],
  ] as const)('does not list the retired %s model %s', (providerId, modelId) => {
    // Ark shut the four Seedream models down on 2026-11-24 and OpenAI shut the
    // GPT Image 1.x models and chatgpt-image-latest down. `sd-cpp` is a
    // Lemonade recipe name, not a model. A model that cannot generate is not
    // offered.
    expect(IMAGE_PROVIDERS[providerId].models.map((model) => model.id)).not.toContain(modelId);
  });

  it.each(CATALOG_IDS)('registers %s with its own catalog entry', (id) => {
    expect(getImageProvider(id)?.catalog).toBe(IMAGE_PROVIDERS[id]);
  });

  it.each(CATALOG_IDS)(
    'hands %s generation its own adapter, with the same config and options',
    async (id) => {
      const config = configFor(id);
      const options: ImageGenerationOptions = {
        prompt: 'a test image',
        signal: new AbortController().signal,
      };
      const result: ImageGenerationResult = {
        url: `https://cdn.example/${id}.png`,
        width: 8,
        height: 8,
      };
      adapterMocks[id].generate.mockResolvedValue(result);

      await expect(generateImage(config, options)).resolves.toBe(result);

      expect(adapterMocks[id].generate).toHaveBeenCalledTimes(1);
      const [receivedConfig, receivedOptions] = adapterMocks[id].generate.mock.calls[0]!;
      expect(receivedConfig).toBe(config);
      expect(receivedConfig.fetchImpl).toBe(config.fetchImpl);
      expect(receivedOptions).toBe(options);
      expect(receivedOptions.signal).toBe(options.signal);
      expect(allAdapterCalls()).toBe(1);
    },
  );

  it.each(CATALOG_IDS)('passes a %s generation failure through unchanged', async (id) => {
    const failure = new Error(`${id} refused the prompt`);
    adapterMocks[id].generate.mockRejectedValue(failure);

    await expect(generateImage(configFor(id), { prompt: 'a test image' })).rejects.toBe(failure);
  });

  it.each(CATALOG_IDS)(
    'hands %s connectivity its own adapter and returns its answer unchanged',
    async (id) => {
      const config = configFor(id);
      const success = { success: true, message: `${id} reachable` };
      adapterMocks[id].test.mockResolvedValueOnce(success);

      await expect(testImageConnectivity(config)).resolves.toBe(success);
      expect(adapterMocks[id].test).toHaveBeenCalledTimes(1);
      expect(adapterMocks[id].test.mock.calls[0]![0]).toBe(config);
      expect(adapterMocks[id].test.mock.calls[0]![0].fetchImpl).toBe(config.fetchImpl);

      const refusal = { success: false, message: `${id}: HTTP 401 invalid key` };
      adapterMocks[id].test.mockResolvedValueOnce(refusal);
      await expect(testImageConnectivity(config)).resolves.toBe(refusal);
      expect(allAdapterCalls()).toBe(2);
    },
  );

  it.each([
    ['an id outside the catalog', 'unknown-image'],
    ['an Object.prototype key', 'toString'],
    ['the prototype accessor', '__proto__'],
    ['a boxed catalog id', new String('seedream')],
  ])('refuses %s without reaching any adapter', async (_case, providerId) => {
    const config = { providerId, apiKey: 'test-key' } as unknown as ImageGenerationConfig;
    const message = `Unsupported image provider: ${String(providerId)}`;

    await expect(testImageConnectivity(config)).resolves.toEqual({ success: false, message });
    await expect(generateImage(config, { prompt: 'a test image' })).rejects.toThrow(
      new Error(message),
    );
    expect(allAdapterCalls()).toBe(0);
  });
});
