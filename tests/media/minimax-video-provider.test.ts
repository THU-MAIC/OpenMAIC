import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VideoGenerationOptions, VideoResolution } from '@/lib/media/types';
import { validateVideoOptions } from '@/lib/media/video-capabilities';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import { generateWithMiniMaxVideo } from '@/lib/media/adapters/minimax-video-adapter';

describe('MiniMax video provider', () => {
  it('does not expose Hailuo 2.3 Fast in the current T2V-only model list', () => {
    const modelIds = VIDEO_PROVIDERS['minimax-video'].models.map((model) => model.id);

    expect(modelIds).toContain('MiniMax-Hailuo-2.3');
    expect(modelIds).not.toContain('MiniMax-Hailuo-2.3-Fast');
  });
});

describe('MiniMax video resolution mapping', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function mockOneGeneration() {
    vi.stubGlobal('fetch', fetchMock);
    // Submit returns a task_id; the first poll reports Success with a file, and
    // the file-retrieve returns a url — a clean single-pass generation so we can
    // inspect the submit request body (the part under test).
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ task_id: 't1', base_resp: { status_code: 0 } }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'Success',
            file_id: 'f1',
            video_width: 1280,
            video_height: 720,
            base_resp: { status_code: 0 },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            file: { file_id: 'f1', download_url: 'https://cdn.example.com/v.mp4' },
            base_resp: { status_code: 0 },
          }),
          { status: 200 },
        ),
      );
  }

  async function submitBodyFor(model: string, options: VideoGenerationOptions) {
    mockOneGeneration();
    const promise = generateWithMiniMaxVideo(
      { providerId: 'minimax-video', apiKey: 'k', model },
      options,
    );
    // Drain the single inter-poll setTimeout so the loop reaches the response.
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;
    expect(result.url).toBe('https://cdn.example.com/v.mp4');
    return JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
  }

  // Hailuo's mid tier is 768P (it rejects 720P with "2013 ... does not support
  // resolution 720P"); T2V-01's documented one is 720P.
  it.each([
    ['MiniMax-Hailuo-2.3', undefined, '768P'],
    ['MiniMax-Hailuo-2.3', '768p', '768P'],
    ['MiniMax-Hailuo-2.3', '1080p', '1080P'],
    ['T2V-01', undefined, '720P'],
    ['T2V-01-Director', '720p', '720P'],
  ])('sends %s resolution %s as %s', async (model, resolution, expected) => {
    const { options } = validateVideoOptions('minimax-video', model, {
      prompt: 'hi',
      ...(resolution ? { resolution: resolution as VideoResolution } : {}),
    });
    const body = await submitBodyFor(model, options);
    expect(body.resolution).toBe(expected);
    expect(body).not.toHaveProperty('aspect_ratio');
    expect(body).not.toHaveProperty('ratio');
  });

  it('leaves an unset resolution to MiniMax for a direct caller', async () => {
    const body = await submitBodyFor('T2V-01', { prompt: 'hi' });
    expect(body).not.toHaveProperty('resolution');
    expect(body.duration).toBe(6);
  });

  it('submits nothing for a resolution MiniMax does not render', async () => {
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      generateWithMiniMaxVideo(
        { providerId: 'minimax-video', apiKey: 'k', model: 'MiniMax-Hailuo-2.3' },
        { prompt: 'hi', resolution: '4k' },
      ),
    ).rejects.toThrow('MiniMax Video does not support resolution 4k');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
