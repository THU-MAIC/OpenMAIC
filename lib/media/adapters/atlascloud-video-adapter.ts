/**
 * Atlas Cloud Video Generation Adapter
 *
 * Atlas Cloud's model API: one key for video models from several vendors
 * (Seedance, Kling, ...). Async task pattern: submit → poll → video URL.
 * - Submit:  POST /api/v1/model/generateVideo
 *            { model, prompt, duration?, resolution?, ratio | aspect_ratio? }
 *            → { code, data: { id, status } }
 * - Poll:    GET  /api/v1/model/prediction/{id}
 *            → { code, data: { id, status, outputs: [url], error } }
 *
 * The aspect-ratio field is named `ratio` by Seedance and `aspect_ratio` by
 * Kling and Veo; see `ratioField`.
 *
 * Authentication: Authorization: Bearer <key>
 *
 * API docs: https://www.atlascloud.ai/docs
 */

import type {
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { runPolledTask, type PollResult, type PolledTaskControl } from '../polled-task';
import { requireModel } from '../require-model';
import {
  atlasCloudBaseUrl,
  atlasCloudHeaders,
  isAtlasCloudFailure,
  pollAtlasCloudTask,
  readAtlasCloudTask,
  testAtlasCloudConnectivity,
  type AtlasCloudTask,
} from './atlascloud-image-adapter';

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

/** Name of the aspect-ratio request field for a model id. */
function ratioField(model: string): 'ratio' | 'aspect_ratio' {
  return model.startsWith('kwaivgi/') || model.startsWith('google/') ? 'aspect_ratio' : 'ratio';
}

export async function testAtlasCloudVideoConnectivity(
  config: VideoGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  return testAtlasCloudConnectivity(config, 'Atlas Cloud');
}

export async function generateWithAtlasCloudVideo(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
  control?: PolledTaskControl,
): Promise<VideoGenerationResult> {
  const baseUrl = atlasCloudBaseUrl(config.baseUrl);
  const model = requireModel(config.model, 'Atlas Cloud Video');
  const fetchImpl = mediaFetchFor(config);

  const body: Record<string, unknown> = { model, prompt: options.prompt };
  if (options.aspectRatio) body[ratioField(model)] = options.aspectRatio;
  if (options.duration) body.duration = options.duration;
  if (options.resolution) body.resolution = options.resolution;

  const resolve = (task: AtlasCloudTask): PollResult<VideoGenerationResult> => {
    if (isAtlasCloudFailure(task.status)) {
      return {
        status: 'failed',
        message: `Atlas Cloud video generation ${task.status}: ${task.error || 'no reason given'}`,
      };
    }
    if (task.status === 'completed' || task.status === 'succeeded') {
      const url = task.outputs?.[0];
      if (!url) throw new Error('Atlas Cloud task completed but no video URL returned');
      const { width, height } = getDimensions(options.aspectRatio);
      return { status: 'done', result: { url, duration: options.duration || 5, width, height } };
    }
    return { status: 'pending', detail: task.status };
  };

  return runPolledTask<VideoGenerationResult>({
    submit: async () => {
      const response = await fetchImpl(`${baseUrl}/api/v1/model/generateVideo`, {
        method: 'POST',
        headers: atlasCloudHeaders(config.apiKey),
        // Never let a redirect carry the Authorization header to another host.
        redirect: 'manual',
        body: JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const task = await readAtlasCloudTask(response, 'Atlas Cloud video generation');
      if (!task.id) throw new Error('Atlas Cloud returned a video task without an id');
      // A task can already be terminal on submit; only a pending one waits.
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
          'Atlas Cloud video generation',
          options.signal,
        ),
      ),
    intervalMs: POLL_INTERVAL_MS,
    maxAttempts: MAX_POLL_ATTEMPTS,
    label: 'Atlas Cloud video generation',
    control,
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
