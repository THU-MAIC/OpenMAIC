import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateWithGrokVideo } from '@/lib/media/adapters/grok-video-adapter';
import { generateWithHappyHorse } from '@/lib/media/adapters/happyhorse-adapter';
import { generateWithKling } from '@/lib/media/adapters/kling-adapter';
import { generateWithMiniMaxVideo } from '@/lib/media/adapters/minimax-video-adapter';
import { generateWithSeedance } from '@/lib/media/adapters/seedance-adapter';

const fetchMock = vi.fn();

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('polled video adapter compatibility', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['doubao-seedance-2-0-260128', 'doubao-seedance-2-0-mini-260615'])(
    'keeps Seedance task routing and success extraction unchanged for %s',
    async (model) => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'seed-task' })).mockResolvedValueOnce(
        jsonResponse({
          id: 'seed-task',
          model,
          status: 'succeeded',
          content: { video_url: 'https://cdn.example.com/seed.mp4' },
          resolution: '720p',
          ratio: '16:9',
          duration: 5,
        }),
      );

      const promise = generateWithSeedance(
        { providerId: 'seedance', apiKey: 'seed-key', model },
        { prompt: 'a paper city', aspectRatio: '16:9', resolution: '720p', duration: 5 },
      );

      await vi.advanceTimersByTimeAsync(4_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).model).toBe(model);
      await vi.advanceTimersByTimeAsync(1);

      await expect(promise).resolves.toEqual({
        url: 'https://cdn.example.com/seed.mp4',
        duration: 5,
        width: 1280,
        height: 720,
      });
      expect(fetchMock.mock.calls[1][0]).toBe(
        'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/seed-task',
      );
    },
  );

  it('sends the Seedance 2.0 values as given', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'seed-task' })).mockResolvedValueOnce(
      jsonResponse({
        id: 'seed-task',
        status: 'succeeded',
        content: { video_url: 'https://cdn.example.com/seed.mp4' },
        resolution: '4k',
        ratio: '21:9',
        duration: 11,
      }),
    );

    const promise = generateWithSeedance(
      { providerId: 'seedance', apiKey: 'seed-key', model: 'doubao-seedance-2-0-260128' },
      { prompt: 'a paper city', aspectRatio: 'adaptive', resolution: '4k', duration: -1 },
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await promise;

    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toMatchObject({
      ratio: 'adaptive',
      resolution: '4k',
      duration: -1,
    });
  });

  it.each([
    ['16:9', '16:9'],
    ['adaptive', 'adaptive'],
    ['no ratio', undefined],
  ])('reports a 4k result with %s as 3840x2160', async (_case, ratio) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'seed-task' })).mockResolvedValueOnce(
      jsonResponse({
        id: 'seed-task',
        status: 'succeeded',
        content: { video_url: 'https://cdn.example.com/seed.mp4' },
        resolution: '4k',
        ...(ratio ? { ratio } : {}),
        duration: 15,
      }),
    );

    const promise = generateWithSeedance(
      { providerId: 'seedance', apiKey: 'seed-key', model: 'doubao-seedance-2-0-260128' },
      { prompt: 'a paper city', resolution: '4k', duration: 15 },
    );
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(promise).resolves.toMatchObject({ width: 3840, height: 2160, duration: 15 });
  });

  it('preserves the Seedance timeout message and exact poll count', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'seed-timeout' })).mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          id: 'seed-timeout',
          model: 'doubao-seedance-2-0-260128',
          status: 'running',
        }),
      ),
    );
    const promise = generateWithSeedance(
      { providerId: 'seedance', apiKey: 'seed-key', model: 'doubao-seedance-2-0-260128' },
      { prompt: 'a paper city' },
    );
    const rejection = expect(promise).rejects.toThrow(
      'Seedance video generation timed out after 300s (task: seed-timeout)',
    );

    await vi.advanceTimersByTimeAsync(300_000);

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(61);
  });

  it('keeps Kling task routing and success extraction unchanged', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          message: 'success',
          data: { task_id: 'kling-task', task_status: 'submitted' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          message: 'success',
          data: {
            task_id: 'kling-task',
            task_status: 'succeed',
            task_result: {
              videos: [
                {
                  id: 'video-1',
                  url: 'https://cdn.example.com/kling.mp4',
                  duration: '5',
                },
              ],
            },
          },
        }),
      );

    const promise = generateWithKling(
      {
        providerId: 'kling',
        apiKey: 'access:secret',
        baseUrl: 'https://kling.example',
        model: 'kling-v2-6',
      },
      { prompt: 'a paper city', aspectRatio: '16:9', duration: 5 },
    );

    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/kling.mp4',
      duration: 5,
      width: 1280,
      height: 720,
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://kling.example/v1/videos/text2video/kling-task',
    );
    // No resolution: Kling's own default, std (720p).
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toMatchObject({
      model_name: 'kling-v2-6',
      mode: 'std',
      duration: '5',
      aspect_ratio: '16:9',
    });
  });

  function klingSucceeds(taskId: string) {
    return jsonResponse({
      code: 0,
      message: 'success',
      data: {
        task_id: taskId,
        task_status: 'succeed',
        task_result: {
          videos: [{ id: 'video-1', url: 'https://cdn.example.com/kling.mp4', duration: '10' }],
        },
      },
    });
  }

  const klingConfig = {
    providerId: 'kling',
    apiKey: 'access:secret',
    baseUrl: 'https://kling.example',
    model: 'kling-v2-6',
  } as const;

  it('requests 1080p from Kling as pro and reports a 1080p size', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          message: 'success',
          data: { task_id: 'kling-pro', task_status: 'submitted' },
        }),
      )
      .mockResolvedValueOnce(klingSucceeds('kling-pro'));

    const promise = generateWithKling(klingConfig, {
      prompt: 'a paper city',
      aspectRatio: '9:16',
      duration: 10,
      resolution: '1080p',
    });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/kling.mp4',
      duration: 10,
      width: 1080,
      height: 1920,
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toMatchObject({
      mode: 'pro',
      duration: '10',
      aspect_ratio: '9:16',
    });
  });

  it('submits nothing to Kling for a resolution it does not render', async () => {
    await expect(
      generateWithKling(klingConfig, { prompt: 'a paper city', resolution: '480p' }),
    ).rejects.toThrow('Kling does not support resolution 480p');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps polling a resumed Kling task whatever resolution it was submitted with', async () => {
    fetchMock.mockResolvedValueOnce(klingSucceeds('kling-old'));

    const promise = generateWithKling(
      klingConfig,
      { prompt: 'a paper city', aspectRatio: '1:1', resolution: '4k' },
      { resumeTaskId: 'kling-old' },
    );
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/kling.mp4',
      duration: 10,
      width: 720,
      height: 720,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://kling.example/v1/videos/text2video/kling-old');
  });

  it('preserves the Kling timeout message and exact poll count', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          message: 'success',
          data: { task_id: 'kling-timeout', task_status: 'submitted' },
        }),
      )
      .mockImplementation(() =>
        Promise.resolve(
          jsonResponse({
            code: 0,
            message: 'success',
            data: { task_id: 'kling-timeout', task_status: 'processing' },
          }),
        ),
      );
    const promise = generateWithKling(
      {
        providerId: 'kling',
        apiKey: 'access:secret',
        baseUrl: 'https://kling.example',
        model: 'kling-v2-6',
      },
      { prompt: 'a paper city' },
    );
    const rejection = expect(promise).rejects.toThrow(
      'Kling video generation timed out after 600s (task: kling-timeout)',
    );

    await vi.advanceTimersByTimeAsync(600_000);

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(121);
  });

  it('preserves the Kling terminal failure message', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          message: 'success',
          data: { task_id: 'kling-failed', task_status: 'submitted' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          message: 'success',
          data: {
            task_id: 'kling-failed',
            task_status: 'failed',
            task_status_msg: 'content rejected',
          },
        }),
      );
    const promise = generateWithKling(
      {
        providerId: 'kling',
        apiKey: 'access:secret',
        baseUrl: 'https://kling.example',
        model: 'kling-v2-6',
      },
      { prompt: 'a paper city' },
    );
    const rejection = expect(promise).rejects.toThrow(
      'Kling video generation failed: content rejected',
    );

    await vi.advanceTimersByTimeAsync(5_000);

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps Grok task routing and success extraction unchanged', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ request_id: 'grok-request' }))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'done',
          video: { url: 'https://cdn.example.com/grok.mp4', duration: 6 },
          model: 'grok-imagine-video',
        }),
      );

    const promise = generateWithGrokVideo(
      {
        providerId: 'grok-video',
        apiKey: 'grok-key',
        baseUrl: 'https://grok.example/v1',
        model: 'grok-imagine-video',
      },
      { prompt: 'a paper city', aspectRatio: '16:9', duration: 6 },
    );

    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    // No resolution was set, so Grok renders its default 480p.
    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/grok.mp4',
      duration: 6,
      width: 854,
      height: 480,
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      model: 'grok-imagine-video',
      prompt: 'a paper city',
      duration: 6,
      aspect_ratio: '16:9',
    });
    expect(fetchMock.mock.calls[1][0]).toBe('https://grok.example/v1/videos/grok-request');
  });

  it('sends Grok the requested aspect ratio and resolution', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ request_id: 'grok-portrait' }))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'done',
          video: { url: 'https://cdn.example.com/grok.mp4', duration: 10 },
        }),
      );

    const promise = generateWithGrokVideo(
      { providerId: 'grok-video', apiKey: 'grok-key', model: 'grok-imagine-video' },
      { prompt: 'a paper city', aspectRatio: '9:16', resolution: '720p', duration: 10 },
    );
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/grok.mp4',
      duration: 10,
      width: 720,
      height: 1280,
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      model: 'grok-imagine-video',
      prompt: 'a paper city',
      duration: 10,
      aspect_ratio: '9:16',
      resolution: '720p',
    });
  });

  it('keeps polling a resumed Grok task whatever options it was submitted with', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        status: 'done',
        video: { url: 'https://cdn.example.com/old.mp4', duration: 6 },
      }),
    );

    // Before Grok was validated per model, any resolution was kept but never sent.
    const promise = generateWithGrokVideo(
      { providerId: 'grok-video', apiKey: 'grok-key', model: 'grok-imagine-video' },
      { prompt: 'a paper city', aspectRatio: '1:1', resolution: '4k' },
      { resumeTaskId: 'grok-old' },
    );
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/old.mp4',
      duration: 6,
      width: 480,
      height: 480,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.x.ai/v1/videos/grok-old');
  });

  it('preserves the Grok timeout message and exact poll count', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ request_id: 'grok-timeout' }))
      .mockImplementation(() => Promise.resolve(jsonResponse({ status: 'pending', progress: 50 })));
    const promise = generateWithGrokVideo(
      {
        providerId: 'grok-video',
        apiKey: 'grok-key',
        baseUrl: 'https://grok.example/v1',
        model: 'grok-imagine-video',
      },
      { prompt: 'a paper city' },
    );
    const rejection = expect(promise).rejects.toThrow(
      'Grok video generation timed out after 600s (request: grok-timeout)',
    );

    await vi.advanceTimersByTimeAsync(600_000);

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(61);
  });

  it('preserves the Grok terminal failure message', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ request_id: 'grok-failed' }))
      .mockResolvedValueOnce(
        jsonResponse({ status: 'failed', progress: 42, model: 'grok-imagine-video' }),
      );
    const promise = generateWithGrokVideo(
      {
        providerId: 'grok-video',
        apiKey: 'grok-key',
        baseUrl: 'https://grok.example/v1',
        model: 'grok-imagine-video',
      },
      { prompt: 'a paper city' },
    );
    const rejection = expect(promise).rejects.toThrow(
      'Grok video generation failed: {"status":"failed","progress":42,"model":"grok-imagine-video"}',
    );

    await vi.advanceTimersByTimeAsync(10_000);

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps HappyHorse task routing and success extraction unchanged', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          output: { task_id: 'horse-task', task_status: 'PENDING' },
          request_id: 'request-1',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          output: {
            task_id: 'horse-task',
            task_status: 'SUCCEEDED',
            video_url: 'https://cdn.example.com/horse.mp4',
          },
          usage: { duration: 5, SR: 720, ratio: '16:9' },
        }),
      );

    const promise = generateWithHappyHorse(
      { providerId: 'happyhorse', apiKey: 'horse-key', model: 'happyhorse-1.0-t2v' },
      { prompt: 'a paper city', aspectRatio: '16:9', resolution: '720p', duration: 5 },
    );

    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/horse.mp4',
      duration: 5,
      width: 1280,
      height: 720,
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://dashscope.aliyuncs.com/api/v1/tasks/horse-task',
    );
  });

  it('keeps polling a resumed HappyHorse task whatever options it was submitted with', async () => {
    // The task reports no usage; the stored options were never validated.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        output: {
          task_id: 'horse-old',
          task_status: 'SUCCEEDED',
          video_url: 'https://cdn.example.com/old.mp4',
        },
      }),
    );
    const promise = generateWithHappyHorse(
      { providerId: 'happyhorse', apiKey: 'horse-key', model: 'happyhorse-1.0-t2v' },
      { prompt: 'a paper city', aspectRatio: '9:16', resolution: '4k' },
      { resumeTaskId: 'horse-old' },
    );

    await vi.advanceTimersByTimeAsync(15_000);
    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/old.mp4',
      duration: 5,
      width: 1080,
      height: 1920,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://dashscope.aliyuncs.com/api/v1/tasks/horse-old',
    );
  });

  it('preserves the HappyHorse timeout message and exact poll count', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ output: { task_id: 'horse-timeout', task_status: 'PENDING' } }),
      )
      .mockImplementation(() =>
        Promise.resolve(
          jsonResponse({ output: { task_id: 'horse-timeout', task_status: 'RUNNING' } }),
        ),
      );
    const promise = generateWithHappyHorse(
      { providerId: 'happyhorse', apiKey: 'horse-key', model: 'happyhorse-1.0-t2v' },
      { prompt: 'a paper city' },
    );
    const rejection = expect(promise).rejects.toThrow(
      'HappyHorse video generation timed out after 600s (task: horse-timeout)',
    );

    await vi.advanceTimersByTimeAsync(600_000);

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(41);
  });

  it('preserves the MiniMax terminal failure message', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ task_id: 'minimax-failed', base_resp: { status_code: 0, status_msg: '' } }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          task_id: 'minimax-failed',
          status: 'Fail',
          base_resp: { status_code: 1008, status_msg: 'quota exceeded' },
        }),
      );
    const promise = generateWithMiniMaxVideo(
      { providerId: 'minimax-video', apiKey: 'minimax-key', model: 'MiniMax-Hailuo-2.3' },
      { prompt: 'a paper city' },
    );
    const rejection = expect(promise).rejects.toThrow(
      'MiniMax Video generation failed: quota exceeded',
    );

    await vi.advanceTimersByTimeAsync(5_000);

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('preserves the MiniMax timeout message with the last status and exact poll count', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ task_id: 'minimax-timeout', base_resp: { status_code: 0, status_msg: '' } }),
      )
      .mockImplementation(() =>
        Promise.resolve(
          jsonResponse({
            task_id: 'minimax-timeout',
            status: 'Processing',
            base_resp: { status_code: 0, status_msg: '' },
          }),
        ),
      );
    const promise = generateWithMiniMaxVideo(
      { providerId: 'minimax-video', apiKey: 'minimax-key', model: 'MiniMax-Hailuo-2.3' },
      { prompt: 'a paper city' },
    );
    const rejection = expect(promise).rejects.toThrow(
      'MiniMax Video: timeout after 120 polls, last status: Processing',
    );

    await vi.advanceTimersByTimeAsync(600_000);

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(121);
  });

  it('routes MiniMax H3 models through the v2 task API', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'h3-task' })).mockResolvedValueOnce(
      jsonResponse({
        task: { status: 'succeeded', content: { url: 'https://cdn.example.com/h3.mp4' } },
      }),
    );
    const promise = generateWithMiniMaxVideo(
      {
        providerId: 'minimax-video',
        apiKey: 'gateway-key',
        baseUrl: 'https://gateway.example/minimax/',
        model: 'minimax-h3',
      },
      { prompt: 'a paper city', aspectRatio: '9:16', resolution: '2k', duration: 10 },
    );

    const [submitUrl, submitInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(submitUrl).toBe('https://gateway.example/minimax/v2/video_generation');
    expect(submitInit.headers).toMatchObject({ Authorization: 'Bearer gateway-key' });
    expect(JSON.parse(submitInit.body as string)).toEqual({
      model: 'minimax-h3',
      resolution: '2K',
      duration: 10,
      ratio: '9:16',
      content: [{ type: 'text', text: 'a paper city' }],
    });

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/h3.mp4',
      duration: 10,
      width: 1440,
      height: 2560,
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://gateway.example/minimax/v2/query/video_generation/h3-task',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports MiniMax H3 v2 dimensions for the requested aspect ratio', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ task_id: 'h3-square' }))
      .mockResolvedValueOnce(
        jsonResponse({ status: 'succeeded', content: { url: 'https://cdn.example.com/sq.mp4' } }),
      );
    const promise = generateWithMiniMaxVideo(
      {
        providerId: 'minimax-video',
        apiKey: 'gateway-key',
        baseUrl: 'https://gateway.example/minimax',
        model: 'minimax-h3',
      },
      { prompt: 'a paper city', aspectRatio: '1:1' },
    );

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/sq.mp4',
      duration: 6,
      width: 768,
      height: 768,
    });
  });

  it('prefers the size and length a finished H3 task reports', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: 'h3-reported' })).mockResolvedValueOnce(
      jsonResponse({
        status: 'succeeded',
        content: { url: 'https://cdn.example.com/h3.mp4' },
        resolution: '768P',
        duration: 8,
        ratio: '4:3',
      }),
    );
    const promise = generateWithMiniMaxVideo(
      { providerId: 'minimax-video', apiKey: 'gateway-key', model: 'MiniMax-H3' },
      { prompt: 'a paper city', aspectRatio: '16:9', resolution: '2k', duration: 10 },
    );

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/h3.mp4',
      duration: 8,
      width: 1024,
      height: 768,
    });
  });

  it('keeps polling a resumed H3 task whatever options it was submitted with', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ status: 'succeeded', content: { url: 'https://cdn.example.com/old.mp4' } }),
    );
    const promise = generateWithMiniMaxVideo(
      { providerId: 'minimax-video', apiKey: 'gateway-key', model: 'minimax-h3' },
      { prompt: 'a paper city', aspectRatio: 'adaptive', resolution: '1080p' },
      { resumeTaskId: 'h3-old' },
    );

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(promise).resolves.toEqual({
      url: 'https://cdn.example.com/old.mp4',
      duration: 6,
      width: 1366,
      height: 768,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.minimaxi.com/v2/query/video_generation/h3-old',
    );
  });

  it('reports a terminal MiniMax H3 v2 failure with its error message', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ task_id: 'h3-failed' }))
      .mockResolvedValueOnce(
        jsonResponse({ status: 'failed', error: { message: 'content moderation' } }),
      );
    const promise = generateWithMiniMaxVideo(
      {
        providerId: 'minimax-video',
        apiKey: 'gateway-key',
        baseUrl: 'https://gateway.example/minimax',
        model: 'minimax-h3-max',
      },
      { prompt: 'a paper city' },
    );
    const rejection = expect(promise).rejects.toThrow(
      'MiniMax Video generation failed: content moderation',
    );

    await vi.advanceTimersByTimeAsync(5_000);

    await rejection;
    expect(fetchMock.mock.calls[0][0]).toBe('https://gateway.example/minimax/v2/video_generation');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
