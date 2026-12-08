/**
 * HappyHorse (Alibaba Cloud Model Studio / DashScope) Video Generation Adapter
 *
 * Uses DashScope's async task flow:
 * POST /api/v1/services/aigc/video-generation/video-synthesis
 * GET  /api/v1/tasks/{task_id}
 *
 * API reference:
 * https://www.alibabacloud.com/help/en/model-studio/happyhorse-text-to-video-api-reference
 * The option values each model accepts are declared in video-providers.ts and
 * checked before any call.
 */

import type {
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
  VideoResolution,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { estimateVideoDimensions } from '../video-dimensions';
import { probeAuth } from '../probe-auth';
import { runPolledTask, type PolledTaskControl } from '../polled-task';
import { assertNotRedirected } from '../redirect-guard';
import { requireModel } from '../require-model';

const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com';
const POLL_INTERVAL_MS = 15000;
const MAX_POLL_ATTEMPTS = 40; // 10 minutes max

type HappyHorseTaskStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELED'
  | 'UNKNOWN'
  | string;

interface HappyHorseOutput {
  task_id?: string;
  task_status?: HappyHorseTaskStatus;
  video_url?: string;
  code?: string;
  message?: string;
}

interface HappyHorseSubmitResponse {
  output?: HappyHorseOutput;
  code?: string;
  message?: string;
}

interface HappyHorsePollResponse {
  output?: HappyHorseOutput;
  usage?: {
    duration?: number;
    SR?: number;
    ratio?: string;
  };
  code?: string;
  message?: string;
}

function normalizeBaseUrl(baseUrl?: string): string {
  return (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
}

function authHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
  };
}

function jsonHeaders(apiKey: string): Record<string, string> {
  return {
    ...authHeaders(apiKey),
    'Content-Type': 'application/json',
  };
}

/** HappyHorse's resolution tiers, each named by its short side. */
const RESOLUTIONS: Partial<Record<VideoResolution, { value: string; shortSide: number }>> = {
  '480p': { value: '480P', shortSide: 480 },
  '720p': { value: '720P', shortSide: 720 },
  '1080p': { value: '1080P', shortSide: 1080 },
};
/**
 * The tier a request without a resolution was submitted at (the catalog
 * default, and what earlier versions sent), used when nothing else names one.
 */
const DEFAULT_SHORT_SIDE = 720;

/** HappyHorse's spelling of a requested resolution; refuses one it does not render. */
function toHappyHorseResolution(resolution: VideoResolution): string {
  const tier = RESOLUTIONS[resolution];
  if (!tier) throw new Error(`HappyHorse does not support resolution ${resolution}`);
  return tier.value;
}

/**
 * The output size, estimated: the task names its resolution tier (`SR`) and
 * ratio but no width or height. The tier is taken as the short side. When the
 * task omits them, the request's values are used; a resumed task may carry
 * any stored value, so one this cannot read falls back to the default tier
 * rather than failing.
 */
function estimateDimensions(
  usage: HappyHorsePollResponse['usage'],
  options?: VideoGenerationOptions,
): { width: number; height: number } {
  const requested = options?.resolution
    ? RESOLUTIONS[options.resolution as VideoResolution]?.shortSide
    : undefined;
  const shortSide = Number(usage?.SR) || requested || DEFAULT_SHORT_SIDE;
  return estimateVideoDimensions(shortSide, usage?.ratio || options?.aspectRatio);
}

function getErrorMessage(data: HappyHorseSubmitResponse | HappyHorsePollResponse): string {
  const code = data.output?.code || data.code;
  const message = data.output?.message || data.message || 'Unknown error';
  return code ? `${code}: ${message}` : message;
}

export async function submitHappyHorseTask(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
): Promise<string> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const response = await mediaFetchFor(config)(
    `${baseUrl}/api/v1/services/aigc/video-generation/video-synthesis`,
    {
      method: 'POST',
      redirect: 'manual',
      headers: {
        ...jsonHeaders(config.apiKey),
        'X-DashScope-Async': 'enable',
      },
      body: JSON.stringify({
        model: requireModel(config.model, 'HappyHorse'),
        input: {
          prompt: options.prompt,
        },
        parameters: {
          // Unset: HappyHorse's own default (1080P).
          ...(options.resolution ? { resolution: toHappyHorseResolution(options.resolution) } : {}),
          ratio: options.aspectRatio || '16:9',
          duration: options.duration || 5,
          watermark: false,
        },
      }),
    },
  );

  assertNotRedirected(response, 'HappyHorse');

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`HappyHorse task submission failed (${response.status}): ${text}`);
  }

  const data = (await response.json()) as HappyHorseSubmitResponse;
  if (data.code || data.message) {
    throw new Error(`HappyHorse task submission failed: ${getErrorMessage(data)}`);
  }
  if (!data.output?.task_id) {
    throw new Error(`HappyHorse returned empty task ID. Response: ${JSON.stringify(data)}`);
  }

  return data.output.task_id;
}

export async function pollHappyHorseTask(
  config: VideoGenerationConfig,
  taskId: string,
  options?: VideoGenerationOptions,
): Promise<VideoGenerationResult | null> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const response = await mediaFetchFor(config)(
    `${baseUrl}/api/v1/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'GET',
      redirect: 'manual',
      headers: authHeaders(config.apiKey),
    },
  );

  assertNotRedirected(response, 'HappyHorse');

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`HappyHorse poll failed (${response.status}): ${text}`);
  }

  const data = (await response.json()) as HappyHorsePollResponse;
  const status = data.output?.task_status;

  if (status === 'SUCCEEDED') {
    if (!data.output?.video_url) {
      throw new Error('HappyHorse task succeeded but no video URL returned');
    }
    const dimensions = estimateDimensions(data.usage, options);
    return {
      url: data.output.video_url,
      duration: data.usage?.duration || options?.duration || 5,
      width: dimensions.width,
      height: dimensions.height,
    };
  }

  if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
    throw new Error(`HappyHorse video generation failed: ${getErrorMessage(data)}`);
  }

  return null;
}

export async function generateWithHappyHorse(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
  control?: PolledTaskControl,
): Promise<VideoGenerationResult> {
  return runPolledTask<VideoGenerationResult>({
    submit: async () => ({
      status: 'submitted',
      taskId: await submitHappyHorseTask(config, options),
    }),
    poll: async (taskId) => {
      const result = await pollHappyHorseTask(config, taskId, options);
      return result ? { status: 'done', result } : { status: 'pending' };
    },
    intervalMs: POLL_INTERVAL_MS,
    maxAttempts: MAX_POLL_ATTEMPTS,
    label: 'HappyHorse video generation',
    control,
    formatTimeout: ({ taskId, elapsedMs }) =>
      `HappyHorse video generation timed out after ${elapsedMs / 1000}s (task: ${taskId})`,
  });
}

export async function testHappyHorseConnectivity(
  config: VideoGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  return probeAuth({
    providerName: 'HappyHorse',
    request: () => {
      const baseUrl = normalizeBaseUrl(config.baseUrl);
      return mediaFetchFor(config)(`${baseUrl}/api/v1/tasks/connectivity-test-nonexistent`, {
        method: 'GET',
        redirect: 'manual',
        headers: authHeaders(config.apiKey),
      });
    },
  });
}
