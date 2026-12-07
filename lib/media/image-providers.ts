/**
 * Image provider catalog: what each image provider offers (models, aspect
 * ratios, defaults), plus the sizing helpers built on it.
 *
 * Browser-safe: the settings UI and shared presets import this module, so it
 * holds plain data and pure functions only and never imports an adapter.
 * Generation and connectivity checks dispatch through the server-side
 * registry in lib/server/media/image-registry.ts.
 */

import type { ImageProviderConfig, ImageProviderId, ImageSizeRules } from './types';
import { OPENROUTER_DEFAULT_BASE_URL } from './openrouter-defaults';

// Per-model size rules, from each provider's documentation (2026-12-07). A
// `ratioSizes` table is the documented size for each ratio; see ImageSizeRules.

/** Ark Seedream 5.x, size tier 2K (the documented default), as the API reference maps it. */
const SEEDREAM_5_2K = {
  '16:9': { width: 2816, height: 1584 },
  '4:3': { width: 2368, height: 1776 },
  '1:1': { width: 2048, height: 2048 },
  '9:16': { width: 1584, height: 2816 },
} as const;

/**
 * Any Ark Seedream id the catalog does not list (e.g. a token plan's
 * `doubao-seedream-5.0-pro`): the limits every current Seedream model meets,
 * 5.0 Pro / Flash having the lowest maximum area.
 */
const SEEDREAM_RULES: ImageSizeRules = {
  ratioSizes: SEEDREAM_5_2K,
  pixels: { area: { min: 921_600, max: 4_624_220 }, maxRatio: 16 },
};

const SEEDREAM_5_5_RULES: ImageSizeRules = {
  ratioSizes: SEEDREAM_5_2K,
  pixels: { area: { min: 921_600, max: 8_294_400 }, maxRatio: 16 },
};

const SEEDREAM_4_0_RULES: ImageSizeRules = {
  ratioSizes: {
    '16:9': { width: 2848, height: 1600 },
    '4:3': { width: 2304, height: 1728 },
    '1:1': { width: 2048, height: 2048 },
    '9:16': { width: 1600, height: 2848 },
  },
  pixels: { area: { min: 921_600, max: 16_777_216 }, maxRatio: 16 },
};

/**
 * GPT Image 2 takes any size within these limits. 1536x864 and 1024x1024 are
 * documented examples; 4:3 and 9:16 keep the same 1536 long edge.
 */
const GPT_IMAGE_2_RULES: ImageSizeRules = {
  ratioSizes: {
    '16:9': { width: 1536, height: 864 },
    '4:3': { width: 1536, height: 1152 },
    '1:1': { width: 1024, height: 1024 },
    '9:16': { width: 864, height: 1536 },
  },
  pixels: {
    area: { min: 655_360, max: 8_294_400 },
    edge: { max: 3840 },
    multipleOf: 16,
    maxRatio: 3,
  },
};

/** Qwen Image 2.0's recommended sizes; Qwen Image 3.0 documents none and takes these. */
const QWEN_IMAGE_2_SIZES = {
  '16:9': { width: 2688, height: 1536 },
  '4:3': { width: 2368, height: 1728 },
  '1:1': { width: 2048, height: 2048 },
  '9:16': { width: 1536, height: 2688 },
} as const;

const QWEN_IMAGE_AREA = { min: 262_144, max: 4_194_304 } as const;

/** Qwen Image 3.0, and any Qwen id the catalog does not list. */
const QWEN_IMAGE_3_RULES: ImageSizeRules = {
  ratioSizes: QWEN_IMAGE_2_SIZES,
  pixels: { area: QWEN_IMAGE_AREA, maxRatio: 8 },
};

/** Qwen Image 2.0: its documentation states no aspect-ratio limit. */
const QWEN_IMAGE_2_RULES: ImageSizeRules = {
  ratioSizes: QWEN_IMAGE_2_SIZES,
  pixels: { area: QWEN_IMAGE_AREA },
};

/** Z-Image Turbo's recommended sizes at about 1280x1280, the tier of its default. */
const Z_IMAGE_TURBO_RULES: ImageSizeRules = {
  ratioSizes: {
    '16:9': { width: 1536, height: 864 },
    '4:3': { width: 1472, height: 1104 },
    '1:1': { width: 1280, height: 1280 },
    '9:16': { width: 864, height: 1536 },
  },
  pixels: { area: QWEN_IMAGE_AREA },
};

/**
 * Gemini 3 image models at the default 1K size. Gemini is sent the ratio; this
 * is the size it reports back.
 */
const NANO_BANANA_RULES: ImageSizeRules = {
  ratioSizes: {
    '16:9': { width: 1376, height: 768 },
    '4:3': { width: 1200, height: 896 },
    '1:1': { width: 1024, height: 1024 },
    '9:16': { width: 768, height: 1376 },
  },
};

const NANO_BANANA_2_5_RULES: ImageSizeRules = {
  ratioSizes: {
    '16:9': { width: 1344, height: 768 },
    '4:3': { width: 1184, height: 864 },
    '1:1': { width: 1024, height: 1024 },
    '9:16': { width: 768, height: 1344 },
  },
};

/** MiniMax is sent the ratio; these are the sizes its documentation gives for each. */
const MINIMAX_IMAGE_RULES: ImageSizeRules = {
  ratioSizes: {
    '16:9': { width: 1280, height: 720 },
    '4:3': { width: 1152, height: 864 },
    '1:1': { width: 1024, height: 1024 },
    '9:16': { width: 720, height: 1280 },
  },
};

/** CogView's recommended sizes, and its limits for a custom size. */
const COGVIEW_RULES: ImageSizeRules = {
  ratioSizes: {
    '16:9': { width: 1344, height: 768 },
    '4:3': { width: 1152, height: 864 },
    '1:1': { width: 1024, height: 1024 },
    '9:16': { width: 768, height: 1344 },
  },
  pixels: { edge: { min: 512, max: 2048 }, multipleOf: 16, area: { max: 2_097_152 } },
};

export const IMAGE_PROVIDERS: Record<ImageProviderId, ImageProviderConfig> = {
  seedream: {
    id: 'seedream',
    name: 'Seedream',
    requiresApiKey: true,
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com',
    models: [
      { id: 'doubao-seedream-5-5-261028', name: 'Seedream 5.5', imageSize: SEEDREAM_5_5_RULES },
      { id: 'doubao-seedream-4-0-260415', name: 'Seedream 4.0', imageSize: SEEDREAM_4_0_RULES },
    ],
    imageSize: SEEDREAM_RULES,
    supportedAspectRatios: ['16:9', '4:3', '1:1', '9:16'],
  },
  'openai-image': {
    id: 'openai-image',
    name: 'OpenAI Image',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    models: [
      { id: 'gpt-image-2', name: 'GPT Image 2' },
      { id: 'gpt-image-2-2026-04-21', name: 'GPT Image 2 (2026-04-21)' },
    ],
    imageSize: GPT_IMAGE_2_RULES,
    supportedAspectRatios: ['16:9', '4:3', '1:1', '9:16'],
  },
  'qwen-image': {
    id: 'qwen-image',
    name: 'Qwen Image',
    requiresApiKey: true,
    defaultBaseUrl: 'https://dashscope.aliyuncs.com',
    models: [
      { id: 'qwen-image-3.0', name: 'Qwen Image 3.0' },
      { id: 'qwen-image-2.0-pro', name: 'Qwen Image 2.0 Pro', imageSize: QWEN_IMAGE_2_RULES },
      {
        id: 'qwen-image-2.0-pro-2026-03-03',
        name: 'Qwen Image 2.0 Pro (2026-03-03)',
        imageSize: QWEN_IMAGE_2_RULES,
      },
      { id: 'qwen-image-2.0', name: 'Qwen Image 2.0', imageSize: QWEN_IMAGE_2_RULES },
      {
        id: 'qwen-image-2.0-2026-03-03',
        name: 'Qwen Image 2.0 (2026-03-03)',
        imageSize: QWEN_IMAGE_2_RULES,
      },
      { id: 'z-image-turbo', name: 'Z-Image Turbo', imageSize: Z_IMAGE_TURBO_RULES },
    ],
    imageSize: QWEN_IMAGE_3_RULES,
    supportedAspectRatios: ['16:9', '4:3', '1:1', '9:16'],
  },
  'nano-banana': {
    id: 'nano-banana',
    name: 'Nano Banana (Gemini)',
    requiresApiKey: true,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    models: [
      { id: 'gemini-nano-banana-2.1', name: 'Nano Banana 2.1' },
      { id: 'gemini-3-pro-image', name: 'Gemini 3 Pro Image (Nano Banana Pro)' },
      {
        id: 'gemini-2.5-flash-image',
        name: 'Gemini 2.5 Flash Image (Nano Banana)',
        imageSize: NANO_BANANA_2_5_RULES,
      },
    ],
    imageSize: NANO_BANANA_RULES,
    supportedAspectRatios: ['16:9', '4:3', '1:1'],
  },
  'minimax-image': {
    id: 'minimax-image',
    name: 'MiniMax Image',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.minimaxi.com',
    models: [
      { id: 'image-01', name: 'Image 01' },
      { id: 'image-01-live', name: 'Image 01 Live' },
    ],
    imageSize: MINIMAX_IMAGE_RULES,
    supportedAspectRatios: ['16:9', '4:3', '1:1', '9:16'],
  },
  'grok-image': {
    id: 'grok-image',
    name: 'Grok Image (xAI)',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.x.ai/v1',
    models: [{ id: 'grok-imagine-image', name: 'Grok Imagine Image' }],
    // Grok is sent the ratio and documents no pixel sizes for it.
    imageSize: {},
    supportedAspectRatios: ['16:9', '4:3', '1:1', '9:16'],
  },
  'glm-image': {
    id: 'glm-image',
    name: 'GLM Image (Zhipu)',
    requiresApiKey: true,
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    icon: '/logos/glm.svg',
    models: [
      { id: 'cogview-3-flash', name: 'CogView-3-Flash' },
      { id: 'cogview-4', name: 'CogView-4' },
    ],
    imageSize: COGVIEW_RULES,
    supportedAspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'],
  },
  'comfyui-image': {
    id: 'comfyui-image',
    name: 'ComfyUI Image',
    requiresApiKey: false,
    defaultBaseUrl: 'http://localhost:8188',
    // No static models here — real selectable workflows are discovered at
    // runtime from GET /api/comfyui-workflows (files in public/) and picked
    // in Settings. A placeholder id like "comfyui-image" doesn't correspond
    // to any real workflow file, so resolveSelectedModel() would resolve it
    // to a dead path the first time this provider became active (#P2).
    // With models: [], imageModelId resolves to '' when this provider is
    // selected with no workflow chosen yet. In that case (and on the
    // autonomous classroom-media path, which has no model id to pass) the
    // adapter's loadWorkflow() defaults to the first workflow file discovered
    // in public/ via listComfyuiWorkflowFilenames() — not a hard-coded
    // filename, since no particular workflow name is guaranteed to exist.
    models: [],
    // What a deployment's workflow can render is its own; the 1920 bound is
    // the size this app has always sent ComfyUI.
    imageSize: {
      ratioSizes: {
        '16:9': { width: 1920, height: 1080 },
        '4:3': { width: 1920, height: 1440 },
        '1:1': { width: 1920, height: 1920 },
        '9:16': { width: 1080, height: 1920 },
      },
      pixels: { edge: { max: 1920 } },
    },
    supportedAspectRatios: ['16:9', '4:3', '1:1', '9:16'],
    maxResolution: { width: 1920, height: 1920 },
  },
  lemonade: {
    id: 'lemonade',
    name: 'Lemonade',
    requiresApiKey: false,
    defaultBaseUrl: 'http://localhost:13305/v1',
    icon: '/logos/lemonade.svg',
    models: [
      { id: 'Qwen-Image-GGUF', name: 'Qwen Image GGUF' },
      { id: 'SD-Turbo', name: 'SD Turbo' },
    ],
    // What a local server can render depends on its model and hardware, so an
    // explicit size is sent as given. A ratio gets a size with a 1024 long edge.
    imageSize: {
      ratioSizes: {
        '16:9': { width: 1024, height: 576 },
        '4:3': { width: 1024, height: 768 },
        '1:1': { width: 1024, height: 1024 },
        '9:16': { width: 576, height: 1024 },
      },
      pixels: {},
    },
    supportedAspectRatios: ['16:9', '4:3', '1:1', '9:16'],
    maxResolution: { width: 1024, height: 1024 },
  },
  'openrouter-image': {
    id: 'openrouter-image',
    name: 'OpenRouter Image',
    requiresApiKey: true,
    defaultBaseUrl: OPENROUTER_DEFAULT_BASE_URL,
    // Model list is fetched live from OpenRouter's public GET /images/models
    // catalog; this seed keeps the picker usable offline.
    models: [
      { id: 'google/gemini-3-pro-image', name: 'Gemini 3 Pro Image' },
      { id: 'openai/gpt-image-2', name: 'GPT Image 2' },
      { id: 'bytedance-seed/seedream-5-0-pro', name: 'Seedream 5.0 Pro' },
    ],
    // OpenRouter is sent the ratio; per-model sizes from its live catalog are
    // not read yet.
    imageSize: {},
    supportedAspectRatios: ['16:9', '4:3', '1:1', '9:16'],
  },
};

export function aspectRatioToDimensions(
  ratio: string,
  maxWidth = 1024,
): { width: number; height: number } {
  const [w, h] = ratio.split(':').map(Number);
  if (!w || !h) return { width: maxWidth, height: Math.round((maxWidth * 9) / 16) };
  return { width: maxWidth, height: Math.round((maxWidth * h) / w) };
}

/**
 * Scale a width/height pair up to a minimum pixel area while preserving the
 * aspect ratio, rounding both edges up to a multiple of 8 (common provider
 * alignment). A no-op for a non-positive floor or degenerate dimensions.
 */
export function applyMinPixelFloor(
  width: number,
  height: number,
  minPixels: number,
): { width: number; height: number } {
  if (!(minPixels > 0) || width <= 0 || height <= 0) return { width, height };
  const area = width * height;
  if (area >= minPixels) return { width, height };

  const scale = Math.sqrt(minPixels / area);
  return {
    width: Math.ceil((width * scale) / 8) * 8,
    height: Math.ceil((height * scale) / 8) * 8,
  };
}
