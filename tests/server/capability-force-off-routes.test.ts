import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';

// Force-off route guards (#665): mirror the TTS contract — a server-disabled
// provider is rejected with 403 PROVIDER_DISABLED before any credential or
// generation logic runs, and a disabled provider is never picked as the
// server-side default.

const mocks = vi.hoisted(() => ({
  testImageConnectivity: vi.fn(),
  testVideoConnectivity: vi.fn(),
  transcribeAudio: vi.fn(),
}));

vi.mock('@/lib/server/media/image-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/media/image-registry')>();
  return {
    ...actual,
    testImageConnectivity: mocks.testImageConnectivity,
  };
});

vi.mock('@/lib/server/media/video-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/media/video-registry')>();
  return {
    ...actual,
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
    mocks.testImageConnectivity.mockReset().mockResolvedValue({ success: true, message: 'ok' });
    mocks.testVideoConnectivity.mockReset().mockResolvedValue({ success: true, message: 'ok' });
    mocks.transcribeAudio.mockReset().mockResolvedValue({ text: 'hello' });
  });

  describe('image', () => {
    it('rejects a retired header before a disabled provider can be called', async () => {
      vi.stubEnv('IMAGE_OPENAI_ENABLED', 'false');
      vi.stubEnv('ACCESS_CODE', '');
      const { proxy } = await import('@/proxy');
      const response = await proxy(
        jsonRequest(
          'http://localhost/api/verify-image-provider',
          { prompt: 'a cat' },
          {
            'x-image-provider': 'openai-image',
            'x-api-key': 'client-key',
          },
        ),
      );
      expect(response.status).toBe(400);
      expect(mocks.testImageConnectivity).not.toHaveBeenCalled();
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
    it('POST /api/transcription refuses a retired provider field before slot resolution', async () => {
      vi.stubEnv('ASR_OPENAI_API_KEY', 'sk-asr');
      vi.stubEnv('ASR_OPENAI_ENABLED', 'false');
      const { POST } = await import('@/app/api/transcription/route');

      const res = await POST(transcriptionRequest('openai-whisper'));
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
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
