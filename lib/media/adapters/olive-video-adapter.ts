/**
 * Olive video adapter: submit a task, poll it, return the clip's link.
 *
 * - Submit: POST /videos `{ model, prompt, seconds, size }`
 * - Poll:   GET  /videos/{id} → `status` queued | in_progress | completed | failed
 *
 * `size` carries the aspect ratio (1280x720 is 16:9). The values it accepts
 * are declared in video-providers.ts and checked before any call.
 */
import { OLIVE_API_BASE_URL } from '@/lib/config/olive';

import type {
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { assertResponseOk, runPolledTask, type PolledTaskControl } from '../polled-task';
import { probeAuth } from '../probe-auth';
import { assertNotRedirected } from '../redirect-guard';
import { requireModel } from '../require-model';
import { estimateVideoDimensions } from '../video-dimensions';

const DEFAULT_DURATION = 5;
const POLL_INTERVAL_MS = 10_000;
const MAX_POLL_ATTEMPTS = 90; // 15 minutes

interface OliveVideoTask {
  id?: string;
  status?: string;
  url?: string;
  error?: { code?: string; message?: string };
}

const endpoint = (config: VideoGenerationConfig) =>
  `${(config.baseUrl || OLIVE_API_BASE_URL).replace(/\/+$/, '')}/videos`;

async function request(
  config: VideoGenerationConfig,
  url: string,
  init: RequestInit,
): Promise<OliveVideoTask> {
  const response = await mediaFetchFor(config)(url, {
    ...init,
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
  });
  assertNotRedirected(response, 'Olive Video');
  await assertResponseOk(response, 'Olive video request');
  return (await response.json()) as OliveVideoTask;
}

/** Asks for a task that does not exist: only a refused credential answers 401 or 403. */
export function testOliveVideoConnectivity(config: VideoGenerationConfig) {
  return probeAuth({
    providerName: 'Olive Video',
    request: () =>
      mediaFetchFor(config)(`${endpoint(config)}/connection-test`, {
        redirect: 'manual',
        headers: { Authorization: `Bearer ${config.apiKey}` },
      }),
  });
}

export async function generateWithOliveVideo(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
  control?: PolledTaskControl,
): Promise<VideoGenerationResult> {
  const model = requireModel(config.model, 'Olive Video');
  const { signal } = options;
  const duration = options.duration ?? DEFAULT_DURATION;
  const { width, height } = estimateVideoDimensions(720, options.aspectRatio);

  return runPolledTask<VideoGenerationResult>({
    submit: async () => {
      const task = await request(config, endpoint(config), {
        method: 'POST',
        body: JSON.stringify({
          model,
          prompt: options.prompt,
          seconds: String(duration),
          size: `${width}x${height}`,
        }),
        signal,
      });
      if (!task.id) throw new Error('Olive video returned no task id');
      return { status: 'submitted', taskId: task.id };
    },
    poll: async (taskId) => {
      const task = await request(config, `${endpoint(config)}/${encodeURIComponent(taskId)}`, {
        signal,
      });
      if (task.status === 'completed') {
        if (!task.url) throw new Error('Olive video completed without a link to the clip');
        return { status: 'done', result: { url: task.url, duration, width, height } };
      }
      if (task.status === 'failed') {
        const reason = task.error?.message || task.error?.code || 'unknown reason';
        return { status: 'failed', message: `Olive video generation failed: ${reason}` };
      }
      return { status: 'pending', detail: task.status };
    },
    intervalMs: POLL_INTERVAL_MS,
    maxAttempts: MAX_POLL_ATTEMPTS,
    label: 'Olive video generation',
    signal,
    control,
    formatTimeout: ({ taskId, elapsedMs }) =>
      `Olive video generation timed out after ${elapsedMs / 1000}s (task: ${taskId})`,
  });
}
