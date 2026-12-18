/** Pixel Router's image and video endpoints share one quote and job protocol. */
import { readResponseBodyWithLimit } from '../bounded-download';
import { aspectRatioToDimensions } from '../image-providers';
import { mediaFetchFor } from '../media-fetch';
import { runPolledTask, type PolledTaskControl, type PollResult } from '../polled-task';
import { requireModel } from '../require-model';
import type {
  ImageGenerationConfig,
  ImageGenerationOptions,
  ImageGenerationResult,
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
} from '../types';
import { estimateVideoDimensions } from '../video-dimensions';

type Config = ImageGenerationConfig | VideoGenerationConfig;
type Kind = 'image' | 'video';
type Data = Record<string, unknown>;
const api = 'https://pixelrouter.ai/v1';
const modelId = /^[\w.-]+\/[\w.-]+$/;
const receipt = /^(gen|live)_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function client(config: Config, signal?: AbortSignal) {
  // Only Pixel Router should receive these credentials, even if an unrelated
  // base URL is left over in a provider slot.
  if (config.baseUrl && config.baseUrl.replace(/\/+$/, '') !== api) {
    throw new Error(`Pixel Router requires the base URL ${api}`);
  }
  const key = config.apiKey.trim();
  const sandbox = /^pr_test_[a-f0-9]{48}$/.test(key);
  if (!sandbox && !/^pr_live_[a-f0-9]{64}$/.test(key)) {
    throw new Error('Enter a Pixel Router sandbox or live key');
  }
  async function request(path: string, body?: Data, token?: string): Promise<Data> {
    const response = await mediaFetchFor(config)(api + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { 'Idempotency-Key': token }),
      },
      redirect: 'manual',
      ...(body && { body: JSON.stringify(body) }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(60000)])
        : AbortSignal.timeout(60000),
    });
    const bytes = await readResponseBodyWithLimit(response, {
      maxBytes: 256 * 1024,
      label: 'Pixel Router response',
    });
    let data: Data;
    try {
      data = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new Error(`Invalid Pixel Router response (HTTP ${response.status})`);
    }
    if (!response.ok) {
      // Never surface upstream error text. It may contain a prompt or signed URL.
      if (data?.code === 'max_cost_exceeded')
        throw new Error('Pixel Router price exceeds the configured limit');
      if (response.status === 402) throw new Error('Check your Pixel Router balance and key limit');
      if (response.status === 401 || response.status === 403)
        throw new Error('Pixel Router refused the request. Check your key and permissions.');
      throw new Error(`Pixel Router request failed (HTTP ${response.status})`);
    }
    if (data?.sandbox !== sandbox) throw new Error('Unexpected Pixel Router account mode');
    return data;
  }
  return { request, sandbox };
}

/** An authenticated read, free even for live accounts. */
export async function testPixelRouterConnectivity(config: Config) {
  try {
    const { request, sandbox } = client(config);
    const funds = await request('/balance');
    if (typeof funds.available_usd !== 'number') throw new Error('Invalid Pixel Router balance');
    return {
      success: true,
      message: sandbox
        ? 'Connected to Pixel Router sandbox (saved samples only)'
        : 'Connected to Pixel Router',
    };
  } catch {
    return { success: false, message: `Cannot verify Pixel Router. Check the key and use ${api}.` };
  }
}

async function generate(
  config: Config,
  type: Kind,
  options: VideoGenerationOptions | ImageGenerationOptions,
  control?: PolledTaskControl,
) {
  const { request, sandbox } = client(config, options.signal);
  const model = requireModel(config.model, 'Pixel Router');
  const limit =
    type === 'image'
      ? Number(process.env.PIXELROUTER_IMAGE_MAX_USD ?? 0.25)
      : Number(process.env.PIXELROUTER_VIDEO_MAX_USD ?? 2);
  if (!Number.isFinite(limit) || limit <= 0)
    throw new Error(`Set a positive Pixel Router ${type} limit in USD`);

  // A resumed job has already been paid for. Use its receipt directly, even
  // when the current price or budget has changed.
  let selected = model;
  let ceiling = limit;
  function checkId(id: unknown): asserts id is string {
    if (typeof id !== 'string' || !receipt.test(id) || id.startsWith('gen_') !== sandbox) {
      throw new Error('Invalid Pixel Router job ID');
    }
  }
  function checkPrice(data: Data) {
    if (
      data.type !== type ||
      typeof data.model !== 'string' ||
      !modelId.test(data.model) ||
      (selected !== 'auto' && data.model !== selected) ||
      typeof data.cost_usd !== 'number' ||
      !Number.isFinite(data.cost_usd) ||
      data.cost_usd < 0 ||
      (!control?.resumeTaskId && data.cost_usd > ceiling)
    ) {
      throw new Error('Invalid or over-budget Pixel Router response');
    }
    selected = data.model;
    return data.cost_usd;
  }
  function resolve(job: Data): PollResult<string> {
    checkPrice(job);
    if (job.status === 'pending' || job.status === 'unknown') return { status: 'pending' };
    if (job.status === 'failed')
      return { status: 'failed', message: 'Pixel Router generation failed' };
    if (job.status !== 'completed' || typeof job.output !== 'string')
      throw new Error('Missing Pixel Router output');
    // Host applications download the final asset with their guarded URL loader.
    // Only the sandbox returns relative sample paths. Never attach the API key.
    const url = URL.parse(job.output, sandbox ? api : undefined);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      url.href.includes(config.apiKey.trim()) ||
      (sandbox && (url.origin !== 'https://pixelrouter.ai' || !url.pathname.startsWith('/media/')))
    ) {
      throw new Error('Invalid Pixel Router output URL');
    }
    return { status: 'done', result: url.href };
  }
  return runPolledTask<string>({
    async submit() {
      const body: Data = {
        type,
        model,
        prompt: options.prompt,
        aspect_ratio: options.aspectRatio,
        max_cost: limit,
      };
      if (type === 'video' && !sandbox) {
        const { duration, resolution } = options as VideoGenerationOptions;
        body.duration = duration;
        body.resolution = resolution;
      }
      // Pin Auto and re-quote the concrete model. Never raise the ceiling.
      // Even a zero-cost account requires a positive max_cost.
      async function quote() {
        const price = checkPrice(await request('/quotes', body));
        ceiling = price || Math.min(ceiling, 0.000001);
        body.model = selected;
        body.max_cost = ceiling;
        return price;
      }
      const initial = await quote();
      const price = model === 'auto' ? await quote() : initial;
      const funds = await request('/balance');
      const remaining = funds.key_remaining_usd ?? Infinity;
      if (
        funds.frozen !== false ||
        typeof funds.available_usd !== 'number' ||
        typeof remaining !== 'number' ||
        price > Math.min(funds.available_usd, remaining)
      ) {
        throw new Error('Check your Pixel Router balance and key limit');
      }
      const job = await request('/generations', body, crypto.randomUUID());
      checkId(job.id);
      const result = resolve(job);
      return result.status === 'pending' ? { status: 'submitted', taskId: job.id } : result;
    },
    async poll(taskId) {
      checkId(taskId);
      const job = await request('/generations/' + taskId);
      if (job.id !== taskId) throw new Error('Unexpected Pixel Router receipt');
      return resolve(job);
    },
    label: 'Pixel Router ' + type,
    intervalMs: 5000,
    maxAttempts: 120,
    control,
    signal: options.signal,
  });
}

export async function generateWithPixelRouterImage(
  config: ImageGenerationConfig,
  options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
  const url = await generate(config, 'image', options);
  return { url, ...aspectRatioToDimensions(options.aspectRatio ?? '1:1') };
}

export async function generateWithPixelRouterVideo(
  config: VideoGenerationConfig,
  options: VideoGenerationOptions,
  control?: PolledTaskControl,
): Promise<VideoGenerationResult> {
  const url = await generate(config, 'video', options, control);
  const shortSide =
    options.resolution === '1080p' ? 1080 : options.resolution === '480p' ? 480 : 720;
  return {
    url,
    duration: options.duration ?? 5,
    ...estimateVideoDimensions(shortSide, options.aspectRatio),
  };
}
