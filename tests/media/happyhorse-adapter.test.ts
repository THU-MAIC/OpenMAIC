import { beforeEach, describe, expect, test, vi } from 'vitest';
import { pollHappyHorseTask, submitHappyHorseTask } from '@/lib/media/adapters/happyhorse-adapter';
import type { VideoGenerationConfig } from '@/lib/media/types';

const fetchMock = vi.fn();

vi.stubGlobal('fetch', fetchMock);

const config: VideoGenerationConfig = {
  providerId: 'happyhorse',
  apiKey: 'test-key',
  model: 'happyhorse-1.0-t2v',
};

describe('HappyHorse video adapter', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  test('submits an async DashScope video synthesis task', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        output: {
          task_status: 'PENDING',
          task_id: 'task-123',
        },
        request_id: 'request-123',
      }),
    });

    const taskId = await submitHappyHorseTask(config, {
      prompt: 'A cardboard city at night',
      aspectRatio: '16:9',
      duration: 5,
      resolution: '720p',
    });

    expect(taskId).toBe('task-123');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis',
      {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: 'Bearer test-key',
          'Content-Type': 'application/json',
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify({
          model: 'happyhorse-1.0-t2v',
          input: {
            prompt: 'A cardboard city at night',
          },
          parameters: {
            resolution: '720P',
            ratio: '16:9',
            duration: 5,
            watermark: false,
          },
        }),
      },
    );
  });

  test('returns a video result when polling succeeds', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        output: {
          task_id: 'task-123',
          task_status: 'SUCCEEDED',
          video_url: 'https://example.com/video.mp4',
        },
        usage: {
          duration: 5,
          SR: 720,
          ratio: '16:9',
        },
      }),
    });

    const result = await pollHappyHorseTask(config, 'task-123');

    expect(result).toEqual({
      url: 'https://example.com/video.mp4',
      duration: 5,
      width: 1280,
      height: 720,
    });
  });

  function submitted() {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ output: { task_status: 'PENDING', task_id: 'task-123' } }),
    });
  }

  function sentParameters(): Record<string, unknown> {
    return JSON.parse(fetchMock.mock.calls[0][1].body).parameters;
  }

  test.each([
    ['480p', '480P'],
    ['720p', '720P'],
    ['1080p', '1080P'],
  ] as const)('sends resolution %s as %s', async (resolution, sent) => {
    submitted();
    await submitHappyHorseTask(config, { prompt: 'p', resolution, aspectRatio: '9:21' });
    expect(sentParameters()).toMatchObject({ resolution: sent, ratio: '9:21' });
  });

  test('leaves an unset resolution to HappyHorse', async () => {
    submitted();
    await submitHappyHorseTask(config, { prompt: 'p' });
    expect(sentParameters()).toEqual({ ratio: '16:9', duration: 5, watermark: false });
  });

  test('refuses a resolution HappyHorse does not render before any request', async () => {
    await expect(submitHappyHorseTask(config, { prompt: 'p', resolution: '4k' })).rejects.toThrow(
      'HappyHorse does not support resolution 4k',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  function succeeds(usage?: Record<string, unknown>) {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        output: {
          task_id: 'task-123',
          task_status: 'SUCCEEDED',
          video_url: 'https://example.com/video.mp4',
        },
        ...(usage ? { usage } : {}),
      }),
    });
  }

  test('estimates a portrait size with the tier as the short side', async () => {
    succeeds({ duration: 5, SR: 720, ratio: '9:16' });
    await expect(pollHappyHorseTask(config, 'task-123')).resolves.toMatchObject({
      width: 720,
      height: 1280,
    });
  });

  test("falls back to the request's values when the task reports none", async () => {
    succeeds();
    await expect(
      pollHappyHorseTask(config, 'task-123', {
        prompt: 'p',
        resolution: '480p',
        aspectRatio: '4:5',
        duration: 12,
      }),
    ).resolves.toEqual({
      url: 'https://example.com/video.mp4',
      duration: 12,
      width: 480,
      height: 600,
    });
  });

  test('estimates with the default tier when the stored resolution cannot be read', async () => {
    succeeds();
    await expect(
      pollHappyHorseTask(config, 'task-123', { prompt: 'p', resolution: '4k' }),
    ).resolves.toEqual({
      url: 'https://example.com/video.mp4',
      duration: 5,
      // The default tier, 720P: what earlier versions submitted for a value
      // other than 1080p.
      width: 1280,
      height: 720,
    });
  });

  test('throws provider error details when polling fails', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        output: {
          task_id: 'task-123',
          task_status: 'FAILED',
          code: 'InvalidParameter',
          message: 'The parameter is invalid.',
        },
      }),
    });

    await expect(pollHappyHorseTask(config, 'task-123')).rejects.toThrow(
      'HappyHorse video generation failed: InvalidParameter: The parameter is invalid.',
    );
  });
});
