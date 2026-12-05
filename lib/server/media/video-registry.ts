/**
 * Video provider registry: the server-side composition root that pairs each
 * catalog entry (`VIDEO_PROVIDERS`, browser-safe) with the adapter that
 * executes it. Generation and connectivity checks dispatch through here.
 *
 * Server-only: adapters carry Node-only dependencies and must never enter a
 * client bundle. The browser reads the catalog in `lib/media/video-providers`.
 */
import 'server-only';

import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import type { PolledTaskControl } from '@/lib/media/polled-task';
import type {
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
  VideoProviderConfig,
  VideoProviderId,
} from '@/lib/media/types';
import {
  generateWithSeedance,
  seedanceApiRoot,
  testSeedanceConnectivity,
} from '@/lib/media/adapters/seedance-adapter';
import { generateWithKling, testKlingConnectivity } from '@/lib/media/adapters/kling-adapter';
import {
  generateWithMiniMaxVideo,
  testMiniMaxVideoConnectivity,
} from '@/lib/media/adapters/minimax-video-adapter';
import {
  generateWithGrokVideo,
  testGrokVideoConnectivity,
} from '@/lib/media/adapters/grok-video-adapter';
import {
  generateWithHappyHorse,
  testHappyHorseConnectivity,
} from '@/lib/media/adapters/happyhorse-adapter';
import {
  generateWithOpenRouterVideo,
  testOpenRouterVideoConnectivity,
} from '@/lib/media/adapters/openrouter-video-adapter';
import { openRouterBaseUrl } from '@/lib/media/adapters/openrouter-image-adapter';
import {
  generateWithAtlasCloudVideo,
  testAtlasCloudVideoConnectivity,
} from '@/lib/media/adapters/atlascloud-video-adapter';
import { atlasCloudBaseUrl } from '@/lib/media/adapters/atlascloud-image-adapter';

/** What a video provider can execute. */
export interface VideoProviderAdapter {
  /**
   * Submit the provider task and wait for it. `control` learns the provider's
   * task id before the wait, or resumes the wait on a task submitted earlier.
   */
  generate(
    config: VideoGenerationConfig,
    options: VideoGenerationOptions,
    control?: PolledTaskControl,
  ): Promise<VideoGenerationResult>;
  testConnectivity(config: VideoGenerationConfig): Promise<{ success: boolean; message: string }>;
}

/** One video provider: its catalog entry and the adapter that executes it. */
export interface VideoRegistryEntry {
  /** The browser-safe catalog entry, the same object as `VIDEO_PROVIDERS[id]`. */
  readonly catalog: VideoProviderConfig;
  readonly adapter: VideoProviderAdapter;
}

/** Composition root: one entry per catalog id, checked exhaustive by the type. */
export const VIDEO_REGISTRY: Record<VideoProviderId, VideoRegistryEntry> = {
  seedance: {
    catalog: VIDEO_PROVIDERS.seedance,
    adapter: { generate: generateWithSeedance, testConnectivity: testSeedanceConnectivity },
  },
  kling: {
    catalog: VIDEO_PROVIDERS.kling,
    adapter: { generate: generateWithKling, testConnectivity: testKlingConnectivity },
  },
  'minimax-video': {
    catalog: VIDEO_PROVIDERS['minimax-video'],
    adapter: { generate: generateWithMiniMaxVideo, testConnectivity: testMiniMaxVideoConnectivity },
  },
  'grok-video': {
    catalog: VIDEO_PROVIDERS['grok-video'],
    adapter: { generate: generateWithGrokVideo, testConnectivity: testGrokVideoConnectivity },
  },
  happyhorse: {
    catalog: VIDEO_PROVIDERS.happyhorse,
    adapter: { generate: generateWithHappyHorse, testConnectivity: testHappyHorseConnectivity },
  },
  'openrouter-video': {
    catalog: VIDEO_PROVIDERS['openrouter-video'],
    adapter: {
      generate: generateWithOpenRouterVideo,
      testConnectivity: testOpenRouterVideoConnectivity,
    },
  },
  'atlascloud-video': {
    catalog: VIDEO_PROVIDERS['atlascloud-video'],
    adapter: {
      generate: generateWithAtlasCloudVideo,
      testConnectivity: testAtlasCloudVideoConnectivity,
    },
  },
};

/**
 * The registry entry for a provider id, or undefined when there is none. Only
 * a primitive string naming an own entry matches, as with a `switch` on it.
 */
export function getVideoProvider(id: unknown): VideoRegistryEntry | undefined {
  if (typeof id !== 'string' || !Object.hasOwn(VIDEO_REGISTRY, id)) return undefined;
  return VIDEO_REGISTRY[id as VideoProviderId];
}

export async function testVideoConnectivity(
  config: VideoGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  const provider = getVideoProvider(config.providerId);
  if (!provider) {
    return {
      success: false,
      message: `Unsupported video provider: ${config.providerId}`,
    };
  }
  return provider.adapter.testConnectivity(config);
}

/**
 * The endpoint a provider's video tasks live on, as its adapter reaches it
 * from a configured base URL: the provider's default when none is set, with
 * the adapter's own normalization and without trailing slashes. Two base
 * URLs with the same endpoint reach the same tasks.
 */
export function videoTaskEndpoint(providerId: VideoProviderId, baseUrl?: string): string {
  const root =
    providerId === 'seedance'
      ? seedanceApiRoot(baseUrl)
      : providerId === 'openrouter-video'
        ? openRouterBaseUrl(baseUrl)
        : providerId === 'atlascloud-video'
          ? atlasCloudBaseUrl(baseUrl)
          : baseUrl || VIDEO_PROVIDERS[providerId]?.defaultBaseUrl || '';
  return root.replace(/\/+$/, '');
}

/**
 * Generate a video: submit the provider task and wait for it. `control`
 * learns the provider's task id before the wait, or resumes the wait on a
 * task submitted earlier.
 */
export async function generateVideo(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
  control?: PolledTaskControl,
): Promise<VideoGenerationResult> {
  const provider = getVideoProvider(config.providerId);
  if (!provider) throw new Error(`Unsupported video provider: ${config.providerId}`);
  return provider.adapter.generate(config, options, control);
}
