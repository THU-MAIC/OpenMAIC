/**
 * Grok (xAI) Video Generation Adapter
 *
 * Async task pattern: submit → poll → return video URL.
 *
 * REST endpoints:
 * - Submit: POST /v1/videos/generations
 * - Poll:   GET  /v1/videos/{request_id}
 *
 * Supported models:
 * - grok-imagine-video  ($0.05/sec)
 *
 * Authentication: Bearer token via Authorization header
 *
 * API docs (docs.x.ai redirects here):
 * https://docs.grok.com/developers/rest-api-reference/inference/videos
 * The option values each model accepts are declared in video-providers.ts and
 * checked before any call; this adapter sends the fields that are set and
 * leaves the others to Grok's defaults.
 */

import type {
  MediaProviderFetch,
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { estimateVideoDimensions } from '../video-dimensions';
import { probeAuth } from '../probe-auth';
import { runPolledTask, type PolledTaskControl } from '../polled-task';
import { assertNotRedirected } from '../redirect-guard';
import { requireModel } from '../require-model';

const DEFAULT_MODEL = 'grok-imagine-video';
const DEFAULT_BASE_URL = 'https://api.x.ai/v1';
const POLL_INTERVAL_MS = 10_000; // 10 seconds
const MAX_POLL_ATTEMPTS = 60; // 10 minutes max
/**
 * The length a request without one was submitted with (the catalog default),
 * used when neither the result nor the request names one.
 */
const DEFAULT_DURATION = 6;

/**
 * The output size, estimated: Grok's result names no width or height. The
 * short side is 720 for 720p and 480 otherwise (Grok's default), so a resumed
 * task that stored another value, which was never sent, still reports one.
 */
function estimateDimensions(options: VideoGenerationOptions): { width: number; height: number } {
  return estimateVideoDimensions(options.resolution === '720p' ? 720 : 480, options.aspectRatio);
}

/** Common headers for all Grok Video API calls */
function apiHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
}

// ---------------------------------------------------------------------------
// REST types
// ---------------------------------------------------------------------------

interface GrokVideoSubmitResponse {
  request_id: string;
}

interface GrokVideoPollResponse {
  status: string; // "pending" | "done" | "failed"
  progress?: number; // 0-100
  video?: {
    url: string;
    duration: number;
    respect_moderation?: boolean;
  };
  model?: string;
}

// ---------------------------------------------------------------------------
// Connectivity test
// ---------------------------------------------------------------------------

/**
 * Lightweight connectivity test — validates API key by making a minimal
 * request that triggers auth check. 401/403 means key invalid.
 */
export async function testGrokVideoConnectivity(
  config: VideoGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  const baseUrl = config.baseUrl || DEFAULT_BASE_URL;
  return probeAuth({
    providerName: 'Grok Video',
    request: () =>
      mediaFetchFor(config)(`${baseUrl}/videos/generations`, {
        method: 'POST',
        redirect: 'manual',
        headers: apiHeaders(config.apiKey),
        body: JSON.stringify({
          model: config.model || DEFAULT_MODEL,
          prompt: '',
        }),
      }),
  });
}

// ---------------------------------------------------------------------------
// Submit
// ---------------------------------------------------------------------------

async function submitVideoGeneration(
  fetchImpl: MediaProviderFetch,
  baseUrl: string,
  apiKey: string,
  model: string,
  options: VideoGenerationOptions,
): Promise<string> {
  const body: Record<string, unknown> = {
    model,
    prompt: options.prompt,
  };

  if (options.duration) body.duration = options.duration;
  if (options.aspectRatio) body.aspect_ratio = options.aspectRatio;
  if (options.resolution) body.resolution = options.resolution;

  const response = await fetchImpl(`${baseUrl}/videos/generations`, {
    method: 'POST',
    redirect: 'manual',
    headers: apiHeaders(apiKey),
    body: JSON.stringify(body),
  });

  assertNotRedirected(response, 'Grok Video');

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Grok video submit failed (${response.status}): ${text}`);
  }

  const data = (await response.json()) as GrokVideoSubmitResponse;
  if (!data.request_id) {
    throw new Error('Grok video returned empty request_id');
  }

  return data.request_id;
}

// ---------------------------------------------------------------------------
// Poll
// ---------------------------------------------------------------------------

async function pollVideoStatus(
  fetchImpl: MediaProviderFetch,
  baseUrl: string,
  apiKey: string,
  requestId: string,
): Promise<GrokVideoPollResponse> {
  const response = await fetchImpl(`${baseUrl}/videos/${requestId}`, {
    method: 'GET',
    redirect: 'manual',
    headers: apiHeaders(apiKey),
  });

  assertNotRedirected(response, 'Grok Video');

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Grok video poll failed (${response.status}): ${text}`);
  }

  return response.json() as Promise<GrokVideoPollResponse>;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function generateWithGrokVideo(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
  control?: PolledTaskControl,
): Promise<VideoGenerationResult> {
  const model = requireModel(config.model, 'Grok Video');
  const baseUrl = config.baseUrl || DEFAULT_BASE_URL;

  return runPolledTask<VideoGenerationResult>({
    submit: async () => ({
      status: 'submitted',
      taskId: await submitVideoGeneration(
        mediaFetchFor(config),
        baseUrl,
        config.apiKey,
        model,
        options,
      ),
    }),
    poll: async (requestId) => {
      const result = await pollVideoStatus(
        mediaFetchFor(config),
        baseUrl,
        config.apiKey,
        requestId,
      );

      if (result.status === 'done') {
        if (!result.video?.url) {
          throw new Error('Grok video task completed but no video URL returned');
        }
        const { width, height } = estimateDimensions(options);
        return {
          status: 'done',
          result: {
            url: result.video.url,
            duration: result.video.duration || options.duration || DEFAULT_DURATION,
            width,
            height,
          },
        };
      }

      if (result.status === 'failed') {
        return {
          status: 'failed',
          message: `Grok video generation failed: ${JSON.stringify(result)}`,
        };
      }

      return { status: 'pending' };
    },
    intervalMs: POLL_INTERVAL_MS,
    maxAttempts: MAX_POLL_ATTEMPTS,
    label: 'Grok video generation',
    control,
    formatTimeout: ({ taskId, elapsedMs }) =>
      `Grok video generation timed out after ${elapsedMs / 1000}s (request: ${taskId})`,
  });
}
