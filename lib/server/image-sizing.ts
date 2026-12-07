/**
 * Server-side sizing of an image generation request: aspect ratio → pixels,
 * when the caller only expressed a ratio.
 *
 * Both server paths that generate images must call this — `/api/generate/image`
 * and the classroom generator.
 */
import { aspectRatioToDimensions } from '@/lib/media/image-providers';
import { createLogger } from '@/lib/logger';
import type { ImageGenerationOptions } from '@/lib/media/types';

const log = createLogger('ImageSizing');

/** Edge the adapters fall back to when a request carries no explicit size. */
export const DEFAULT_IMAGE_EDGE = 1024;

export interface ImageSizeConstraints {
  providerId?: string;
  modelId?: string;
}

const GPT_IMAGE_2_SQUARE = { width: 1024, height: 1024 };
const GPT_IMAGE_2_LANDSCAPE = { width: 1536, height: 1024 };
const GPT_IMAGE_2_PORTRAIT = { width: 1024, height: 1536 };

function resolveGPTImage2Size(width: number, height: number) {
  if (width > height) return GPT_IMAGE_2_LANDSCAPE;
  if (height > width) return GPT_IMAGE_2_PORTRAIT;
  return GPT_IMAGE_2_SQUARE;
}

/**
 * Return a copy of `options` with `width`/`height` resolved. Never mutates the
 * input.
 */
export function resolveImageSize<T extends ImageGenerationOptions>(
  options: T,
  constraints?: ImageSizeConstraints,
): T {
  const resolved = { ...options };

  if (!resolved.width && !resolved.height && resolved.aspectRatio) {
    const dims = aspectRatioToDimensions(resolved.aspectRatio);
    resolved.width = dims.width;
    resolved.height = dims.height;
  }

  // GPT Image 2 accepts the OpenAI Images API's canonical square, landscape,
  // and portrait dimensions. In particular, a generic 1024x576 16:9 request
  // is rejected. Keep the normalization model-scoped so providers with
  // arbitrary-size APIs retain the requested aspect ratio.
  if (
    constraints?.providerId === 'openai-image' &&
    constraints.modelId?.startsWith('gpt-image-2')
  ) {
    const requestedWidth = resolved.width || DEFAULT_IMAGE_EDGE;
    const requestedHeight = resolved.height || DEFAULT_IMAGE_EDGE;
    const normalized = resolveGPTImage2Size(requestedWidth, requestedHeight);
    if (normalized.width !== requestedWidth || normalized.height !== requestedHeight) {
      resolved.width = normalized.width;
      resolved.height = normalized.height;
      log.info(
        `GPT Image 2 normalized ${requestedWidth}x${requestedHeight} ` +
          `to ${normalized.width}x${normalized.height}`,
      );
    }
  }

  return resolved;
}
