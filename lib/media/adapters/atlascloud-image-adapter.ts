/**
 * Atlas Cloud Image Generation Adapter
 *
 * Atlas Cloud's model API: one key for image models from several vendors
 * (Seedream, ...). Async task pattern: submit → poll → image URL.
 * - Submit:  POST /api/v1/model/generateImage { model, prompt, size }
 *            → { code, data: { id, status, outputs } }
 * - Poll:    GET  /api/v1/model/prediction/{id}
 *            → { code, data: { id, status, outputs: [url], error } }
 *              status ∈ processing | completed | failed (and similar)
 * - Probe:   GET  /v1/models (needs a valid key)
 *
 * This is NOT the OpenAI-compatible `/v1/images/generations` shape; Atlas
 * Cloud's image and video models are only served by the task API above.
 *
 * Authentication: Authorization: Bearer <key>
 *
 * API docs: https://www.atlascloud.ai/docs
 */

import type {
  ImageGenerationConfig,
  ImageGenerationOptions,
  ImageGenerationResult,
  MediaProviderFetch,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { connectivityHttpFailure, connectivityTransportFailure } from '../probe-auth';
import { runPolledTask, type PollResult } from '../polled-task';
import { requireModel } from '../require-model';
import { ATLASCLOUD_MEDIA_DEFAULT_BASE_URL } from '../atlascloud-defaults';

const POLL_INTERVAL_MS = 2_000;
const MAX_POLL_ATTEMPTS = 90; // 3 minutes max

/**
 * Pixel sizes per aspect ratio, written the way Atlas Cloud takes them
 * (`WIDTH*HEIGHT`). All of them are in the size lists of the Seedream models
 * in the catalog; a custom model id that takes other sizes is not covered.
 */
const SIZES: Record<string, { width: number; height: number }> = {
  '16:9': { width: 2048, height: 1152 },
  '4:3': { width: 2368, height: 1776 },
  '1:1': { width: 2048, height: 2048 },
  '9:16': { width: 1152, height: 2048 },
};

function getDimensions(aspectRatio?: string): { width: number; height: number } {
  return SIZES[aspectRatio ?? ''] ?? SIZES['16:9'];
}

/**
 * Normalise a user-entered base URL to the API host.
 *
 * Atlas Cloud's LLM base URL (`.../v1`) is the one users already know, so
 * accept it, and the media root (`.../api/v1`), as well as the bare host.
 */
export function atlasCloudBaseUrl(baseUrl?: string): string {
  const raw = baseUrl?.trim() || ATLASCLOUD_MEDIA_DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, '').replace(/\/(api\/)?v1$/, '');
}

export function atlasCloudHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
}

/** The task object Atlas Cloud returns from both submit and poll. */
export interface AtlasCloudTask {
  id?: string;
  status?: string;
  outputs?: string[] | null;
  error?: string;
}

interface AtlasCloudEnvelope {
  code?: number;
  message?: string;
  msg?: string;
  data?: AtlasCloudTask;
}

/** Read a task envelope, throwing the provider's message when it carries an error. */
export async function readAtlasCloudTask(
  response: Response,
  label: string,
): Promise<AtlasCloudTask> {
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`${label} failed (${response.status}): ${text}`);
  }
  const envelope: AtlasCloudEnvelope = await response.json();
  if (envelope.code !== undefined && envelope.code !== 200) {
    throw new Error(
      `${label} failed (${envelope.code}): ${envelope.message || envelope.msg || ''}`,
    );
  }
  if (!envelope.data) throw new Error(`${label} returned no task`);
  return envelope.data;
}

/** Fetch the current state of a task. */
export async function pollAtlasCloudTask(
  fetchImpl: MediaProviderFetch,
  baseUrl: string,
  apiKey: string,
  taskId: string,
  label: string,
  signal?: AbortSignal,
): Promise<AtlasCloudTask> {
  const response = await fetchImpl(
    `${baseUrl}/api/v1/model/prediction/${encodeURIComponent(taskId)}`,
    {
      method: 'GET',
      headers: atlasCloudHeaders(apiKey),
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    },
  );
  return readAtlasCloudTask(response, `${label} poll`);
}

/** Terminal states other than success. */
export function isAtlasCloudFailure(status?: string): boolean {
  return status === 'failed' || status === 'canceled' || status === 'cancelled';
}

/**
 * Connectivity test: lists the models the key can see. Costs nothing and never
 * starts a generation; it answers 401 for a missing or invalid key.
 */
export async function testAtlasCloudConnectivity(
  config: { apiKey: string; baseUrl?: string; model?: string; fetchImpl?: MediaProviderFetch },
  label: string,
): Promise<{ success: boolean; message: string }> {
  const baseUrl = atlasCloudBaseUrl(config.baseUrl);

  let response: Response;
  try {
    response = await mediaFetchFor(config)(`${baseUrl}/v1/models`, {
      method: 'GET',
      redirect: 'manual',
      headers: atlasCloudHeaders(config.apiKey),
    });
  } catch (err) {
    return connectivityTransportFailure(label, err);
  }
  await response.body?.cancel().catch(() => undefined);

  if (response.ok) {
    return {
      success: true,
      message: `Connected to ${label} (${config.model || 'no model selected'})`,
    };
  }
  return connectivityHttpFailure(label, response.status);
}

export async function testAtlasCloudImageConnectivity(
  config: ImageGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  return testAtlasCloudConnectivity(config, 'Atlas Cloud');
}

export async function generateWithAtlasCloudImage(
  config: ImageGenerationConfig,
  options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
  const baseUrl = atlasCloudBaseUrl(config.baseUrl);
  const model = requireModel(config.model, 'Atlas Cloud Image');
  const fetchImpl = mediaFetchFor(config);
  const { width, height } = getDimensions(options.aspectRatio);

  const body = { model, prompt: options.prompt, size: `${width}*${height}` };

  const resolve = (task: AtlasCloudTask): PollResult<ImageGenerationResult> => {
    if (isAtlasCloudFailure(task.status)) {
      return {
        status: 'failed',
        message: `Atlas Cloud image generation ${task.status}: ${task.error || 'no reason given'}`,
      };
    }
    if (task.status === 'completed' || task.status === 'succeeded') {
      const url = task.outputs?.[0];
      if (!url) throw new Error('Atlas Cloud returned no image data');
      return { status: 'done', result: { url, width, height } };
    }
    return { status: 'pending', detail: task.status };
  };

  return runPolledTask<ImageGenerationResult>({
    submit: async () => {
      const response = await fetchImpl(`${baseUrl}/api/v1/model/generateImage`, {
        method: 'POST',
        headers: atlasCloudHeaders(config.apiKey),
        // Never let a redirect carry the Authorization header to another host.
        redirect: 'manual',
        body: JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const task = await readAtlasCloudTask(response, 'Atlas Cloud image generation');
      if (!task.id) throw new Error('Atlas Cloud returned an image task without an id');
      const resolved = resolve(task);
      return resolved.status === 'pending' ? { status: 'submitted', taskId: task.id } : resolved;
    },
    poll: async (taskId) =>
      resolve(
        await pollAtlasCloudTask(
          fetchImpl,
          baseUrl,
          config.apiKey,
          taskId,
          'Atlas Cloud image generation',
          options.signal,
        ),
      ),
    intervalMs: POLL_INTERVAL_MS,
    maxAttempts: MAX_POLL_ATTEMPTS,
    label: 'Atlas Cloud image generation',
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
