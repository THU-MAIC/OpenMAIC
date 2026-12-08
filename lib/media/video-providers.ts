/**
 * Video provider catalog: what each video provider offers (models, aspect
 * ratios, durations, resolutions, defaults), plus option normalization
 * against it.
 *
 * Browser-safe: the settings UI and shared presets import this module, so it
 * holds plain data and pure functions only and never imports an adapter.
 * Generation, connectivity checks and task endpoints live in the server-side
 * registry in lib/server/media/video-registry.ts.
 */

import type {
  VideoCapabilities,
  VideoGenerationOptions,
  VideoProviderConfig,
  VideoProviderId,
} from './types';
import { OPENROUTER_DEFAULT_BASE_URL } from './openrouter-defaults';

/**
 * Seedance 2.0 family values, from Volcengine Ark's create-video-generation-task
 * reference (resolution, ratio, duration; updated 2026-11-27):
 * https://docs.volcengine.com/docs/ark/create-video-generation-task-api
 * The reference gives no default duration for the 2.0 family; 5 s is ours.
 */
const SEEDANCE_2_0_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'] as const;
/** Whole seconds 4–15, or -1 for the model to choose within that range. */
const SEEDANCE_2_0_DURATIONS = { min: 4, max: 15, extra: [-1] } as const;
const SEEDANCE_2_0_DEFAULTS = {
  resolution: '720p',
  aspectRatio: 'adaptive',
  duration: 5,
} as const;

function seedance20(resolutions: VideoCapabilities['resolutions']): VideoCapabilities {
  return {
    resolutions,
    aspectRatios: SEEDANCE_2_0_RATIOS,
    durations: SEEDANCE_2_0_DURATIONS,
    defaults: SEEDANCE_2_0_DEFAULTS,
  };
}

/**
 * Kling V2.6 text-to-video values, from the legacy /v1/videos/text2video
 * reference and the capability map (updated 2026-10-20):
 * https://klingai.com/document-api/api/video/2-6/text-to-video/legacy
 * https://klingai.com/document-api/guides/capability-map/video
 * The adapter sends the resolution as `mode`: std is 720p (Kling's default),
 * pro is 1080p. Durations are 5 or 10 s.
 */
const KLING_V2_6: VideoCapabilities = {
  resolutions: ['720p', '1080p'],
  aspectRatios: ['16:9', '9:16', '1:1'],
  durations: { min: 5, max: 5, extra: [10] },
  defaults: { resolution: '720p', aspectRatio: '16:9', duration: 5 },
};

/**
 * MiniMax text-to-video values, from the v1 and v2 references:
 * https://platform.minimax.io/docs/api-reference/video-generation-t2v
 * https://platform.minimax.io/docs/api-reference/video-generation-v2-create
 * v1 (Hailuo, T2V-01) has no aspect-ratio field, so 16:9 is the only ratio a
 * v1 model takes; the adapter sends none.
 */
const MINIMAX_HAILUO: VideoCapabilities = {
  resolutions: ['768p', '1080p'],
  aspectRatios: ['16:9'],
  durations: { min: 6, max: 6, extra: [10] },
  defaults: { resolution: '768p', aspectRatio: '16:9', duration: 6 },
  // 1080P renders 6 s only, so 10 s is 768P only.
  rules: [{ when: { resolution: '1080p' }, allow: { duration: [6] } }],
};
const MINIMAX_T2V_01: VideoCapabilities = {
  resolutions: ['720p'],
  aspectRatios: ['16:9'],
  durations: { min: 6, max: 6 },
  defaults: { resolution: '720p', aspectRatio: '16:9', duration: 6 },
};
/** H3 text-to-video needs a concrete ratio, so `adaptive` is not listed. */
const MINIMAX_H3_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'] as const;
/** MiniMax documents no H3 defaults (all three fields are required); these are ours. */
const MINIMAX_H3_DEFAULTS = { resolution: '768p', aspectRatio: '16:9', duration: 6 } as const;

/**
 * Grok Imagine Video text-to-video values, from the REST reference and the
 * video generation guide:
 * https://docs.grok.com/developers/rest-api-reference/inference/videos
 * https://docs.grok.com/developers/model-capabilities/video/generation
 * The request accepts 1080p, but grok-imagine-video renders up to 720p.
 * An unset duration stays 6 s, the length this app has always requested,
 * rather than Grok's own default of 8 s; 8 s is still accepted when asked for.
 */
const GROK_IMAGINE_VIDEO: VideoCapabilities = {
  resolutions: ['480p', '720p'],
  aspectRatios: ['16:9', '1:1', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '5:2'],
  durations: { min: 1, max: 15 },
  defaults: { resolution: '480p', aspectRatio: '16:9', duration: 6 },
};

/**
 * HappyHorse text-to-video values, from Model Studio's API reference:
 * https://www.alibabacloud.com/help/en/model-studio/happyhorse-text-to-video-api-reference
 * The reference lists 480P with no model restriction; the 1.0 price page
 * names only 720P and 1080P. An unset resolution stays 720p, the tier this
 * app has always requested, rather than HappyHorse's own default of 1080P;
 * 1080p is still accepted when asked for.
 */
const HAPPYHORSE_1_0: VideoCapabilities = {
  resolutions: ['480p', '720p', '1080p'],
  aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4', '9:21', '21:9'],
  durations: { min: 3, max: 15 },
  defaults: { resolution: '720p', aspectRatio: '16:9', duration: 5 },
};

export const VIDEO_PROVIDERS: Record<VideoProviderId, VideoProviderConfig> = {
  seedance: {
    id: 'seedance',
    name: 'Seedance',
    requiresApiKey: true,
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com',
    models: [
      {
        id: 'doubao-seedance-2-0-260128',
        name: 'Seedance 2.0',
        // The Ark Agent Plan's id for this model, as the token-plan preset
        // names it (lib/config/token-plan-presets.ts); no official model list
        // confirms it. The plan's Mini id is unconfirmed, so it is not listed
        // and gets the provider-wide values below.
        aliases: ['doubao-seedance-2.0'],
        videoCapabilities: seedance20(['480p', '720p', '1080p', '4k']),
      },
      {
        id: 'doubao-seedance-2-0-fast-260128',
        name: 'Seedance 2.0 Fast',
        videoCapabilities: seedance20(['480p', '720p']),
      },
      {
        id: 'doubao-seedance-2-0-mini-260615',
        name: 'Seedance 2.0 Mini',
        videoCapabilities: seedance20(['480p', '720p']),
      },
    ],
    // Any other model id (a custom model, an endpoint id): the 2.0 family's values.
    videoCapabilities: seedance20(['480p', '720p', '1080p', '4k']),
  },
  kling: {
    id: 'kling',
    name: 'Kling',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api-beijing.klingai.com',
    models: [
      { id: 'kling-v2-6', name: 'Kling V2.6', videoCapabilities: KLING_V2_6 },
      // Not in Kling's current references; kept until its retirement is
      // confirmed, and checked against the provider-wide values below.
      { id: 'kling-v1-6', name: 'Kling V1.6' },
    ],
    // Any other model id: the V2.6 values.
    videoCapabilities: KLING_V2_6,
  },
  'minimax-video': {
    id: 'minimax-video',
    name: 'MiniMax Video',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.minimaxi.com',
    // Hailuo 2.3 Fast requires Image-to-Video with first_frame_image; this
    // provider currently submits Text-to-Video requests only.
    models: [
      { id: 'MiniMax-Hailuo-2.3', name: 'Hailuo 2.3', videoCapabilities: MINIMAX_HAILUO },
      { id: 'MiniMax-Hailuo-02', name: 'Hailuo 02', videoCapabilities: MINIMAX_HAILUO },
      { id: 'T2V-01-Director', name: 'T2V-01 Director', videoCapabilities: MINIMAX_T2V_01 },
      { id: 'T2V-01', name: 'T2V-01', videoCapabilities: MINIMAX_T2V_01 },
      {
        id: 'MiniMax-H3',
        name: 'MiniMax H3',
        // The id a token plan's gateway uses (lib/config/token-plan-presets.ts).
        aliases: ['minimax-h3'],
        videoCapabilities: {
          resolutions: ['768p', '2k'],
          aspectRatios: MINIMAX_H3_RATIOS,
          durations: { min: 4, max: 15 },
          defaults: MINIMAX_H3_DEFAULTS,
        },
      },
      {
        id: 'MiniMax-H3-Max',
        name: 'MiniMax H3 Max',
        aliases: ['minimax-h3-max'],
        videoCapabilities: {
          resolutions: ['480p', '768p'],
          aspectRatios: MINIMAX_H3_RATIOS,
          durations: { min: 5, max: 15 },
          defaults: MINIMAX_H3_DEFAULTS,
        },
      },
    ],
    // Any other model id: the Hailuo 2.3 values.
    videoCapabilities: MINIMAX_HAILUO,
  },
  'grok-video': {
    id: 'grok-video',
    name: 'Grok Video (xAI)',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.x.ai/v1',
    models: [
      {
        id: 'grok-imagine-video',
        name: 'Grok Imagine Video',
        videoCapabilities: GROK_IMAGINE_VIDEO,
      },
    ],
    // Any other model id: the grok-imagine-video values.
    videoCapabilities: GROK_IMAGINE_VIDEO,
  },
  happyhorse: {
    id: 'happyhorse',
    name: 'HappyHorse',
    requiresApiKey: true,
    defaultBaseUrl: 'https://dashscope.aliyuncs.com',
    models: [
      {
        id: 'happyhorse-1.0-t2v',
        name: 'HappyHorse 1.0 T2V',
        videoCapabilities: HAPPYHORSE_1_0,
      },
    ],
    // Any other model id: the 1.0 values.
    videoCapabilities: HAPPYHORSE_1_0,
  },
  'openrouter-video': {
    id: 'openrouter-video',
    name: 'OpenRouter Video',
    requiresApiKey: true,
    defaultBaseUrl: OPENROUTER_DEFAULT_BASE_URL,
    // Model list is fetched live from OpenRouter's public GET /videos/models
    // catalog; this seed keeps the picker usable offline.
    models: [
      { id: 'google/veo-3.1', name: 'Veo 3.1' },
      { id: 'bytedance/seedance-2.5', name: 'Seedance 2.5' },
    ],
    supportedAspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    supportedDurations: [4, 5, 6, 8, 10],
    supportedResolutions: ['480p', '720p', '1080p'],
    maxDuration: 10,
  },
};

/**
 * Normalize video generation options against provider capabilities.
 * Ensures duration, aspectRatio, and resolution are valid for the given provider.
 * Falls back to the first supported value when the requested value is unsupported.
 *
 * @deprecated Legacy normalization for providers that do not declare
 * `videoCapabilities`; callers use `validateVideoOptions`
 * (lib/media/video-capabilities.ts), which still applies this for them.
 */
export function normalizeVideoOptions(
  providerId: VideoProviderId,
  options: VideoGenerationOptions,
): VideoGenerationOptions {
  const provider = VIDEO_PROVIDERS[providerId];
  if (!provider) return options;

  const normalized = { ...options };

  // Duration: use first supported value if unset or unsupported
  if (provider.supportedDurations && provider.supportedDurations.length > 0) {
    if (!normalized.duration || !provider.supportedDurations.includes(normalized.duration)) {
      normalized.duration = provider.supportedDurations[0];
    }
  }

  // Aspect ratio: use first supported value if unset or unsupported
  if (provider.supportedAspectRatios && provider.supportedAspectRatios.length > 0) {
    if (
      !normalized.aspectRatio ||
      !provider.supportedAspectRatios.includes(normalized.aspectRatio)
    ) {
      normalized.aspectRatio = provider
        .supportedAspectRatios[0] as VideoGenerationOptions['aspectRatio'];
    }
  }

  // Resolution: use first supported value if unset or unsupported
  if (provider.supportedResolutions && provider.supportedResolutions.length > 0) {
    if (!normalized.resolution || !provider.supportedResolutions.includes(normalized.resolution)) {
      normalized.resolution = provider.supportedResolutions[0];
    }
  }

  return normalized;
}
