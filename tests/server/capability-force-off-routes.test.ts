import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';

// Force-off route guards (#665): mirror the TTS contract — a server-disabled
// provider is rejected with 403 PROVIDER_DISABLED before any credential or
// generation logic runs, and a disabled provider is never picked as the
// server-side default.

const mocks = vi.hoisted(() => ({
  generateImage: vi.fn(),
  testImageConnectivity: vi.fn(),
  generateVideo: vi.fn(),
  testVideoConnectivity: vi.fn(),
  transcribeAudio: vi.fn(),
}));

vi.mock('@/lib/server/media/image-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/media/image-registry')>();
  return {
    ...actual,
    generateImage: mocks.generateImage,
    testImageConnectivity: mocks.testImageConnectivity,
  };
});

vi.mock('@/lib/server/media/video-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/media/video-registry')>();
  return {
    ...actual,
    generateVideo: mocks.generateVideo,
    testVideoConnectivity: mocks.testVideoConnectivity,
  };
});

vi.mock('@/lib/audio/asr-providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audio/asr-providers')>();
  return { ...actual, transcribeAudio: mocks.transcribeAudio };
});

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

const CAP_ENV_PREFIXES = [
  'IMAGE_OPENAI',
  'IMAGE_SEEDREAM',
  'IMAGE_QWEN_IMAGE',
  'IMAGE_NANO_BANANA',
  'IMAGE_MINIMAX',
  'IMAGE_GROK',
  'IMAGE_LEMONADE',
  'IMAGE_COMFYUI',
  'VIDEO_SEEDANCE',
  'VIDEO_KLING',
  'VIDEO_VEO',
  'VIDEO_SORA',
  'VIDEO_MINIMAX',
  'VIDEO_GROK',
  'VIDEO_HAPPYHORSE',
  'ASR_OPENAI',
  'ASR_QWEN',
  'ASR_AZURE',
  'ASR_FUNASR',
  'ASR_LEMONADE',
  'ASR_BROWSER_NATIVE',
];

function clearCapabilityEnv() {
  for (const prefix of CAP_ENV_PREFIXES) {
    delete process.env[`${prefix}_API_KEY`];
    delete process.env[`${prefix}_BASE_URL`];
    delete process.env[`${prefix}_MODELS`];
    delete process.env[`${prefix}_ENABLED`];
  }
}

async function deployment(config: ModelConfigFile | null) {
  const { setDeploymentConfigForTests } = await import('@/lib/server/model-config/runtime');
  setDeploymentConfigForTests({
    layer: config && { source: 'deployment', config },
    legacy: false,
    notices: [],
  });
}

function jsonRequest(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function transcriptionRequest(providerId: string): NextRequest {
  const form = new FormData();
  form.append('audio', new File([new Uint8Array([1, 2, 3])], 'test.wav', { type: 'audio/wav' }));
  form.append('providerId', providerId);
  return new NextRequest('http://localhost/api/transcription', {
    method: 'POST',
    body: form,
  });
}

describe('capability force-off route guards (#665)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    clearCapabilityEnv();
    await deployment(null);
    mocks.generateImage.mockReset().mockResolvedValue({ url: 'https://example.com/img.png' });
    mocks.testImageConnectivity.mockReset().mockResolvedValue({ success: true, message: 'ok' });
    mocks.generateVideo.mockReset().mockResolvedValue({
      url: 'https://example.com/v.mp4',
      width: 1920,
      height: 1080,
      duration: 5,
    });
    mocks.testVideoConnectivity.mockReset().mockResolvedValue({ success: true, message: 'ok' });
    mocks.transcribeAudio.mockReset().mockResolvedValue({ text: 'hello' });
  });

  describe('image', () => {
    it('POST /api/generate/image returns 403 PROVIDER_DISABLED for a force-disabled provider', async () => {
      await deployment({
        providers: { media: { preset: 'openai-image', apiKey: 'key' } },
        slots: { image: 'media:gpt-image-2' },
      });
      vi.stubEnv('IMAGE_OPENAI_ENABLED', 'false');
      const { POST } = await import('@/app/api/generate/image/route');

      const res = await POST(
        jsonRequest('http://localhost/api/generate/image', { prompt: 'a cat' }),
      );
      const json = await res.json();

      expect(res.status).toBe(403);
      expect(json).toMatchObject({ success: false, errorCode: 'PROVIDER_DISABLED' });
      expect(mocks.generateImage).not.toHaveBeenCalled();
    });

    it('rejects a retired header before a disabled provider can be called', async () => {
      vi.stubEnv('IMAGE_OPENAI_ENABLED', 'false');
      vi.stubEnv('ACCESS_CODE', '');
      const { middleware } = await import('@/middleware');
      const response = await middleware(
        jsonRequest(
          'http://localhost/api/generate/image',
          { prompt: 'a cat' },
          {
            'x-image-provider': 'openai-image',
            'x-api-key': 'client-key',
          },
        ),
      );
      expect(response.status).toBe(400);
      expect(mocks.generateImage).not.toHaveBeenCalled();
    });

    it('does not pick a disabled provider as the server default (MISSING_PROVIDER)', async () => {
      vi.stubEnv('IMAGE_OPENAI_API_KEY', 'sk-img');
      vi.stubEnv('IMAGE_OPENAI_ENABLED', 'false');
      const { POST } = await import('@/app/api/generate/image/route');

      // No x-image-provider header ⇒ server default resolution, which skips the
      // disabled provider, leaving nothing configured.
      const res = await POST(
        jsonRequest('http://localhost/api/generate/image', { prompt: 'a cat' }),
      );
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json).toMatchObject({ success: false, errorCode: 'MISSING_PROVIDER' });
      expect(mocks.generateImage).not.toHaveBeenCalled();
    });

    it('sizes GPT Image 2 requests for the model before calling the image provider', async () => {
      await deployment({
        providers: { media: { preset: 'openai-image', apiKey: 'key' } },
        slots: { image: 'media:gpt-image-2' },
      });
      const { POST } = await import('@/app/api/generate/image/route');

      const res = await POST(
        jsonRequest('http://localhost/api/generate/image', {
          prompt: 'a plant',
          aspectRatio: '16:9',
        }),
      );

      expect(res.status).toBe(200);
      expect(mocks.generateImage).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'openai-image', model: 'gpt-image-2' }),
        expect.objectContaining({ width: 1536, height: 864 }),
      );
    });

    it('answers 400 for a size the model does not take, without calling the provider', async () => {
      await deployment({
        providers: { media: { preset: 'openai-image', apiKey: 'key' } },
        slots: { image: 'media:gpt-image-2' },
      });
      const { POST } = await import('@/app/api/generate/image/route');

      const res = await POST(
        jsonRequest('http://localhost/api/generate/image', {
          prompt: 'a plant',
          width: 1024,
          height: 576,
        }),
      );
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
      // What the model accepts, never which provider or model it is.
      expect(json.error).toContain('Unsupported image size: size 1024x576 is not supported');
      expect(json.error).not.toMatch(/openai|gpt/i);
      expect(mocks.generateImage).not.toHaveBeenCalled();
    });

    it('POST /api/verify-image-provider returns 403 for a force-disabled provider', async () => {
      await deployment({
        providers: { media: { preset: 'openai-image', apiKey: 'key', models: ['gpt-image-2'] } },
      });
      vi.stubEnv('IMAGE_OPENAI_ENABLED', 'false');
      const { POST } = await import('@/app/api/verify-image-provider/route');

      const res = await POST(
        jsonRequest('http://localhost/api/verify-image-provider', {
          provider: 'media',
          model: 'gpt-image-2',
        }),
      );
      const json = await res.json();

      expect(res.status).toBe(403);
      expect(json).toMatchObject({ success: false, errorCode: 'PROVIDER_DISABLED' });
      expect(mocks.testImageConnectivity).not.toHaveBeenCalled();
    });

    it('POST /api/verify-image-provider reaches the provider when it is enabled', async () => {
      await deployment({
        providers: { media: { preset: 'openai-image', apiKey: 'key', models: ['gpt-image-2'] } },
      });
      const { POST } = await import('@/app/api/verify-image-provider/route');

      const res = await POST(
        jsonRequest('http://localhost/api/verify-image-provider', {
          provider: 'media',
          model: 'gpt-image-2',
        }),
      );

      expect(res.status).toBe(200);
      expect(mocks.testImageConnectivity).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'openai-image', model: 'gpt-image-2' }),
      );
    });
  });

  describe('video', () => {
    it('POST /api/generate/video returns 403 PROVIDER_DISABLED for a force-disabled provider', async () => {
      await deployment({
        providers: { media: { preset: 'grok-video', apiKey: 'key' } },
        slots: { video: 'media:grok-imagine-video' },
      });
      vi.stubEnv('VIDEO_GROK_ENABLED', 'false');
      const { POST } = await import('@/app/api/generate/video/route');

      const res = await POST(
        jsonRequest('http://localhost/api/generate/video', { prompt: 'a cat' }),
      );
      const json = await res.json();

      expect(res.status).toBe(403);
      expect(json).toMatchObject({ success: false, errorCode: 'PROVIDER_DISABLED' });
      expect(mocks.generateVideo).not.toHaveBeenCalled();
    });

    it('POST /api/generate/video reaches the provider when it is enabled', async () => {
      await deployment({
        providers: { media: { preset: 'grok-video', apiKey: 'key' } },
        slots: { video: 'media:grok-imagine-video' },
      });
      const { POST } = await import('@/app/api/generate/video/route');

      const res = await POST(
        jsonRequest('http://localhost/api/generate/video', { prompt: 'a cat' }),
      );

      expect(res.status).toBe(200);
      expect(mocks.generateVideo).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'grok-video', model: 'grok-imagine-video' }),
        expect.objectContaining({ prompt: 'a cat' }),
      );
    });

    it('does not pick a disabled provider as the server default (MISSING_PROVIDER)', async () => {
      vi.stubEnv('VIDEO_GROK_API_KEY', 'xai-video');
      vi.stubEnv('VIDEO_GROK_ENABLED', 'false');
      const { POST } = await import('@/app/api/generate/video/route');

      const res = await POST(
        jsonRequest('http://localhost/api/generate/video', { prompt: 'a cat' }),
      );
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json).toMatchObject({ success: false, errorCode: 'MISSING_PROVIDER' });
      expect(mocks.generateVideo).not.toHaveBeenCalled();
    });

    it('POST /api/verify-video-provider returns 403 for a force-disabled provider', async () => {
      await deployment({
        providers: {
          media: { preset: 'grok-video', apiKey: 'key', models: ['grok-imagine-video'] },
        },
      });
      vi.stubEnv('VIDEO_GROK_ENABLED', 'false');
      const { POST } = await import('@/app/api/verify-video-provider/route');

      const res = await POST(
        jsonRequest('http://localhost/api/verify-video-provider', {
          provider: 'media',
          model: 'grok-imagine-video',
        }),
      );
      const json = await res.json();

      expect(res.status).toBe(403);
      expect(json).toMatchObject({ success: false, errorCode: 'PROVIDER_DISABLED' });
      expect(mocks.testVideoConnectivity).not.toHaveBeenCalled();
    });

    it('POST /api/verify-video-provider reaches the provider when it is enabled', async () => {
      await deployment({
        providers: {
          media: { preset: 'grok-video', apiKey: 'key', models: ['grok-imagine-video'] },
        },
      });
      const { POST } = await import('@/app/api/verify-video-provider/route');

      const res = await POST(
        jsonRequest('http://localhost/api/verify-video-provider', {
          provider: 'media',
          model: 'grok-imagine-video',
        }),
      );

      expect(res.status).toBe(200);
      expect(mocks.testVideoConnectivity).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'grok-video', model: 'grok-imagine-video' }),
      );
    });
  });

  describe('asr (transcription)', () => {
    it('POST /api/transcription returns 403 PROVIDER_DISABLED for a force-disabled provider', async () => {
      vi.stubEnv('ASR_OPENAI_API_KEY', 'sk-asr');
      vi.stubEnv('ASR_OPENAI_ENABLED', 'false');
      const { POST } = await import('@/app/api/transcription/route');

      const res = await POST(transcriptionRequest('openai-whisper'));
      const json = await res.json();

      expect(res.status).toBe(403);
      expect(json).toMatchObject({ success: false, errorCode: 'PROVIDER_DISABLED' });
      expect(mocks.transcribeAudio).not.toHaveBeenCalled();
    });

    it('fails loudly instead of guessing a vendor when no enabled ASR backend exists', async () => {
      vi.stubEnv('ASR_OPENAI_API_KEY', 'sk-asr');
      vi.stubEnv('ASR_OPENAI_ENABLED', 'false');
      const { POST } = await import('@/app/api/transcription/route');

      // No providerId in the form and no enabled server backend must not fall
      // through to a hardcoded vendor default.
      const form = new FormData();
      form.append(
        'audio',
        new File([new Uint8Array([1, 2, 3])], 'test.wav', { type: 'audio/wav' }),
      );
      const res = await POST(
        new NextRequest('http://localhost/api/transcription', { method: 'POST', body: form }),
      );
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json).toMatchObject({ success: false, errorCode: 'MISSING_PROVIDER' });
      expect(mocks.transcribeAudio).not.toHaveBeenCalled();
    });

    it('uses an enabled server ASR backend when the client omits providerId', async () => {
      vi.stubEnv('ASR_OPENAI_API_KEY', 'sk-openai');
      vi.stubEnv('ASR_OPENAI_ENABLED', 'false');
      await deployment({
        providers: { speech: { preset: 'qwen-asr', apiKey: 'sk-qwen' } },
        slots: { asr: 'speech:qwen3-asr-flash' },
      });
      const { POST } = await import('@/app/api/transcription/route');

      const form = new FormData();
      form.append(
        'audio',
        new File([new Uint8Array([1, 2, 3])], 'test.wav', { type: 'audio/wav' }),
      );
      const res = await POST(
        new NextRequest('http://localhost/api/transcription', { method: 'POST', body: form }),
      );

      expect(res.status).toBe(200);
      expect(mocks.transcribeAudio).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'qwen-asr', apiKey: 'sk-qwen' }),
        expect.any(File),
      );
    });
  });
});
