import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  generateWithPixelRouterImage,
  generateWithPixelRouterVideo,
  testPixelRouterConnectivity,
} from '@/lib/media/adapters/pixelrouter-adapter';
import type { MediaProviderFetch } from '@/lib/media/types';

const api = 'https://pixelrouter.ai/v1';
const image = 'bytedance/seedream-5-5';
const video = 'alibaba/wan-3-0-video';
const id = 'live_12345678-1234-1234-1234-123456789abc';
const prompt = 'An ice crystal under a microscope';
const output = 'https://cdn.example.org/out.mp4';
const funds = { sandbox: false, frozen: false, available_usd: 3 };
const quote = { type: 'video', model: video, sandbox: false, cost_usd: 0.31 };
const job = { ...quote, status: 'pending', id };
const key = 'pr_live_' + '1'.repeat(64);

function fixture(...replies: unknown[]) {
  const fetchImpl = vi.fn<MediaProviderFetch>(async () => {
    const reply = replies.shift();
    if (reply instanceof Response) return reply;
    if (!reply) throw new Error('Unexpected request');
    return Response.json(reply);
  });
  const config = { apiKey: key, model: 'auto', fetchImpl };
  return {
    fetchImpl,
    imageConfig: { ...config, providerId: 'pixelrouter-image' as const },
    videoConfig: { ...config, providerId: 'pixelrouter-video' as const },
    body: (n: number) => JSON.parse(fetchImpl.mock.calls[n][1]?.body as string),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('Pixel Router', () => {
  it('probes the key without a generation and refuses unexpected endpoints', async () => {
    const { fetchImpl, imageConfig } = fixture({ sandbox: false, available_usd: 0 });
    expect((await testPixelRouterConnectivity(imageConfig)).success).toBe(true);
    expect(
      (await testPixelRouterConnectivity({ ...imageConfig, baseUrl: 'https://elsewhere.example' }))
        .success,
    ).toBe(false);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      api + '/balance',
      expect.objectContaining({ method: 'GET', redirect: 'manual' }),
    );
  });

  it('pins the quoted model, price and image aspect ratio before spending', async () => {
    vi.stubEnv('PIXELROUTER_IMAGE_MAX_USD', '0.10');
    const priced = { ...quote, type: 'image', model: image, cost_usd: 0.04 };
    const url = 'https://cdn.example.org/one.png';
    const f = fixture(priced, { ...priced, cost_usd: 0.03 }, funds, {
      ...priced,
      cost_usd: 0.03,
      id,
      status: 'completed',
      output: url,
    });
    const result = await generateWithPixelRouterImage(f.imageConfig, {
      prompt,
      aspectRatio: '4:3',
    });
    expect(result.url).toBe(url);
    expect(f.body(0)).toEqual({
      type: 'image',
      model: 'auto',
      prompt,
      aspect_ratio: '4:3',
      max_cost: 0.1,
    });
    expect(f.body(1)).toEqual({ ...f.body(0), model: image, max_cost: 0.04 });
    expect(f.body(3)).toEqual({ ...f.body(1), max_cost: 0.03 });
    expect(f.fetchImpl.mock.calls[3][1]?.headers).toMatchObject({
      Authorization: 'Bearer ' + key,
      'Idempotency-Key': expect.stringMatching(/^[a-f0-9-]{36}$/),
    });
  });

  it('polls a pending image without a second paid request', async () => {
    vi.useFakeTimers();
    const priced = { ...quote, type: 'image', model: image, cost_usd: 0.04 };
    const pending = { ...priced, id, status: 'pending' };
    const url = 'https://cdn.example.org/result.png';
    const f = fixture(priced, funds, pending, { ...pending, status: 'completed', output: url });
    const result = generateWithPixelRouterImage({ ...f.imageConfig, model: image }, { prompt });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(result).resolves.toMatchObject({ url });
    expect(f.fetchImpl.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      api + '/quotes',
      api + '/balance',
      api + '/generations',
      api + '/generations/' + id,
    ]);
  });

  it('maps video options, records the job, and polls unknown outcomes without resubmitting', async () => {
    vi.useFakeTimers();
    const f = fixture(
      quote,
      funds,
      job,
      { ...job, status: 'unknown' },
      { ...job, status: 'completed', output },
    );
    const onSubmitted = vi.fn();
    const result = generateWithPixelRouterVideo(
      { ...f.videoConfig, model: video },
      { prompt, duration: 6, aspectRatio: '9:16', resolution: '1080p' },
      { onSubmitted },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(onSubmitted).toHaveBeenCalledWith(id);
    expect(f.body(0)).toMatchObject({
      duration: 6,
      resolution: '1080p',
      aspect_ratio: '9:16',
      model: video,
    });
    await vi.advanceTimersByTimeAsync(10000);
    await expect(result).resolves.toEqual({ url: output, width: 1080, height: 1920, duration: 6 });
    expect(f.fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      api + '/quotes',
      api + '/balance',
      api + '/generations',
      api + '/generations/' + id,
      api + '/generations/' + id,
    ]);
  });

  it('resumes an existing video even if the price is now over budget', async () => {
    vi.stubEnv('PIXELROUTER_VIDEO_MAX_USD', '0.01');
    vi.useFakeTimers();
    const f = fixture({ ...job, status: 'completed', output });
    const result = generateWithPixelRouterVideo(f.videoConfig, { prompt }, { resumeTaskId: id });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(result).resolves.toMatchObject({ url: output });
    expect(f.fetchImpl).toHaveBeenCalledExactlyOnceWith(
      api + '/generations/' + id,
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('resolves sandbox samples and omits live-only fields', async () => {
    const sample = { ...quote, sandbox: true };
    const f = fixture(
      sample,
      sample,
      { ...funds, sandbox: true },
      {
        ...sample,
        id: id.replace('live_', 'gen_'),
        status: 'completed',
        output: '/media/ocean.mp4',
      },
    );
    const config = { ...f.videoConfig, apiKey: 'pr_test_' + '1'.repeat(48) };
    const result = await generateWithPixelRouterVideo(config, {
      prompt,
      duration: 5,
      resolution: '720p',
    });
    expect(result.url).toBe('https://pixelrouter.ai/media/ocean.mp4');
    expect(f.body(3)).not.toHaveProperty('duration');
    expect(f.body(3)).not.toHaveProperty('resolution');
  });

  it.each([
    { cost_usd: 3 },
    { cost_usd: null },
    { model: 'auto' },
    { type: 'image' },
    { sandbox: true },
  ])('rejects invalid or over-budget quotes before submission (%j)', async (change) => {
    const f = fixture({ ...quote, ...change });
    await expect(generateWithPixelRouterVideo(f.videoConfig, { prompt })).rejects.toThrow(
      'Pixel Router',
    );
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not silently raise the cap on a pinned quote', async () => {
    const f = fixture(quote, { ...quote, cost_usd: 0.32 });
    await expect(generateWithPixelRouterVideo(f.videoConfig, { prompt })).rejects.toThrow(
      'over-budget',
    );
    expect(f.fetchImpl).toHaveBeenCalledTimes(2);
  });
  it.each([{ frozen: true }, { key_remaining_usd: 0.25 }, { available_usd: 0.25 }])(
    'checks usable funds before submitting (%j)',
    async (changes) => {
      const f = fixture(quote, quote, { ...funds, ...changes });
      await expect(generateWithPixelRouterVideo(f.videoConfig, { prompt })).rejects.toThrow(
        'balance',
      );
      expect(f.fetchImpl).toHaveBeenCalledTimes(3);
    },
  );
  it('does not echo upstream errors or expose the key on redirects', async () => {
    const f = fixture(
      Response.json(
        { error: key },
        { status: 302, headers: { Location: 'https://elsewhere.example' } },
      ),
    );
    await expect(generateWithPixelRouterVideo(f.videoConfig, { prompt })).rejects.toThrow(
      /^Pixel Router request failed \(HTTP 302\)$/,
    );
    expect(f.fetchImpl.mock.calls[0][1]?.redirect).toBe('manual');
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects an output with embedded credentials', async () => {
    const f = fixture(quote, quote, funds, {
      ...job,
      status: 'completed',
      output: 'https://user:pass@cdn.example.org/asset',
    });
    await expect(generateWithPixelRouterVideo(f.videoConfig, { prompt })).rejects.toThrow(
      'output URL',
    );
  });

  it('honors cancellation during polling', async () => {
    const f = fixture(quote, quote, funds, job);
    const controller = new AbortController();
    await expect(
      generateWithPixelRouterVideo(
        f.videoConfig,
        { prompt, signal: controller.signal },
        { onSubmitted: () => controller.abort() },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.fetchImpl).toHaveBeenCalledTimes(4);
  });
});
