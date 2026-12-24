import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  generateImage: vi.fn(),
  recordGenerationUsage: vi.fn(),
}));

vi.mock('@/lib/server/media/image-registry', () => ({
  generateImage: (...args: unknown[]) => mocks.generateImage(...args),
}));

vi.mock('@/lib/server/usage-storage', () => ({
  recordGenerationUsage: (...args: unknown[]) => mocks.recordGenerationUsage(...args),
}));

import { generateImageStep } from '@/lib/server/generation/steps/image';
import { StepRefusal } from '@/lib/server/generation/steps/context';

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Parameters<typeof generateImageStep>[1]['log'];

describe('generateImageStep custom model sizing', () => {
  beforeEach(() => {
    mocks.generateImage.mockReset();
    mocks.generateImage.mockResolvedValue({
      url: 'https://images.example.com/out.png',
      width: 512,
      height: 512,
    });
  });

  it('skips GPT Image 2 size rules for custom endpoints (trustsModelCatalogue: false)', async () => {
    await generateImageStep(
      {
        options: { prompt: 'a diagram', width: 512, height: 512 },
        connection: {
          providerId: 'openai-image',
          serviceId: 'my-flux',
          modelId: 'flux-schnell',
          baseUrl: 'https://images.example.com/v1',
          managed: false,
          userEndpoint: true,
          apiKeyOptional: true,
          trustsModelCatalogue: false,
          origin: 'configuration',
        },
      },
      { log },
    );

    expect(mocks.generateImage).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openai-image',
        baseUrl: 'https://images.example.com/v1',
        model: 'flux-schnell',
      }),
      { prompt: 'a diagram', width: 512, height: 512 },
    );
  });

  it('keeps GPT Image 2 size checks on built-in openai-image models', async () => {
    await expect(
      generateImageStep(
        {
          options: { prompt: 'too small for gpt-image-2', width: 512, height: 512 },
          connection: {
            providerId: 'openai-image',
            serviceId: 'openai-image',
            modelId: 'gpt-image-2',
            apiKey: 'sk-test',
            managed: false,
            userEndpoint: false,
            origin: 'configuration',
          },
        },
        { log },
      ),
    ).rejects.toBeInstanceOf(StepRefusal);
    expect(mocks.generateImage).not.toHaveBeenCalled();
  });
});
