/**
 * Kling (Kuaishou) Video Generation Adapter
 *
 * Async task pattern: submit → poll → return video URL.
 *
 * REST endpoints:
 * - Submit: POST /v1/videos/text2video
 * - Poll:   GET  /v1/videos/text2video/{task_id}
 *
 * Authentication: JWT Bearer token generated from Access Key + Secret Key.
 * The apiKey field should be formatted as "accessKey:secretKey".
 *
 * Supported models:
 * - kling-v2-6     (latest)
 * - kling-v1-6     (v1)
 *
 * The resolution is sent as `mode`: std renders 720p, pro renders 1080p.
 *
 * API docs:
 * https://klingai.com/document-api/api/video/2-6/text-to-video/legacy
 * https://klingai.com/document-api/guides/capability-map/video
 */

import crypto from 'crypto';
import type {
  MediaProviderFetch,
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
  VideoResolution,
} from '../types';
import { mediaFetchFor } from '../media-fetch';
import { probeAuth } from '../probe-auth';
import { runPolledTask, type PolledTaskControl } from '../polled-task';
import { assertNotRedirected } from '../redirect-guard';
import { requireModel } from '../require-model';

const DEFAULT_BASE_URL = 'https://api-beijing.klingai.com';
const POLL_INTERVAL_MS = 5_000;
const MAX_POLL_ATTEMPTS = 120; // 10 minutes max
const JWT_EXPIRY_SECS = 1800; // 30 minutes

// ---------------------------------------------------------------------------
// JWT helper (HS256, no external deps)
// ---------------------------------------------------------------------------

function base64url(data: Buffer | string): string {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf-8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function generateJWT(accessKey: string, secretKey: string): string {
  const now = Math.floor(Date.now() / 1000);

  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({
      iss: accessKey,
      exp: now + JWT_EXPIRY_SECS,
      nbf: now - 5,
      iat: now,
    }),
  );

  const signature = base64url(
    crypto.createHmac('sha256', secretKey).update(`${header}.${payload}`).digest(),
  );

  return `${header}.${payload}.${signature}`;
}

function parseApiKey(apiKey: string): { accessKey: string; secretKey: string } {
  const sep = apiKey.indexOf(':');
  if (sep <= 0) {
    throw new Error('Kling apiKey must be "accessKey:secretKey" format');
  }
  return {
    accessKey: apiKey.slice(0, sep),
    secretKey: apiKey.slice(sep + 1),
  };
}

// ---------------------------------------------------------------------------
// REST types
// ---------------------------------------------------------------------------

interface KlingSubmitResponse {
  code: number;
  message: string;
  data: {
    task_id: string;
    task_status: string;
  };
}

interface KlingPollResponse {
  code: number;
  message: string;
  data: {
    task_id: string;
    task_status: string; // submitted | processing | succeed | failed
    task_status_msg?: string;
    task_result?: {
      videos?: Array<{
        id: string;
        url: string;
        duration: string; // seconds as string
      }>;
    };
  };
}

// ---------------------------------------------------------------------------
// Dimension helpers
// ---------------------------------------------------------------------------

/** The `mode` that renders each resolution Kling accepts. */
const KLING_MODES: Partial<Record<VideoResolution, 'std' | 'pro'>> = {
  '720p': 'std',
  '1080p': 'pro',
};

/**
 * Estimated size of the delivered clip; Kling's task result reports none.
 * Tolerant of any value: a task submitted before the current options were
 * checked may carry one, and polling it must not fail on that.
 */
function getDimensions(
  resolution?: string,
  aspectRatio?: string,
): {
  width: number;
  height: number;
} {
  const short = resolution === '1080p' ? 1080 : 720;
  const long = Math.round((short * 16) / 9);
  switch (aspectRatio) {
    case '9:16':
      return { width: short, height: long };
    case '1:1':
      return { width: short, height: short };
    default:
      return { width: long, height: short }; // 16:9
  }
}

/**
 * Lightweight connectivity test — validates API key by generating a JWT
 * and making a GET request. 401/403 means key invalid.
 */
export async function testKlingConnectivity(
  config: VideoGenerationConfig,
): Promise<{ success: boolean; message: string }> {
  const baseUrl = config.baseUrl || DEFAULT_BASE_URL;
  // A malformed key is a local configuration error, reported as such before
  // any request (the probe's transport failures are reported generically).
  let token: string;
  try {
    const { accessKey, secretKey } = parseApiKey(config.apiKey);
    token = generateJWT(accessKey, secretKey);
  } catch (err) {
    return {
      success: false,
      message: `Kling connectivity error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return probeAuth({
    providerName: 'Kling',
    request: () =>
      mediaFetchFor(config)(`${baseUrl}/v1/videos/text2video/connectivity-test`, {
        method: 'GET',
        redirect: 'manual',
        headers: { Authorization: `Bearer ${token}` },
      }),
  });
}

// ---------------------------------------------------------------------------
// Submit
// ---------------------------------------------------------------------------

async function submitTask(
  fetchImpl: MediaProviderFetch,
  baseUrl: string,
  token: string,
  model: string,
  options: VideoGenerationOptions,
): Promise<string> {
  // Options are checked against the model before any call; this only guards
  // a direct caller, so nothing is submitted in a mode the request did not ask for.
  const resolution = options.resolution ?? '720p';
  const mode = KLING_MODES[resolution];
  if (!mode) throw new Error(`Kling does not support resolution ${resolution}`);

  const body: Record<string, unknown> = {
    model_name: model,
    prompt: options.prompt,
    negative_prompt: '',
    mode,
  };

  if (options.duration) body.duration = String(options.duration);
  if (options.aspectRatio) body.aspect_ratio = options.aspectRatio;

  const response = await fetchImpl(`${baseUrl}/v1/videos/text2video`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });

  assertNotRedirected(response, 'Kling');

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Kling submit failed (${response.status}): ${text}`);
  }

  const data = (await response.json()) as KlingSubmitResponse;
  if (data.code !== 0) {
    throw new Error(`Kling submit error ${data.code}: ${data.message}`);
  }
  if (!data.data?.task_id) {
    throw new Error('Kling returned empty task_id');
  }

  return data.data.task_id;
}

// ---------------------------------------------------------------------------
// Poll
// ---------------------------------------------------------------------------

async function pollTask(
  fetchImpl: MediaProviderFetch,
  baseUrl: string,
  token: string,
  taskId: string,
): Promise<KlingPollResponse['data']> {
  const response = await fetchImpl(`${baseUrl}/v1/videos/text2video/${taskId}`, {
    method: 'GET',
    redirect: 'manual',
    headers: { Authorization: `Bearer ${token}` },
  });

  assertNotRedirected(response, 'Kling');

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Kling poll failed (${response.status}): ${text}`);
  }

  const data = (await response.json()) as KlingPollResponse;
  if (data.code !== 0) {
    throw new Error(`Kling poll error ${data.code}: ${data.message}`);
  }

  return data.data;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function generateWithKling(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
  control?: PolledTaskControl,
): Promise<VideoGenerationResult> {
  const model = requireModel(config.model, 'Kling');
  const baseUrl = config.baseUrl || DEFAULT_BASE_URL;
  const { accessKey, secretKey } = parseApiKey(config.apiKey);
  const token = generateJWT(accessKey, secretKey);

  return runPolledTask<VideoGenerationResult>({
    submit: async () => ({
      status: 'submitted',
      taskId: await submitTask(mediaFetchFor(config), baseUrl, token, model, options),
    }),
    poll: async (taskId) => {
      const result = await pollTask(mediaFetchFor(config), baseUrl, token, taskId);

      if (result.task_status === 'succeed') {
        const video = result.task_result?.videos?.[0];
        if (!video?.url) {
          throw new Error('Kling task succeeded but no video URL returned');
        }
        const { width, height } = getDimensions(options.resolution, options.aspectRatio);
        return {
          status: 'done',
          result: {
            url: video.url,
            duration: Number(video.duration) || options.duration || 5,
            width,
            height,
          },
        };
      }

      if (result.task_status === 'failed') {
        return {
          status: 'failed',
          message: `Kling video generation failed: ${result.task_status_msg || 'Unknown error'}`,
        };
      }

      return { status: 'pending' };
    },
    intervalMs: POLL_INTERVAL_MS,
    maxAttempts: MAX_POLL_ATTEMPTS,
    label: 'Kling video generation',
    control,
    formatTimeout: ({ taskId, elapsedMs }) =>
      `Kling video generation timed out after ${elapsedMs / 1000}s (task: ${taskId})`,
  });
}
