/**
 * OpenAI Image Generation Adapter
 *
 * Uses the OpenAI Images API.
 * Endpoint: https://api.openai.com/v1/images/generations
 */

import type {
  ImageGenerationConfig,
  ImageGenerationOptions,
  ImageGenerationResult,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { connectivityHttpFailure, connectivityTransportFailure } from '../probe-auth';
import { assertNotRedirected } from '../redirect-guard';
import { requireModel } from '../require-model';

const DEFAULT_MODEL = 'gpt-image-2';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const ASPECT_RATIO_SIZES: Record<
  NonNullable<ImageGenerationOptions['aspectRatio']>,
  { width: number; height: number }
> = {
  '16:9': { width: 1344, height: 768 },
  '4:3': { width: 1152, height: 896 },
  '1:1': { width: 1024, height: 1024 },
  '9:16': { width: 768, height: 1344 },
  '3:4': { width: 896, height: 1152 },
};

function normalizeBaseUrl(baseUrl?: string): string {
  return (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
}

function resolveDimensions(options: ImageGenerationOptions): { width: number; height: number } {
  if (options.width || options.height) {
    return { width: options.width || 1024, height: options.height || 1024 };
  }
  if (options.aspectRatio && ASPECT_RATIO_SIZES[options.aspectRatio]) {
    return ASPECT_RATIO_SIZES[options.aspectRatio];
  }
  return { width: 1024, height: 1024 };
}

function authHeaders(apiKey?: string): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

export async function testOpenAIImageConnectivity(
  config: ImageGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const isCustomBaseUrl = baseUrl !== DEFAULT_BASE_URL;
  const fetchImpl = mediaFetchFor(config);
  const headers = authHeaders(config.apiKey);
  const model = config.model || (isCustomBaseUrl ? undefined : DEFAULT_MODEL);

  if (model) {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/models/${encodeURIComponent(model)}`, {
        redirect: 'manual',
        headers,
      });
    } catch (err) {
      return connectivityTransportFailure('OpenAI Image', err);
    }
    await response.body?.cancel().catch(() => undefined);

    if (response.ok) {
      return { success: true, message: 'Connected to OpenAI Image' };
    }
    if (response.status === 404 && !isCustomBaseUrl) {
      return {
        success: false,
        message: `OpenAI Image model not found: ${model}`,
      };
    }
    if (!isCustomBaseUrl || (response.status !== 404 && response.status !== 405)) {
      return connectivityHttpFailure('OpenAI Image', response.status);
    }
  }

  // Many third-party OpenAI-compatible image gateways do not implement
  // GET /models/<id> (returning 404/405 even when /images/generations works);
  // fall back to GET /models without issuing a paid image-generation call.
  let listResponse: Response;
  try {
    listResponse = await fetchImpl(`${baseUrl}/models`, {
      redirect: 'manual',
      headers,
    });
  } catch (err) {
    return connectivityTransportFailure('OpenAI Image', err);
  }
  await listResponse.body?.cancel().catch(() => undefined);

  if (listResponse.ok) {
    return { success: true, message: 'Connected to OpenAI Image' };
  }
  return connectivityHttpFailure('OpenAI Image', listResponse.status);
}

export async function generateWithOpenAIImage(
  config: ImageGenerationConfig,
  options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const model = requireModel(config.model, 'OpenAI Image');
  const { width, height } = resolveDimensions(options);

  const response = await mediaFetchFor(config)(`${baseUrl}/images/generations`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(config.apiKey),
    },
    body: JSON.stringify({
      model,
      prompt: options.prompt,
      n: 1,
      size: `${width}x${height}`,
    }),
  });

  assertNotRedirected(response, 'OpenAI Image');

  if (!response.ok) {
    const text = await response.text().catch(() => response.statusText);
    throw new Error(`OpenAI image generation failed (${response.status}): ${text}`);
  }

  const data = await response.json();
  const imageData = data.data?.[0];
  if (!imageData?.url && !imageData?.b64_json) {
    throw new Error('OpenAI Image returned empty image response');
  }

  return {
    url: imageData.url,
    base64: imageData.b64_json,
    width,
    height,
  };
}
