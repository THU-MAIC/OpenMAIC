/**
 * Seedream (ByteDance / Doubao / Ark) Image Generation Adapter
 *
 * Uses OpenAI-compatible synchronous API format.
 * Endpoint: https://ark.cn-beijing.volces.com/api/v3/images/generations
 *
 * Supported models:
 * - doubao-seedream-5-5-261028
 * - doubao-seedream-4-0-260415
 *
 * API docs: https://docs.volcengine.com/docs/ark/image-generation-api
 */

import type {
  ImageGenerationConfig,
  ImageGenerationOptions,
  ImageGenerationResult,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { probeAuth } from '../probe-auth';
import { assertNotRedirected } from '../redirect-guard';
import { requireModel } from '../require-model';
import { appAttributionHeaders } from '@/lib/config/app-attribution';

const DEFAULT_MODEL = 'doubao-seedream-5-5-261028';
const DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com';

/**
 * Resolves the Ark API root. A bare host (e.g. the default
 * `https://ark.cn-beijing.volces.com`) gets the standard `/api/v3` appended; a
 * baseUrl that already carries an `/api/...` path (e.g. a token plan's
 * `https://ark.cn-beijing.volces.com/api/plan/v3`) or ends in a version segment
 * (e.g. a gateway route such as `https://gateway.example/ark/v3`) is used
 * verbatim. Trailing slashes are trimmed.
 */
function resolveArkRoot(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return /\/api\//.test(trimmed) || /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/api/v3`;
}

/**
 * Seedream's `size`: the width x height the request was sized to (checked
 * against the model's limits before the call), or the 2K size tier when it
 * names none.
 */
function resolveSeedreamSize(options: ImageGenerationOptions): string {
  if (options.width && options.height) return `${options.width}x${options.height}`;
  return '2K';
}

/**
 * Lightweight connectivity test — validates API key by making a minimal
 * request that triggers auth check. 401/403 means key invalid.
 */
export async function testSeedreamConnectivity(
  config: ImageGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  const baseUrl = config.baseUrl || DEFAULT_BASE_URL;
  const url = `${resolveArkRoot(baseUrl)}/images/generations`;
  return probeAuth({
    providerName: 'Seedream',
    request: () =>
      mediaFetchFor(config)(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
          ...appAttributionHeaders(url),
        },
        body: JSON.stringify({
          model: config.model || DEFAULT_MODEL,
          prompt: '',
          size: '1x1',
        }),
      }),
  });
}

export async function generateWithSeedream(
  config: ImageGenerationConfig,
  options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
  const baseUrl = config.baseUrl || DEFAULT_BASE_URL;

  const url = `${resolveArkRoot(baseUrl)}/images/generations`;
  const response = await mediaFetchFor(config)(url, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
      ...appAttributionHeaders(url),
    },
    body: JSON.stringify({
      model: requireModel(config.model, 'Seedream'),
      prompt: options.prompt,
      size: resolveSeedreamSize(options),
      watermark: false,
    }),
  });

  assertNotRedirected(response, 'Seedream');

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Seedream generation failed (${response.status}): ${text}`);
  }

  const data = await response.json();

  // OpenAI-compatible response format: { data: [{ url, b64_json, ... }] }
  const imageData = data.data?.[0];
  if (!imageData) {
    throw new Error('Seedream returned empty response');
  }

  return {
    url: imageData.url,
    base64: imageData.b64_json,
    width: options.width || 1024,
    height: options.height || 1024,
  };
}
