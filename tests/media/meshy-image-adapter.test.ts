import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  generateWithMeshyImage,
  MESHY_IMAGE_POLL_INTERVAL_MS,
} from '@/lib/media/adapters/meshy-image-adapter';
import type { ImageGenerationConfig } from '@/lib/media/types';

const mockFetch = vi.fn() as Mock;
vi.stubGlobal('fetch', mockFetch);

const config: ImageGenerationConfig = {
  providerId: 'meshy-image',
  apiKey: 'msy-test-key',
  baseUrl: 'https://api.meshy.example/',
  model: 'nano-banana-2',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Runs a generation to completion, stepping fake time through each poll. */
async function settle<T>(promise: Promise<T>, polls: number): Promise<T> {
  for (let i = 0; i < polls; i++) {
    await vi.advanceTimersByTimeAsync(MESHY_IMAGE_POLL_INTERVAL_MS);
  }
  return promise;
}

describe('meshy-image-adapter', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('submits a v2 text-to-image task and returns the first image once it succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce(json({ id: 'task-1', status: 'PENDING' }, 202))
      .mockResolvedValueOnce(json({ id: 'task-1', status: 'IN_PROGRESS', output: null }))
      .mockResolvedValueOnce(
        json({
          id: 'task-1',
          status: 'SUCCEEDED',
          output: { image_urls: ['https://assets.meshy.example/a.png'] },
        }),
      );

    const result = await settle(
      generateWithMeshyImage(config, { prompt: 'a red apple', aspectRatio: '16:9' }),
      2,
    );

    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      'https://api.meshy.example/openapi/v2/text-to-image',
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer msy-test-key' },
      }),
    );
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
      ai_model: 'nano-banana-2',
      prompt: 'a red apple',
      aspect_ratio: '16:9',
      background: 'opaque',
    });
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      'https://api.meshy.example/openapi/v2/tasks/task-1',
      { method: 'GET', redirect: 'manual', headers: { Authorization: 'Bearer msy-test-key' } },
    );
    expect(result).toEqual({
      url: 'https://assets.meshy.example/a.png',
      mimeType: 'image/png',
      width: 1024,
      height: 576,
    });
  });

  it('sends 1:1 when the request names no aspect ratio', async () => {
    mockFetch.mockResolvedValueOnce(json({ id: 'task-2' }, 202)).mockResolvedValueOnce(
      json({
        status: 'SUCCEEDED',
        output: { image_urls: ['https://assets.meshy.example/b.png'] },
      }),
    );

    const result = await settle(generateWithMeshyImage(config, { prompt: 'a cube' }), 1);

    expect(JSON.parse(mockFetch.mock.calls[0][1].body).aspect_ratio).toBe('1:1');
    expect(result).toMatchObject({ width: 1024, height: 1024 });
  });

  it('reports the task error when Meshy fails the task', async () => {
    mockFetch
      .mockResolvedValueOnce(json({ id: 'task-3' }, 202))
      .mockResolvedValueOnce(
        json({ status: 'FAILED', task_error: { message: 'prompt was rejected' } }),
      );

    const outcome = generateWithMeshyImage(config, { prompt: 'x' });
    const assertion = expect(outcome).rejects.toThrow(
      'Meshy image generation failed: prompt was rejected',
    );
    await vi.advanceTimersByTimeAsync(MESHY_IMAGE_POLL_INTERVAL_MS);
    await assertion;
  });

  it('fails a succeeded task that lists no image', async () => {
    mockFetch
      .mockResolvedValueOnce(json({ id: 'task-4' }, 202))
      .mockResolvedValueOnce(json({ status: 'SUCCEEDED', output: { image_urls: [] } }));

    const outcome = generateWithMeshyImage(config, { prompt: 'x' });
    const assertion = expect(outcome).rejects.toThrow('returned no image');
    await vi.advanceTimersByTimeAsync(MESHY_IMAGE_POLL_INTERVAL_MS);
    await assertion;
  });

  it('surfaces a refused submission with its status and body', async () => {
    mockFetch.mockResolvedValueOnce(
      json({ type: 'payment_required', message: 'Insufficient credits' }, 402),
    );

    await expect(generateWithMeshyImage(config, { prompt: 'x' })).rejects.toThrow(
      /Meshy image submit failed \(402\).*Insufficient credits/,
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('requires a model', async () => {
    await expect(
      generateWithMeshyImage({ ...config, model: undefined }, { prompt: 'x' }),
    ).rejects.toThrow('Meshy requires a model to be configured');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
