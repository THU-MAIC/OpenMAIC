/**
 * Image provider registry: the server-side composition root that pairs each
 * catalog entry (`IMAGE_PROVIDERS`, browser-safe) with the adapter that
 * executes it. Generation and connectivity checks dispatch through here.
 *
 * Server-only: adapters carry Node-only dependencies and must never enter a
 * client bundle. The browser reads the catalog in `lib/media/image-providers`.
 */
import 'server-only';

import { IMAGE_PROVIDERS } from '@/lib/media/image-providers';
import type {
  ImageGenerationConfig,
  ImageGenerationOptions,
  ImageGenerationResult,
  ImageProviderConfig,
  ImageProviderId,
} from '@/lib/media/types';
import {
  generateWithSeedream,
  testSeedreamConnectivity,
} from '@/lib/media/adapters/seedream-adapter';
import {
  generateWithOpenAIImage,
  testOpenAIImageConnectivity,
} from '@/lib/media/adapters/openai-image-adapter';
import {
  generateWithQwenImage,
  testQwenImageConnectivity,
} from '@/lib/media/adapters/qwen-image-adapter';
import {
  generateWithNanoBanana,
  testNanoBananaConnectivity,
} from '@/lib/media/adapters/nano-banana-adapter';
import {
  generateWithMiniMaxImage,
  testMiniMaxImageConnectivity,
} from '@/lib/media/adapters/minimax-image-adapter';
import {
  generateWithGrokImage,
  testGrokImageConnectivity,
} from '@/lib/media/adapters/grok-image-adapter';
import {
  generateWithGlmImage,
  testGlmImageConnectivity,
} from '@/lib/media/adapters/glm-image-adapter';
import {
  generateWithComfyuiImage,
  testComfyuiImageConnectivity,
} from '@/lib/media/adapters/comfyui-image-adapter';
import {
  generateWithLemonadeImage,
  testLemonadeImageConnectivity,
} from '@/lib/media/adapters/lemonade-image-adapter';
import {
  generateWithOpenRouterImage,
  testOpenRouterImageConnectivity,
} from '@/lib/media/adapters/openrouter-image-adapter';
import {
  generateWithAtlasCloudImage,
  testAtlasCloudImageConnectivity,
} from '@/lib/media/adapters/atlascloud-image-adapter';

/** What an image provider can execute. */
export interface ImageProviderAdapter {
  generate(
    config: ImageGenerationConfig,
    options: ImageGenerationOptions,
  ): Promise<ImageGenerationResult>;
  testConnectivity(config: ImageGenerationConfig): Promise<{ success: boolean; message: string }>;
}

/** One image provider: its catalog entry and the adapter that executes it. */
export interface ImageRegistryEntry {
  /** The browser-safe catalog entry, the same object as `IMAGE_PROVIDERS[id]`. */
  readonly catalog: ImageProviderConfig;
  readonly adapter: ImageProviderAdapter;
}

/** Composition root: one entry per catalog id, checked exhaustive by the type. */
export const IMAGE_REGISTRY: Record<ImageProviderId, ImageRegistryEntry> = {
  seedream: {
    catalog: IMAGE_PROVIDERS.seedream,
    adapter: { generate: generateWithSeedream, testConnectivity: testSeedreamConnectivity },
  },
  'openai-image': {
    catalog: IMAGE_PROVIDERS['openai-image'],
    adapter: { generate: generateWithOpenAIImage, testConnectivity: testOpenAIImageConnectivity },
  },
  'qwen-image': {
    catalog: IMAGE_PROVIDERS['qwen-image'],
    adapter: { generate: generateWithQwenImage, testConnectivity: testQwenImageConnectivity },
  },
  'nano-banana': {
    catalog: IMAGE_PROVIDERS['nano-banana'],
    adapter: { generate: generateWithNanoBanana, testConnectivity: testNanoBananaConnectivity },
  },
  'minimax-image': {
    catalog: IMAGE_PROVIDERS['minimax-image'],
    adapter: { generate: generateWithMiniMaxImage, testConnectivity: testMiniMaxImageConnectivity },
  },
  'grok-image': {
    catalog: IMAGE_PROVIDERS['grok-image'],
    adapter: { generate: generateWithGrokImage, testConnectivity: testGrokImageConnectivity },
  },
  'glm-image': {
    catalog: IMAGE_PROVIDERS['glm-image'],
    adapter: { generate: generateWithGlmImage, testConnectivity: testGlmImageConnectivity },
  },
  'comfyui-image': {
    catalog: IMAGE_PROVIDERS['comfyui-image'],
    adapter: { generate: generateWithComfyuiImage, testConnectivity: testComfyuiImageConnectivity },
  },
  lemonade: {
    catalog: IMAGE_PROVIDERS.lemonade,
    adapter: {
      generate: generateWithLemonadeImage,
      testConnectivity: testLemonadeImageConnectivity,
    },
  },
  'openrouter-image': {
    catalog: IMAGE_PROVIDERS['openrouter-image'],
    adapter: {
      generate: generateWithOpenRouterImage,
      testConnectivity: testOpenRouterImageConnectivity,
    },
  },
  'atlascloud-image': {
    catalog: IMAGE_PROVIDERS['atlascloud-image'],
    adapter: {
      generate: generateWithAtlasCloudImage,
      testConnectivity: testAtlasCloudImageConnectivity,
    },
  },
};

/**
 * The registry entry for a provider id, or undefined when there is none. Only
 * a primitive string naming an own entry matches, as with a `switch` on it.
 */
export function getImageProvider(id: unknown): ImageRegistryEntry | undefined {
  if (typeof id !== 'string' || !Object.hasOwn(IMAGE_REGISTRY, id)) return undefined;
  return IMAGE_REGISTRY[id as ImageProviderId];
}

export async function testImageConnectivity(
  config: ImageGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  const provider = getImageProvider(config.providerId);
  if (!provider) {
    return {
      success: false,
      message: `Unsupported image provider: ${config.providerId}`,
    };
  }
  return provider.adapter.testConnectivity(config);
}

export async function generateImage(
  config: ImageGenerationConfig,
  options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
  const provider = getImageProvider(config.providerId);
  if (!provider) throw new Error(`Unsupported image provider: ${config.providerId}`);
  return provider.adapter.generate(config, options);
}
