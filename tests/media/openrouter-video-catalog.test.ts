import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/generate/video/route';
import { openRouterVideoOptions } from '@/lib/media/adapters/openrouter-video-catalog';
import { recordGenerationUsage } from '@/lib/server/usage-storage';
import { jsonRequest } from '../server/generation-steps/helpers';

const { send, slot } = vi.hoisted(() => ({
  send: vi.fn(),
  slot: {
    providerId: 'openrouter-video',
    modelId: '',
    apiKey: 'test-key',
    baseUrl: 'https://gateway.example/v1',
    managed: false,
    origin: 'configuration',
  },
}));

vi.mock('@/lib/server/model-config/media', async (original) => ({
  ...(await original<typeof import('@/lib/server/model-config/media')>()),
  resolveMediaSlot: async () => slot,
}));
vi.mock('@/lib/server/provider-fetch', () => ({ providerFetch: send }));
vi.mock('@/lib/server/usage-storage', () => ({ recordGenerationUsage: vi.fn() }));

const veo = {
  id: 'google/veo-3.1',
  supported_durations: [4, 6, 8],
  supported_resolutions: ['720p', '1080p', '4K'],
  supported_aspect_ratios: ['16:9', '9:16'],
};

describe('OpenRouter video catalog', () => {
  const config = { providerId: 'openrouter-video', model: veo.id, apiKey: 'key' } as const;

  it('shares only successful, unauthenticated public lookups', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: [veo] }));
    await expect(openRouterVideoOptions({ ...config, fetchImpl })).rejects.toThrow(/503/);
    await openRouterVideoOptions({ ...config, fetchImpl });
    const choices = await openRouterVideoOptions({ ...config, fetchImpl, apiKey: 'another' });
    expect(choices.resolutions).toContain('4k');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(new Headers(fetchImpl.mock.calls[1][1].headers).has('authorization')).toBe(false);
  });

  it('keeps gateway catalogs scoped to the caller and filters bad choices', async () => {
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      const allowed = new Headers(init?.headers).get('authorization') === 'Bearer key';
      const row = {
        ...veo,
        supported_durations: [-2, -1, 0, 4, 4.5],
        supported_resolutions: ['720p', 'not a resolution'],
        supported_aspect_ratios: ['2:1', 'not a ratio'],
      };
      return Response.json({ data: allowed ? [row] : [] });
    };
    const gateway = { ...config, baseUrl: slot.baseUrl, fetchImpl };
    expect(await openRouterVideoOptions(gateway)).toMatchObject({
      durations: { values: [-1, 4] },
      resolutions: ['720p'],
      aspectRatios: ['2:1'],
    });
    expect(await openRouterVideoOptions({ ...gateway, apiKey: 'another' })).toMatchObject({
      source: 'legacy',
    });
  });
});

function generate(model: string, options = {}) {
  slot.modelId = model;
  return POST(
    jsonRequest('http://localhost/api/generate/video', { prompt: 'A river', ...options }),
  );
}

describe('OpenRouter video submissions', () => {
  const submitted: unknown[] = [];
  beforeEach(() => {
    vi.clearAllMocks();
    submitted.length = 0;
    send.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith('/videos/models')) {
        return Response.json({
          data: [
            veo,
            { id: 'other/model', supported_durations: [3, 5] },
            { id: 'partial', supported_resolutions: null },
          ],
        });
      }
      if (url.endsWith('/videos')) {
        submitted.push(JSON.parse(String(init.body)));
        return Response.json({ id: 'job', status: 'completed' });
      }
      return new Response('clip', { headers: { 'content-type': 'video/mp4' } });
    });
  });

  it('rejects unsupported values with the model’s choices before submitting a job', async () => {
    const response = await generate(veo.id, {
      duration: 5,
      aspectRatio: '4:3',
      resolution: '480p',
    });
    expect(response.status).toBe(400);
    const { error } = await response.json();
    expect(error).toContain('4, 6, 8 s');
    expect(error).toContain('16:9, 9:16');
    expect(error).toContain('720p, 1080p, 4k');
    expect(submitted).toHaveLength(0);
  });

  it('leaves defaults to the model and sends the catalog spelling of 4K', async () => {
    await generate(veo.id);
    await generate(veo.id, { resolution: '4k' });
    expect(submitted).toEqual([
      { model: veo.id, prompt: 'A river' },
      { model: veo.id, prompt: 'A river', resolution: '4K' },
    ]);
  });

  it('checks a non-seed model only on the fields it lists', async () => {
    expect((await generate('other/model', { duration: 4 })).status).toBe(400);
    await generate('other/model', { duration: 3, aspectRatio: '2:1' });
    expect(submitted).toEqual([
      { model: 'other/model', prompt: 'A river', duration: 3, aspect_ratio: '2:1' },
    ]);
  });

  it('rejects malformed options even when the catalog lists no choices', async () => {
    const response = await generate('partial', { resolution: 123, aspectRatio: {}, duration: 2.5 });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/resolution.*aspect ratio.*duration/);
    expect(submitted).toHaveLength(0);
  });

  it('leaves defaults to the provider during an outage and retries discovery on the next call', async () => {
    send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const model = 'bytedance/seedance-2.5';
    await generate(model, { duration: -1 });
    expect(submitted).toEqual([{ model, prompt: 'A river', duration: -1 }]);
    expect((await generate(veo.id, { duration: -1 })).status).toBe(400);
  });

  it('lets a portrait-only model choose an omitted course ratio and estimates an unreadable clip', async () => {
    const model = 'portrait';
    const catalog = { data: [{ id: model, supported_aspect_ratios: ['9:21'] }] };
    send.mockResolvedValueOnce(Response.json(catalog));
    await generate(model, { fromOutline: true });
    expect(submitted).toEqual([{ model, prompt: 'A river' }]);
    send.mockResolvedValueOnce(Response.json(catalog));
    const response = await generate(model, { aspectRatio: '9:21' });
    expect((await response.json()).result).toMatchObject({ width: 720, height: 1680 });
  });

  it('keeps old defaults on a gateway without a catalog endpoint', async () => {
    send.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await generate('private/model');
    expect(submitted[0]).toMatchObject({ duration: 4, resolution: '480p', aspect_ratio: '16:9' });
  });

  async function generateWithTrack(width: number, height: number, durationMs: number) {
    // Minimal MP4 headers. Audio can make the movie longer than its video track.
    function box(type: string, ...parts: Buffer[]) {
      const bytes = Buffer.concat([Buffer.alloc(8), ...parts]);
      bytes.writeUInt32BE(bytes.length);
      bytes.write(type, 4);
      return bytes;
    }
    const movie = Buffer.alloc(100);
    movie.writeUInt32BE(1000, 12);
    movie.writeUInt32BE(4011, 16);
    const video = Buffer.alloc(84);
    video.writeUInt32BE(durationMs, 20);
    video.writeUInt16BE(width, 76);
    video.writeUInt16BE(height, 80);
    const clip = box('moov', box('mvhd', movie), box('trak', box('tkhd', video)));
    send
      .mockResolvedValueOnce(Response.json({ data: [veo] }))
      .mockResolvedValueOnce(Response.json({ id: 'job', status: 'completed' }))
      .mockResolvedValueOnce(new Response(new Uint8Array(clip)));
    const response = await generate(veo.id);
    return (await response.json()).result;
  }

  it('records the downloaded video track, even when the request omitted duration and resolution', async () => {
    const result = await generateWithTrack(3840, 2160, 4000);
    expect(result).toMatchObject({ width: 3840, height: 2160, duration: 4 });
    expect(recordGenerationUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ quantity: 4 }),
    );
  });

  it('keeps the track dimensions when the track duration is unknown', async () => {
    const result = await generateWithTrack(144, 256, 0);
    expect(result).toMatchObject({ width: 144, height: 256, duration: 0 });
  });

  it.each([
    {},
    { duration: null, aspectRatio: null, resolution: null },
    { duration: 0 },
    { duration: 3, aspectRatio: '2:1', resolution: '8k' },
    { duration: -1, aspectRatio: 'adaptive', resolution: '4k' },
  ])('keeps the old defaults for an unlisted model with %j', async (options) => {
    await generate('private/model', options);
    expect(submitted[0]).toMatchObject({ duration: 4, resolution: '480p', aspect_ratio: '16:9' });
  });

  it('preserves supported values for an unlisted model', async () => {
    await generate('private/model', { duration: 8, aspectRatio: '21:9', resolution: '720p' });
    expect(submitted[0]).toMatchObject({ duration: 8, resolution: '720p', aspect_ratio: '21:9' });
  });
});
