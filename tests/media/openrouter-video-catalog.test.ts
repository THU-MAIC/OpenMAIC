import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/generate/video/route';
import { jsonRequest } from '../server/generation-steps/helpers';

const { send, slot } = vi.hoisted(() => ({
  send: vi.fn(),
  slot: {
    providerId: 'openrouter-video',
    modelId: '',
    apiKey: 'test-key',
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

function generate(model: string, options = {}) {
  slot.modelId = model;
  return POST(
    jsonRequest('http://localhost/api/generate/video', { prompt: 'A river', ...options }),
  );
}

describe('OpenRouter video submissions', () => {
  const submitted: unknown[] = [];
  beforeEach(() => {
    submitted.length = 0;
    send.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith('/videos/models')) {
        return Response.json({ data: [veo, { id: 'other/model', supported_durations: [3, 5] }] });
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

  it('preserves the previous fallback for a model absent from the catalog', async () => {
    await generate('private/model', { duration: -1, aspectRatio: '2:1', resolution: '4k' });
    await generate('private/model', { duration: 8, aspectRatio: '21:9', resolution: '720p' });
    expect(submitted).toEqual([
      {
        model: 'private/model',
        prompt: 'A river',
        duration: 4,
        resolution: '480p',
        aspect_ratio: '16:9',
      },
      {
        model: 'private/model',
        prompt: 'A river',
        duration: 8,
        resolution: '720p',
        aspect_ratio: '21:9',
      },
    ]);
  });
});
