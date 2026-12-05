/**
 * Atlas Cloud image/video adapter contract tests.
 *
 * These pin the request shapes sent to Atlas Cloud's task API and the
 * submit → poll state machine. `fetch` is stubbed, so nothing bills.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  atlasCloudBaseUrl,
  generateWithAtlasCloudImage,
  testAtlasCloudImageConnectivity,
} from '@/lib/media/adapters/atlascloud-image-adapter';
import { generateWithAtlasCloudVideo } from '@/lib/media/adapters/atlascloud-video-adapter';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import { validateVideoOptions } from '@/lib/media/video-capabilities';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function task(status: string, extra: Record<string, unknown> = {}) {
  return { code: 200, message: '', data: { id: 't-1', status, ...extra } };
}

describe('atlasCloudBaseUrl', () => {
  it.each([
    [undefined, 'https://api.atlascloud.ai'],
    ['https://api.atlascloud.ai/', 'https://api.atlascloud.ai'],
    ['https://api.atlascloud.ai/v1', 'https://api.atlascloud.ai'],
    ['https://api.atlascloud.ai/api/v1/', 'https://api.atlascloud.ai'],
    ['https://proxy.example.com/atlas', 'https://proxy.example.com/atlas'],
  ])('normalises %s', (input, expected) => {
    expect(atlasCloudBaseUrl(input)).toBe(expected);
  });
});

describe('Atlas Cloud image adapter', () => {
  it('submits, polls until completed, and returns the image URL', async () => {
    vi.useFakeTimers();
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url);
      if (url.endsWith('/generateImage')) return jsonResponse(task('processing'));
      const polls = urls.filter((u) => u.endsWith('/prediction/t-1')).length;
      return jsonResponse(
        polls > 1
          ? task('completed', { outputs: ['https://cdn.example/a.png'] })
          : task('processing'),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const promise = generateWithAtlasCloudImage(
      {
        providerId: 'atlascloud-image',
        apiKey: 'k',
        model: 'bytedance/seedream-v5.5/text-to-image',
      },
      { prompt: 'a fox', aspectRatio: '16:9' },
    );
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toMatchObject({ url: 'https://cdn.example/a.png', width: 2048, height: 1152 });
    const [submitUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(submitUrl).toBe('https://api.atlascloud.ai/api/v1/model/generateImage');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer k');
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'bytedance/seedream-v5.5/text-to-image',
      prompt: 'a fox',
      size: '2048*1152',
    });
  });

  it('throws the provider reason when the task fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(task('failed', { error: 'blocked prompt' }))),
    );
    await expect(
      generateWithAtlasCloudImage(
        { providerId: 'atlascloud-image', apiKey: 'k', model: 'x' },
        { prompt: 'a fox' },
      ),
    ).rejects.toThrow(/failed: blocked prompt/);
  });

  it('throws when a completed task has no output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(task('completed', { outputs: [] }))),
    );
    await expect(
      generateWithAtlasCloudImage(
        { providerId: 'atlascloud-image', apiKey: 'k', model: 'x' },
        { prompt: 'a fox' },
      ),
    ).rejects.toThrow(/no image data/i);
  });

  it('surfaces an error envelope', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ code: 400, message: 'bad model' })),
    );
    await expect(
      generateWithAtlasCloudImage(
        { providerId: 'atlascloud-image', apiKey: 'k', model: 'x' },
        { prompt: 'a fox' },
      ),
    ).rejects.toThrow(/\(400\): bad model/);
  });

  it('probes /v1/models and reports a rejected key', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await testAtlasCloudImageConnectivity({
      providerId: 'atlascloud-image',
      apiKey: 'bad',
    });
    expect(result.success).toBe(false);
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://api.atlascloud.ai/v1/models',
    );
  });
});

describe('Atlas Cloud video adapter', () => {
  it('submits, polls until completed, and returns the video URL', async () => {
    vi.useFakeTimers();
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url);
      if (url.endsWith('/generateVideo')) return jsonResponse(task('processing'));
      const polls = urls.filter((u) => u.endsWith('/prediction/t-1')).length;
      return jsonResponse(
        polls > 1
          ? task('completed', { outputs: ['https://cdn.example/v.mp4'] })
          : task('processing'),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const promise = generateWithAtlasCloudVideo(
      {
        providerId: 'atlascloud-video',
        apiKey: 'k',
        model: 'bytedance/seedance-2.0-fast/text-to-video',
      },
      { prompt: 'a fox', aspectRatio: '16:9', duration: 5, resolution: '720p' },
    );
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toMatchObject({ url: 'https://cdn.example/v.mp4', duration: 5, width: 1280 });
    const [submitUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(submitUrl).toBe('https://api.atlascloud.ai/api/v1/model/generateVideo');
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'bytedance/seedance-2.0-fast/text-to-video',
      prompt: 'a fox',
      ratio: '16:9',
      duration: 5,
      resolution: '720p',
    });
  });

  it('names the aspect-ratio field aspect_ratio for Kling', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(task('completed', { outputs: ['https://cdn.example/k.mp4'] })),
    );
    vi.stubGlobal('fetch', fetchMock);

    await generateWithAtlasCloudVideo(
      {
        providerId: 'atlascloud-video',
        apiKey: 'k',
        model: 'kwaivgi/kling-v3.0-turbo/text-to-video',
      },
      { prompt: 'a fox', aspectRatio: '9:16' },
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ aspect_ratio: '9:16' });
    expect(JSON.parse(init.body as string)).not.toHaveProperty('ratio');
  });

  it('throws the provider reason when the task fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(task('failed', { error: 'content policy' }))),
    );
    await expect(
      generateWithAtlasCloudVideo(
        { providerId: 'atlascloud-video', apiKey: 'k', model: 'x' },
        { prompt: 'a fox' },
      ),
    ).rejects.toThrow(/failed: content policy/);
  });

  it('declares capabilities for every catalog model that validate their own defaults', () => {
    for (const model of VIDEO_PROVIDERS['atlascloud-video'].models) {
      expect(model.videoCapabilities).toBeDefined();
      const result = validateVideoOptions('atlascloud-video', model.id, { prompt: 'x' });
      expect(result).not.toHaveProperty('error');
    }
  });
});
