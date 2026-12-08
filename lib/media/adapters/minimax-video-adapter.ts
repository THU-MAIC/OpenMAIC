/**
 * MiniMax Video Generation Adapter
 * Supports: text-to-video with camera control commands
 * API: POST /v1/video_generation (submit) + GET /v1/query/video_generation?task_id=xxx (poll)
 * Docs: https://platform.minimaxi.com/docs/api-reference/video-generation-t2v
 *
 * H3-family models (`minimax-h3`, `minimax-h3-max`) are served through the v2
 * task API instead: POST /v2/video_generation with a content array, then
 * GET /v2/query/video_generation/{task_id}, which returns a task envelope whose
 * finished video URL is inline (no file-retrieve step).
 *
 * The resolution is sent in MiniMax's spelling (`768p` as `768P`). v1 takes no
 * aspect ratio; H3 takes the requested resolution, duration and ratio.
 */

import type {
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
  VideoResolution,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { connectivityHttpFailure, connectivityTransportFailure, probeAuth } from '../probe-auth';
import { runPolledTask, type PolledTaskControl } from '../polled-task';
import { assertNotRedirected } from '../redirect-guard';
import { requireModel } from '../require-model';
import { appAttributionHeaders } from '@/lib/config/app-attribution';

const BASE_URL = 'https://api.minimaxi.com';
const POLL_INTERVAL_MS = 5000;
const MAX_POLL_ATTEMPTS = 120; // ~10 minutes max

/**
 * Auth headers for the configured gateway. The base URL is the origin of every
 * request this adapter issues, so host-matching app attribution against it
 * covers submit/poll/retrieve alike — TokenDance gateways receive X-App-URL,
 * MiniMax's own endpoint is untouched.
 */
function gatewayAuthHeaders(config: VideoGenerationConfig): Record<string, string> {
  const baseUrl = (config.baseUrl || BASE_URL).replace(/\/$/, '');
  return {
    Authorization: `Bearer ${config.apiKey}`,
    ...appAttributionHeaders(baseUrl),
  };
}

interface MiniMaxSubmitResponse {
  task_id: string;
  base_resp: {
    status_code: number;
    status_msg: string;
  };
}

interface MiniMaxQueryResponse {
  task_id: string;
  status: 'Preparing' | 'Queueing' | 'Processing' | 'Success' | 'Fail';
  file_id?: string;
  video_width?: number;
  video_height?: number;
  base_resp: {
    status_code: number;
    status_msg: string;
  };
}

interface MiniMaxFileRetrieveResponse {
  file?: {
    file_id: string | number;
    download_url?: string;
    filename?: string;
  };
  base_resp?: {
    status_code: number;
    status_msg: string;
  };
}

interface MiniMaxV2Task {
  status?: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
  content?: { url?: string };
  error?: { message?: string } | string;
  resolution?: string;
  duration?: number;
  ratio?: string;
}

interface MiniMaxV2Response extends MiniMaxV2Task {
  task_id?: string;
  id?: string;
  task?: MiniMaxV2Task;
}

/** MiniMax's spelling of each resolution it renders. */
const MINIMAX_RESOLUTIONS: Partial<Record<VideoResolution, string>> = {
  '480p': '480P',
  '720p': '720P',
  '768p': '768P',
  '1080p': '1080P',
  '2k': '2K',
};

/** Short side of each H3 resolution; MiniMax gives no pixel size for 2K. */
const V2_SHORT_SIDES: Record<string, number> = { '480P': 480, '768P': 768, '2K': 1440 };

/**
 * Estimated size of an H3 clip; the v2 task reports no pixel size. Tolerant of any
 * value: a task submitted before the current options were checked may carry
 * one, and polling it must not fail on that. Sides are rounded to even pixels
 * (768P 16:9 is 1366×768).
 */
function v2Dimensions(resolution?: string, ratio?: string): { width: number; height: number } {
  const short = V2_SHORT_SIDES[resolution?.toUpperCase() ?? ''] ?? 768;
  const [w, h] = (ratio ?? '').split(':').map(Number);
  const [a, b] = w > 0 && h > 0 ? [w, h] : [16, 9];
  const long = Math.round((short * Math.max(a, b)) / Math.min(a, b) / 2) * 2;
  return a >= b ? { width: long, height: short } : { width: short, height: long };
}

/** MiniMax's spelling of a requested resolution; refuses one it does not render. */
function minimaxResolution(resolution: VideoResolution): string {
  const value = MINIMAX_RESOLUTIONS[resolution];
  if (!value) throw new Error(`MiniMax Video does not support resolution ${resolution}`);
  return value;
}

/** H3-family models only accept the v2 task API. */
function usesV2TaskApi(model: string | undefined): boolean {
  return /^minimax-h3(?:-|$)/i.test(model ?? '');
}

async function submitTask(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
): Promise<string> {
  const baseUrl = (config.baseUrl || BASE_URL).replace(/\/$/, '');

  const model = requireModel(config.model, 'MiniMax Video');
  // Options are checked against the model before any call, which fills in its
  // defaults; only a direct caller reaches this unset or with an unlisted value.
  const resolution = options.resolution ? minimaxResolution(options.resolution) : undefined;

  if (usesV2TaskApi(model)) {
    // H3 requires all three; unset falls back to the catalog's H3 defaults.
    const response = await mediaFetchFor(config)(`${baseUrl}/v2/video_generation`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        ...gatewayAuthHeaders(config),
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        model,
        resolution: resolution ?? '768P',
        duration: options.duration || 6,
        ratio: options.aspectRatio || '16:9',
        content: [{ type: 'text', text: options.prompt }],
      }),
    });

    assertNotRedirected(response, 'MiniMax Video');

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      throw new Error(`MiniMax Video submit error: ${errText}`);
    }

    const data = (await response.json()) as MiniMaxV2Response;
    const taskId = data.task_id || data.id;
    if (!taskId) {
      throw new Error(`MiniMax Video: no task_id returned. Response: ${JSON.stringify(data)}`);
    }
    return taskId;
  }

  const response = await mediaFetchFor(config)(`${baseUrl}/v1/video_generation`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      model,
      prompt: options.prompt,
      duration: options.duration || 6,
      // Unset: MiniMax's own default for the model.
      ...(resolution ? { resolution } : {}),
      prompt_optimizer: false,
    }),
  });

  assertNotRedirected(response, 'MiniMax Video');

  if (!response.ok) {
    const errText = await response.text().catch(() => response.statusText);
    throw new Error(`MiniMax Video submit error: ${errText}`);
  }

  const data: MiniMaxSubmitResponse = await response.json();

  if (data.base_resp?.status_code !== 0) {
    const code = data.base_resp?.status_code;
    const msg = data.base_resp?.status_msg || 'unknown error';
    throw new Error(`MiniMax Video API error ${code}: ${msg}`);
  }

  if (!data.task_id) {
    throw new Error(`MiniMax Video: no task_id returned. Response: ${JSON.stringify(data)}`);
  }

  return data.task_id;
}

async function pollTaskStatus(
  config: VideoGenerationConfig,
  taskId: string,
): Promise<MiniMaxQueryResponse | MiniMaxV2Response> {
  const baseUrl = (config.baseUrl || BASE_URL).replace(/\/$/, '');
  const url = usesV2TaskApi(config.model)
    ? `${baseUrl}/v2/query/video_generation/${encodeURIComponent(taskId)}`
    : `${baseUrl}/v1/query/video_generation?task_id=${encodeURIComponent(taskId)}`;

  const response = await mediaFetchFor(config)(url, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      ...gatewayAuthHeaders(config),
    },
  });

  assertNotRedirected(response, 'MiniMax Video');

  if (!response.ok) {
    const errText = await response.text().catch(() => response.statusText);
    throw new Error(`MiniMax Video poll error: ${errText}`);
  }

  return response.json() as Promise<MiniMaxQueryResponse | MiniMaxV2Response>;
}

async function retrieveFileDownloadUrl(
  config: VideoGenerationConfig,
  fileId: string,
): Promise<string> {
  const baseUrl = (config.baseUrl || BASE_URL).replace(/\/$/, '');
  const url = `${baseUrl}/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`;

  const response = await mediaFetchFor(config)(url, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      ...gatewayAuthHeaders(config),
    },
  });

  assertNotRedirected(response, 'MiniMax Video');

  if (!response.ok) {
    const errText = await response.text().catch(() => response.statusText);
    throw new Error(`MiniMax Video file retrieve error: ${errText}`);
  }

  const data: MiniMaxFileRetrieveResponse = await response.json();
  if (data.base_resp?.status_code !== 0) {
    const code = data.base_resp?.status_code;
    const msg = data.base_resp?.status_msg || 'unknown error';
    throw new Error(`MiniMax Video file retrieve error ${code}: ${msg}`);
  }

  const downloadUrl = data.file?.download_url;
  if (!downloadUrl) {
    throw new Error(`MiniMax Video: no download_url returned. Response: ${JSON.stringify(data)}`);
  }

  return downloadUrl;
}

export async function generateWithMiniMaxVideo(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
  control?: PolledTaskControl,
): Promise<VideoGenerationResult> {
  return runPolledTask<VideoGenerationResult>({
    submit: async () => ({
      status: 'submitted',
      taskId: await submitTask(config, options),
    }),
    poll: async (taskId) => {
      const polled = await pollTaskStatus(config, taskId);

      if (usesV2TaskApi(config.model)) {
        const envelope = polled as MiniMaxV2Response;
        const task = envelope.task ?? envelope;
        if (task.status === 'succeeded') {
          const url = task.content?.url;
          if (!url) throw new Error('MiniMax Video: task succeeded but no video url returned');
          // The task's own values where it reports them, else the request's.
          const { width, height } = v2Dimensions(
            task.resolution || options.resolution,
            task.ratio || options.aspectRatio,
          );
          const duration = Number(task.duration) || options.duration || 6;
          return { status: 'done', result: { url, width, height, duration } };
        }
        if (task.status === 'failed' || task.status === 'cancelled' || task.status === 'expired') {
          const message = typeof task.error === 'string' ? task.error : task.error?.message;
          return {
            status: 'failed',
            message: `MiniMax Video generation ${task.status}: ${message || 'unknown'}`,
          };
        }
        return { status: 'pending', detail: task.status || 'queued' };
      }

      const result = polled as MiniMaxQueryResponse;

      if (result.status === 'Success') {
        if (!result.file_id) {
          throw new Error(`MiniMax Video: task succeeded but no file_id returned`);
        }

        return {
          status: 'done',
          result: {
            url: await retrieveFileDownloadUrl(config, result.file_id),
            width: result.video_width || 1920,
            height: result.video_height || 1080,
            duration: options.duration || 6,
          },
        };
      }

      if (result.status === 'Fail') {
        return {
          status: 'failed',
          message: `MiniMax Video generation failed: ${result.base_resp?.status_msg || 'unknown'}`,
        };
      }

      return { status: 'pending', detail: result.status };
    },
    intervalMs: POLL_INTERVAL_MS,
    maxAttempts: MAX_POLL_ATTEMPTS,
    label: 'MiniMax Video',
    control,
    formatTimeout: ({ attempts, lastPendingDetail }) =>
      `MiniMax Video: timeout after ${attempts} polls, last status: ${lastPendingDetail ?? ''}`,
  });
}

export async function testMiniMaxVideoConnectivity(
  config: VideoGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  const baseUrl = (config.baseUrl || BASE_URL).replace(/\/$/, '');

  if (usesV2TaskApi(config.model)) {
    // Querying an unknown task id only exercises auth, so the check never
    // submits (and bills) a generation.
    return probeAuth({
      providerName: 'MiniMax Video',
      request: () =>
        mediaFetchFor(config)(`${baseUrl}/v2/query/video_generation/connectivity-check`, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            ...gatewayAuthHeaders(config),
          },
        }),
    });
  }

  let response: Response;
  try {
    // Submit a minimal task and immediately check if it returns a task_id
    response = await mediaFetchFor(config)(`${baseUrl}/v1/video_generation`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        ...gatewayAuthHeaders(config),
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        model: requireModel(config.model, 'MiniMax Video'),
        prompt: 'test connectivity',
        duration: 6,
        resolution: '768P',
      }),
    });
  } catch (err) {
    return connectivityTransportFailure('MiniMax Video', err);
  }
  await response.body?.cancel().catch(() => undefined);

  if (response.ok) {
    return { success: true, message: 'MiniMax Video API connected' };
  }
  return connectivityHttpFailure('MiniMax Video', response.status);
}
