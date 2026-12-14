/**
 * Meshy Image Generation Adapter
 *
 * Async task pattern: submit, then poll the task until it ends.
 *
 * REST endpoints (Meshy API v2):
 * - Submit: POST /openapi/v2/text-to-image  -> 202 with the task object
 * - Poll:   GET  /openapi/v2/tasks/{id}     -> status PENDING | IN_PROGRESS |
 *                                              SUCCEEDED | FAILED | CANCELED
 *
 * A finished task lists its pictures in `output.image_urls` (signed PNG URLs
 * that expire at `expires_at`). Meshy takes an aspect ratio, never a pixel
 * size, and reports none back.
 *
 * Authentication: `Authorization: Bearer <api key>`.
 *
 * API docs:
 * https://docs.meshy.ai/api/v2/text-to-image
 * https://docs.meshy.ai/api/v2/tasks
 */

import type {
  ImageGenerationConfig,
  ImageGenerationOptions,
  ImageGenerationResult,
  MediaProviderFetch,
} from '../types';
import { aspectRatioToDimensions } from '../image-providers';
import { mediaFetchFor } from '../media-fetch';
import { probeAuth } from '../probe-auth';
import { runPolledTask } from '../polled-task';
import { assertNotRedirected } from '../redirect-guard';
import { requireModel } from '../require-model';

export const DEFAULT_MESHY_IMAGE_BASE_URL = 'https://api.meshy.ai';
export const MESHY_IMAGE_POLL_INTERVAL_MS = 3_000;
const MAX_POLL_ATTEMPTS = 100; // 5 minutes

interface MeshyTask {
  id?: string;
  status?: string;
  output?: { image_urls?: string[] } | null;
  task_error?: { message?: string } | null;
}

function apiRoot(config: ImageGenerationConfig): string {
  return (config.baseUrl || DEFAULT_MESHY_IMAGE_BASE_URL).replace(/\/+$/, '');
}

function authHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

/**
 * Auth-only probe: reads a task id that cannot exist. A valid key gets a 4xx
 * for the id (400 or 404); an invalid or missing key gets 401.
 */
export async function testMeshyImageConnectivity(
  config: ImageGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  return probeAuth({
    providerName: 'Meshy',
    request: () =>
      mediaFetchFor(config)(`${apiRoot(config)}/openapi/v2/tasks/connectivity-test`, {
        method: 'GET',
        redirect: 'manual',
        headers: authHeaders(config.apiKey),
      }),
  });
}

async function submitTask(
  fetchImpl: MediaProviderFetch,
  root: string,
  apiKey: string,
  model: string,
  options: ImageGenerationOptions,
): Promise<string> {
  const response = await fetchImpl(`${root}/openapi/v2/text-to-image`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...authHeaders(apiKey) },
    body: JSON.stringify({
      ai_model: model,
      prompt: options.prompt,
      aspect_ratio: options.aspectRatio ?? '1:1',
      // Meshy removes the background by default; slides want the whole picture.
      background: 'opaque',
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  assertNotRedirected(response, 'Meshy');

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Meshy image submit failed (${response.status}): ${text}`);
  }

  const task = (await response.json()) as MeshyTask;
  if (!task.id) {
    throw new Error('Meshy returned no task id');
  }
  return task.id;
}

async function readTask(
  fetchImpl: MediaProviderFetch,
  root: string,
  apiKey: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<MeshyTask> {
  const response = await fetchImpl(`${root}/openapi/v2/tasks/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    redirect: 'manual',
    headers: authHeaders(apiKey),
    ...(signal ? { signal } : {}),
  });

  assertNotRedirected(response, 'Meshy');

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Meshy image poll failed (${response.status}): ${text}`);
  }

  return (await response.json()) as MeshyTask;
}

export async function generateWithMeshyImage(
  config: ImageGenerationConfig,
  options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
  const model = requireModel(config.model, 'Meshy');
  const root = apiRoot(config);
  const fetchImpl = mediaFetchFor(config);
  const { width, height } = aspectRatioToDimensions(options.aspectRatio ?? '1:1');

  return runPolledTask<ImageGenerationResult>({
    submit: async () => ({
      status: 'submitted',
      taskId: await submitTask(fetchImpl, root, config.apiKey, model, options),
    }),
    poll: async (taskId) => {
      const task = await readTask(fetchImpl, root, config.apiKey, taskId, options.signal);

      if (task.status === 'SUCCEEDED') {
        const url = task.output?.image_urls?.[0];
        if (!url) {
          return { status: 'failed', message: 'Meshy image task succeeded but returned no image' };
        }
        return { status: 'done', result: { url, mimeType: 'image/png', width, height } };
      }

      if (task.status === 'FAILED' || task.status === 'CANCELED') {
        const reason = task.task_error?.message || task.status.toLowerCase();
        return { status: 'failed', message: `Meshy image generation failed: ${reason}` };
      }

      return { status: 'pending', detail: task.status };
    },
    intervalMs: MESHY_IMAGE_POLL_INTERVAL_MS,
    maxAttempts: MAX_POLL_ATTEMPTS,
    label: 'Meshy image generation',
    signal: options.signal,
    formatTimeout: ({ taskId, elapsedMs }) =>
      `Meshy image generation timed out after ${elapsedMs / 1000}s (task: ${taskId})`,
  });
}
