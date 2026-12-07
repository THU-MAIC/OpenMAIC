/**
 * Media (Image & Video) Generation Provider Type Definitions
 *
 * Unified types for image generation and video generation
 * with extensible architecture to support multiple providers.
 *
 * Currently Supported Image Providers:
 * - Seedream (ByteDance SDXL-based image generation)
 * - OpenAI Image (GPT Image API)
 * - Qwen Image (Alibaba Cloud Wanx image generation)
 * - Nano Banana (Lightweight image generation via Banana.dev)
 *
 * Currently Supported Video Providers (Phase 2):
 * - Seedance (ByteDance video generation)
 * - Kling (Kuaishou video generation)
 * - HappyHorse (Alibaba Cloud Model Studio video generation)
 *
 * HOW TO ADD A NEW PROVIDER:
 *
 * Step 1: Add provider ID to the union type
 *   - For Image: Add to ImageProviderId below
 *   - For Video: Add to VideoProviderId below
 *
 * Step 2: Add the provider's catalog entry
 *   - Define provider metadata (name, icon, aspect ratios, styles, etc.)
 *   - Add to IMAGE_PROVIDERS (image-providers.ts) or VIDEO_PROVIDERS
 *     (video-providers.ts). These catalogs are browser-safe: plain data only,
 *     never an adapter import.
 *
 * Step 3: Implement the adapter and register it on the server
 *   - Implement the API calls in lib/media/adapters/<provider>-adapter.ts
 *   - For async task-based providers, use runPolledTask from lib/media/polled-task.ts
 *   - Add an entry pairing the catalog entry with the adapter to
 *     IMAGE_REGISTRY (lib/server/media/image-registry.ts) or VIDEO_REGISTRY
 *     (lib/server/media/video-registry.ts)
 *
 * Step 4: Add i18n translations
 *   - Add provider name translations in lib/i18n.ts
 *   - Format: `provider{ProviderName}Image` or `provider{ProviderName}Video`
 *
 * Step 5 (Optional): Add provider-specific options
 *   - Extend ImageGenerationOptions or VideoGenerationOptions as needed
 *   - Document provider-specific parameters in JSDoc
 *
 * Example: Adding DALL-E Image Provider
 * =======================================
 * 1. Add 'dall-e' to ImageProviderId union type
 * 2. In image-providers.ts:
 *    IMAGE_PROVIDERS['dall-e'] = {
 *      id: 'dall-e',
 *      name: 'DALL-E',
 *      requiresApiKey: true,
 *      defaultBaseUrl: 'https://api.openai.com/v1',
 *      icon: '/openai.svg',
 *      supportedAspectRatios: ['1:1', '16:9', '9:16'],
 *      supportedStyles: ['natural', 'vivid'],
 *      maxResolution: { width: 1024, height: 1024 }
 *    }
 * 3. In lib/server/media/image-registry.ts:
 *    'dall-e': {
 *      catalog: IMAGE_PROVIDERS['dall-e'],
 *      adapter: { generate: generateWithDallE, testConnectivity: testDallEConnectivity },
 *    },
 * 4. In i18n.ts:
 *    providerDallEImage: 'DALL-E' / 'DALL-E 图像生成'
 */

// ============================================================================
// Image Generation Types
// ============================================================================

/**
 * Image Provider IDs
 *
 * Add new image providers here as union members.
 * Keep in sync with IMAGE_PROVIDERS (image-providers.ts) and IMAGE_REGISTRY.
 */
export type ImageProviderId =
  | 'seedream'
  | 'openai-image'
  | 'qwen-image'
  | 'nano-banana'
  | 'minimax-image'
  | 'grok-image'
  | 'glm-image'
  | 'comfyui-image'
  | 'openrouter-image'
  | 'lemonade';
// Add new image providers below (uncomment and modify):
// | 'dall-e'
// | 'midjourney'
// | 'stable-diffusion'

/**
 * Image Provider Configuration
 *
 * Describes the capabilities and metadata of an image generation provider.
 * Used to populate UI controls and validate generation requests.
 */
/** Model metadata for an image generation model */
export interface ImageModelInfo {
  /** Model identifier passed to the API */
  id: string;
  /** Human-readable display name */
  name: string;
}

/** The aspect ratios an image request may name. */
export type ImageAspectRatio = '16:9' | '4:3' | '1:1' | '9:16';

/** A size in pixels. */
export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * The sizes one image model takes, checked before any provider call
 * (`validateImageSize` in lib/media/image-size-rules.ts).
 */
export interface ImageSizeRules {
  /**
   * The size a request that names only an aspect ratio is sent at: the model's
   * documented size for each ratio. Absent for a model whose documentation
   * gives no pixel sizes; it is sent the ratio, and its output size is not
   * known.
   */
  ratioSizes?: Readonly<Record<ImageAspectRatio, ImageDimensions>>;
  /**
   * Limits on an explicit width × height. Absent: the model is sent an aspect
   * ratio, never a pixel size, and a request naming a width or height is
   * rejected. `{}`: any explicit size in whole pixels is sent as given.
   */
  pixels?: {
    /** Total pixels (width × height). */
    area?: { min?: number; max?: number };
    /** Each edge. */
    edge?: { min?: number; max?: number };
    /** Both edges must be a multiple of this. */
    multipleOf?: number;
    /** The long edge divided by the short edge, at most. */
    maxRatio?: number;
  };
}

/** A catalog image model, with its own size rules where they differ from its provider's. */
export interface ImageCatalogModel extends ImageModelInfo {
  imageSize?: ImageSizeRules;
}

export interface ImageProviderConfig {
  /** Unique provider identifier */
  id: ImageProviderId;
  /** Human-readable provider name */
  name: string;
  /** Whether the provider requires an API key for authentication */
  requiresApiKey: boolean;
  /** Default API base URL (can be overridden in user settings) */
  defaultBaseUrl?: string;
  /** Path to provider icon asset */
  icon?: string;
  /** Available models for this provider */
  models: ImageCatalogModel[];
  /** The sizes a model without its own `imageSize` takes. */
  imageSize: ImageSizeRules;
  /** Aspect ratios supported by this provider */
  supportedAspectRatios: Array<'16:9' | '4:3' | '1:1' | '9:16' | '3:4'>;
  /** Optional artistic styles supported by this provider */
  supportedStyles?: string[];
  /** Maximum supported output resolution */
  maxResolution?: {
    width: number;
    height: number;
  };
}

/**
 * Image Generation Configuration
 *
 * Runtime configuration for making image generation API calls.
 * Combines provider selection with authentication credentials.
 */
/**
 * The `fetch`-shaped transport a media adapter issues every provider request
 * with. Server callers pass the pinned provider transport
 * (`lib/server/media-provider-fetch.ts`); left unset, adapters use the global
 * `fetch`.
 */
export type MediaProviderFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface ImageGenerationConfig {
  /** Which image provider to use */
  providerId: ImageProviderId;
  /** API key for authentication */
  apiKey: string;
  /** Optional override for the provider's base URL */
  baseUrl?: string;
  /** Optional model ID override (uses provider default if omitted) */
  model?: string;
  /** Transport for provider requests (see {@link MediaProviderFetch}). */
  fetchImpl?: MediaProviderFetch;
}

/**
 * Image Generation Options
 *
 * Parameters for a single image generation request.
 * Passed alongside ImageGenerationConfig to the provider.
 */
export interface ImageGenerationOptions {
  /** Text prompt describing the desired image */
  prompt: string;
  /** Optional negative prompt to exclude undesired elements */
  negativePrompt?: string;
  /** Desired output width in pixels */
  width?: number;
  /** Desired output height in pixels */
  height?: number;
  /** Desired aspect ratio (provider will calculate dimensions if width/height not set) */
  aspectRatio?: ImageAspectRatio;
  /** Optional artistic style (must be supported by the chosen provider) */
  style?: string;
  /** Owning stage, for server-side attribution of a generation call. */
  stageId?: string;
  /** Cancel server-side provider I/O (agent runtime / background callers). */
  signal?: AbortSignal;
}

/**
 * Image Generation Result
 *
 * The output of a successful image generation request.
 * Contains either a URL or base64-encoded image data (or both).
 */
export interface ImageGenerationResult {
  /** URL to the generated image (if hosted by the provider) */
  url?: string;
  /** Base64-encoded image data (if returned inline) */
  base64?: string;
  /**
   * Media type of the generated bytes, when the adapter knows it.
   *
   * An adapter that receives inline bytes picks this up from the provider's own
   * metadata, or from the container signature when the provider reports none.
   * It is the only signal for bytes whose URL would otherwise be the provider's
   * own link, so consumers that record or name the bytes use it instead of
   * assuming a type.
   */
  mimeType?: string;
  /** Width of the generated image in pixels */
  width: number;
  /** Height of the generated image in pixels */
  height: number;
}

// ============================================================================
// Video Generation Types (Phase 2)
// ============================================================================

/**
 * Video Provider IDs
 *
 * Add new video providers here as union members.
 * Keep in sync with VIDEO_PROVIDERS (video-providers.ts) and VIDEO_REGISTRY.
 */
export type VideoProviderId =
  | 'seedance'
  | 'kling'
  | 'minimax-video'
  | 'grok-video'
  | 'openrouter-video'
  | 'happyhorse';
// Add new video providers below (uncomment and modify):
// | 'runway'
// | 'pika'

/**
 * Video Provider Configuration
 *
 * Describes the capabilities and metadata of a video generation provider.
 * Used to populate UI controls and validate generation requests.
 */
/** Output resolutions a video model may accept. */
export type VideoResolution = '480p' | '720p' | '768p' | '1080p' | '2k' | '4k';

/** Aspect ratios a video model may accept; `adaptive` lets the model choose. */
export type VideoAspectRatio =
  | '16:9'
  | '4:3'
  | '1:1'
  | '9:16'
  | '3:4'
  | '21:9'
  | '3:2'
  | '2:3'
  | '5:2'
  | '4:5'
  | '5:4'
  | '9:21'
  | 'adaptive';

/**
 * The option values one video model accepts, checked before any provider call
 * (`validateVideoOptions` in lib/media/video-capabilities.ts).
 */
export interface VideoCapabilities {
  resolutions: readonly VideoResolution[];
  aspectRatios: readonly VideoAspectRatio[];
  /**
   * Whole seconds from `min` to `max`, plus any `extra` values: lengths
   * outside the range (5 or 10 s is `{ min: 5, max: 5, extra: [10] }`) or
   * values the provider gives a meaning of its own (e.g. `-1`). An `extra`
   * value is accepted only when a request names it; it is never a default.
   */
  durations: { min: number; max: number; extra?: readonly number[] };
  /** The value an unset field gets. Each one is in its own list above. */
  defaults: { resolution: VideoResolution; aspectRatio: VideoAspectRatio; duration: number };
  /** Limits on how the values combine; most models have none. */
  rules?: readonly VideoOptionRule[];
}

/** One value per video option field. */
export interface VideoOptionValues {
  resolution: VideoResolution;
  aspectRatio: VideoAspectRatio;
  duration: number;
}

/**
 * A limit on how option values combine: when the options, with defaults filled
 * in, have every value in `when`, each field in `allow` must take one of its
 * values (e.g. `{ when: { resolution: '1080p' }, allow: { duration: [6] } }`).
 */
export interface VideoOptionRule {
  when: Partial<VideoOptionValues>;
  allow: { [F in keyof VideoOptionValues]?: readonly VideoOptionValues[F][] };
}

/** Model metadata for a video generation model */
export interface VideoModelInfo extends ImageModelInfo {
  /**
   * Other ids that reach this same model (e.g. a token plan's alias). They
   * select these capabilities only; the configured id is what is sent.
   */
  aliases?: readonly string[];
  /** The values this model accepts. */
  videoCapabilities?: VideoCapabilities;
}

export interface VideoProviderConfig {
  /** Unique provider identifier */
  id: VideoProviderId;
  /** Human-readable provider name */
  name: string;
  /** Whether the provider requires an API key for authentication */
  requiresApiKey: boolean;
  /** Default API base URL (can be overridden in user settings) */
  defaultBaseUrl?: string;
  /** Path to provider icon asset */
  icon?: string;
  /** Available models for this provider */
  models: VideoModelInfo[];
  /**
   * The values a model without its own `videoCapabilities` accepts. A provider
   * that declares this is validated per model; one that does not keeps the
   * legacy normalization against the fields below.
   */
  videoCapabilities?: VideoCapabilities;
  /**
   * Legacy: aspect ratios supported by this provider.
   * @deprecated Declare `videoCapabilities` instead.
   */
  supportedAspectRatios?: VideoAspectRatio[];
  /**
   * Legacy: supported video durations in seconds.
   * @deprecated Declare `videoCapabilities` instead.
   */
  supportedDurations?: number[];
  /**
   * Legacy: supported output resolutions.
   * @deprecated Declare `videoCapabilities` instead.
   */
  supportedResolutions?: VideoResolution[];
  /**
   * Legacy: maximum video duration in seconds.
   * @deprecated Declare `videoCapabilities` instead.
   */
  maxDuration?: number;
}

/**
 * Video Generation Configuration
 *
 * Runtime configuration for making video generation API calls.
 * Combines provider selection with authentication credentials.
 */
export interface VideoGenerationConfig {
  /** Which video provider to use */
  providerId: VideoProviderId;
  /** API key for authentication */
  apiKey: string;
  /** Optional override for the provider's base URL */
  baseUrl?: string;
  /** Optional model ID override (uses provider default if omitted) */
  model?: string;
  /** Transport for provider requests (see {@link MediaProviderFetch}). */
  fetchImpl?: MediaProviderFetch;
  /**
   * Transport for downloading a finished clip from a provider-returned file
   * URI that may redirect to storage. It follows redirects, re-validating
   * every hop and dropping credential headers on a cross-origin hop
   * (`lib/server/media-provider-fetch.ts`). Left unset, the download uses
   * `fetchImpl` and refuses redirects.
   */
  downloadFetchImpl?: MediaProviderFetch;
}

/**
 * Video Generation Options
 *
 * Parameters for a single video generation request.
 * Passed alongside VideoGenerationConfig to the provider.
 */
export interface VideoGenerationOptions {
  /** Text prompt describing the desired video */
  prompt: string;
  /** Desired video duration in seconds */
  duration?: number;
  /** Desired aspect ratio */
  aspectRatio?: VideoAspectRatio;
  /** Desired output resolution */
  resolution?: VideoResolution;
  /** Owning stage, for server-side attribution of a generation call. */
  stageId?: string;
  /** Cancel server-side provider I/O (agent runtime / background callers). */
  signal?: AbortSignal;
}

/**
 * Video Generation Result
 *
 * The output of a successful video generation request.
 * Contains the URL to the generated video along with metadata.
 */
export interface VideoGenerationResult {
  /** URL to the generated video */
  url: string;
  /** Duration of the generated video in seconds */
  duration: number;
  /** Width of the generated video in pixels */
  width: number;
  /** Height of the generated video in pixels */
  height: number;
  /** Optional URL to a poster/thumbnail image for the video */
  poster?: string;
}

// ============================================================================
// Shared / Cross-cutting Types
// ============================================================================

/**
 * Media Generation Request
 *
 * A unified request type used by the whiteboard/canvas to request
 * media generation. Maps to either image or video generation internally.
 */
export interface MediaGenerationRequest {
  /** Type of media to generate */
  type: 'image' | 'video';
  /** Text prompt describing the desired media */
  prompt: string;
  /** Identifier for the target element on the canvas (e.g. "gen_img_1") */
  elementId: string;
  /** Desired aspect ratio */
  aspectRatio?: '16:9' | '4:3' | '1:1' | '9:16';
  /** Optional artistic style hint */
  style?: string;
}
