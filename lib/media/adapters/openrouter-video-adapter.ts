/**
 * OpenRouter Video Generation Adapter
 *
 * OpenRouter's dedicated video endpoint — one key for every hosted video model
 * (Veo, Kling, Runway, Seedance, Hailuo, Wan, Sora, Grok Imagine, ...).
 *
 * Async job pattern: submit → poll → download bytes.
 * - Submit:   POST /videos   { model, prompt, aspect_ratio?, duration?, resolution? }
 *             → 202 { id, polling_url, status }
 * - Poll:     GET  /videos/{jobId}
 *             → { id, status, unsigned_urls?, error? }
 *               status ∈ pending | in_progress | completed | failed | cancelled | expired
 * - Content:  GET  /videos/{jobId}/content?index=0 → video/mp4 bytes
 * - Catalog:  GET  /videos/models lists each model's supported options. See
 *             openrouter-video-catalog.ts for discovery before submission.
 *
 * Authentication: Authorization: Bearer <key>
 *
 * The finished clip is returned as a base64 data URL so nothing is written to
 * disk.
 *
 * API docs: https://openrouter.ai/docs/api-reference/overview
 */

import type {
  MediaProviderFetch,
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { readMp4VideoMetadata } from '../mp4-metadata';
import { MAX_PROVIDER_MEDIA_BYTES, readResponseBodyWithLimit } from '../bounded-download';
import { connectivityHttpFailure, connectivityTransportFailure } from '../probe-auth';
import { runPolledTask, type PollResult, type PolledTaskControl } from '../polled-task';
import { requireModel } from '../require-model';
import { openRouterBaseUrl, openRouterHeaders } from './openrouter-image-adapter';

const POLL_INTERVAL_MS = 10_000; // 10 seconds
const MAX_POLL_ATTEMPTS = 60; // 10 minutes max

/** Dimension defaults per aspect ratio, mirroring the other video adapters. */
function getDimensions(aspectRatio?: string): { width: number; height: number } {
  switch (aspectRatio) {
    case '9:16':
      return { width: 720, height: 1280 };
    case '1:1':
      return { width: 1080, height: 1080 };
    case '4:3':
      return { width: 1024, height: 768 };
    case '3:4':
      return { width: 768, height: 1024 };
    case '21:9':
      return { width: 1680, height: 720 };
    default:
      return { width: 1280, height: 720 }; // 16:9
  }
}

interface OpenRouterVideoJob {
  id?: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'expired';
  polling_url?: string;
  generation_id?: string;
  unsigned_urls?: string[];
  error?: string;
}

/** The job response has no duration or dimensions. Read them from the finished clip. */
async function downloadVideo(
  fetchImpl: MediaProviderFetch,
  baseUrl: string,
  apiKey: string,
  jobId: string,
  options: VideoGenerationOptions,
): Promise<VideoGenerationResult> {
  const response = await fetchImpl(
    `${baseUrl}/videos/${encodeURIComponent(jobId)}/content?index=0`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: 'manual',
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`OpenRouter video download failed (${response.status}): ${text}`);
  }
  const mimeType = response.headers.get('content-type') || 'video/mp4';
  const clip = await readResponseBodyWithLimit(response, {
    maxBytes: MAX_PROVIDER_MEDIA_BYTES,
    label: 'OpenRouter video download',
  });
  const metadata = readMp4VideoMetadata(clip) ?? {
    ...getDimensions(options.aspectRatio),
    // A gateway may return another format. Zero skips usage when the length is unknown.
    duration: options.duration && options.duration > 0 ? options.duration : 0,
  };
  return { url: `data:${mimeType};base64,${clip.toString('base64')}`, ...metadata };
}

/** Map a polled job onto the shared polled-task result union. */
async function resolveJob(
  fetchImpl: MediaProviderFetch,
  job: OpenRouterVideoJob,
  baseUrl: string,
  apiKey: string,
  options: VideoGenerationOptions,
): Promise<PollResult<VideoGenerationResult>> {
  switch (job.status) {
    case 'completed': {
      if (!job.id) throw new Error('OpenRouter returned a completed job without an id');
      return {
        status: 'done',
        result: await downloadVideo(fetchImpl, baseUrl, apiKey, job.id, options),
      };
    }
    case 'failed':
    case 'cancelled':
    case 'expired':
      return {
        status: 'failed',
        message: `OpenRouter video generation ${job.status}: ${job.error || 'no reason given'}`,
      };
    default:
      return { status: 'pending', detail: job.status };
  }
}

async function submitVideoJob(
  fetchImpl: MediaProviderFetch,
  baseUrl: string,
  apiKey: string,
  model: string,
  options: VideoGenerationOptions,
): Promise<OpenRouterVideoJob> {
  const body: Record<string, unknown> = { model, prompt: options.prompt };
  if (options.aspectRatio) body.aspect_ratio = options.aspectRatio;
  if (options.duration) body.duration = options.duration;
  if (options.resolution) body.resolution = options.resolution.replace(/k$/, 'K');

  const response = await fetchImpl(`${baseUrl}/videos`, {
    method: 'POST',
    headers: openRouterHeaders(apiKey),
    redirect: 'manual',
    body: JSON.stringify(body),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`OpenRouter video submit failed (${response.status}): ${text}`);
  }
  return response.json() as Promise<OpenRouterVideoJob>;
}

async function pollVideoJob(
  fetchImpl: MediaProviderFetch,
  baseUrl: string,
  apiKey: string,
  jobId: string,
  signal?: AbortSignal,
): Promise<OpenRouterVideoJob> {
  const response = await fetchImpl(`${baseUrl}/videos/${encodeURIComponent(jobId)}`, {
    method: 'GET',
    headers: openRouterHeaders(apiKey),
    redirect: 'manual',
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`OpenRouter video poll failed (${response.status}): ${text}`);
  }
  return response.json() as Promise<OpenRouterVideoJob>;
}

/**
 * Lightweight connectivity test — reads the key's own metadata. Costs nothing
 * and never starts a job.
 *
 * Deliberately NOT the `/videos/models` catalog: that answers 200
 * unauthenticated, so probing it would report success for an invalid key.
 * `GET /key` is the cheapest endpoint that actually rejects a bad key.
 */
export async function testOpenRouterVideoConnectivity(
  config: VideoGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  const baseUrl = openRouterBaseUrl(config.baseUrl);

  let response: Response;
  try {
    response = await mediaFetchFor(config)(`${baseUrl}/key`, {
      method: 'GET',
      redirect: 'manual',
      headers: openRouterHeaders(config.apiKey),
    });
  } catch (err) {
    return connectivityTransportFailure('OpenRouter', err);
  }
  await response.body?.cancel().catch(() => undefined);

  if (response.ok) {
    return {
      success: true,
      message: `Connected to OpenRouter (${config.model || 'no model selected'})`,
    };
  }

  if (response.status === 401 || response.status === 403) {
    return {
      success: false,
      message: `Invalid API key or unauthorized (${response.status}). Check your OpenRouter key.`,
    };
  }
  return connectivityHttpFailure('OpenRouter', response.status);
}

export async function generateWithOpenRouterVideo(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
  control?: PolledTaskControl,
): Promise<VideoGenerationResult> {
  const baseUrl = openRouterBaseUrl(config.baseUrl);
  const model = requireModel(config.model, 'OpenRouter Video');

  return runPolledTask<VideoGenerationResult>({
    submit: async () => {
      const job = await submitVideoJob(
        mediaFetchFor(config),
        baseUrl,
        config.apiKey,
        model,
        options,
      );
      if (!job.id) throw new Error('OpenRouter returned a video job without an id');
      // A job can already be terminal on submit; only 'pending'/'in_progress' waits.
      const resolved = await resolveJob(
        mediaFetchFor(config),
        job,
        baseUrl,
        config.apiKey,
        options,
      );
      return resolved.status === 'pending' ? { status: 'submitted', taskId: job.id } : resolved;
    },
    poll: async (jobId) => {
      const job = await pollVideoJob(
        mediaFetchFor(config),
        baseUrl,
        config.apiKey,
        jobId,
        options.signal,
      );
      // Poll responses may omit the id; keep the one we submitted with.
      return resolveJob(
        mediaFetchFor(config),
        { ...job, id: job.id || jobId },
        baseUrl,
        config.apiKey,
        options,
      );
    },
    intervalMs: POLL_INTERVAL_MS,
    maxAttempts: MAX_POLL_ATTEMPTS,
    label: 'OpenRouter video generation',
    control,
    // Cancelling a generation should stop the poll immediately, not after the
    // current 10s sleep elapses.
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
