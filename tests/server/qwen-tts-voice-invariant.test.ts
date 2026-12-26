import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ generateTTS: vi.fn() }));

vi.mock('@/lib/audio/tts-providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audio/tts-providers')>();
  return { ...actual, generateTTS: mocks.generateTTS };
});

import { speechCall } from '../helpers/speech-call';

function speak(voice: string, speed = 1.25) {
  return speechCall('synthesizeSpeech', { body: { text: 'Hello', voice, speed } });
}

function qwenSlot(models: string[]) {
  setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: { qwen: { preset: 'qwen-tts', apiKey: 'server-key', models } },
        slots: { tts: 'qwen:qwen3-tts-flash' },
      },
    },
    legacy: false,
    notices: [],
  });
}

describe('Qwen speech model-follows-voice invariant', () => {
  beforeEach(() => {
    qwenSlot(['qwen3-tts-flash', 'cosyvoice-v3.5-plus']);
    mocks.generateTTS.mockReset().mockResolvedValue({ audio: new Uint8Array([1]), format: 'wav' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setDeploymentConfigForTests();
  });

  it('follows a clone voice to an authorized server-managed clone target', async () => {
    qwenSlot(['qwen3-tts-flash', 'cosyvoice-v3.5-plus']);
    const response = await speak('cosyvoice-v3.5-plus-teacher-id');
    expect(response.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'server-key',
        modelId: 'cosyvoice-v3.5-plus',
      }),
      'Hello',
    );
  });

  it.each(['qwen-tts-vc-retired-id', 'cosyvoice-v3-flash-other-id'])(
    'returns a recoverable incompatibility for %s under flash-only authorization',
    async (voice) => {
      qwenSlot(['qwen3-tts-flash']);
      const response = await speak(voice);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: {
          code: 'QWEN_VC_RECLONE_REQUIRED',
          message: expect.stringContaining('re-clone'),
        },
      });
      expect(mocks.generateTTS).not.toHaveBeenCalled();
    },
  );
  it('rejects an unauthorized clone target before generation', async () => {
    qwenSlot(['qwen3-tts-flash']);
    const response = await speak('cosyvoice-v3.5-plus-new-id');
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe('PROVIDER_DISABLED');
    expect(mocks.generateTTS).not.toHaveBeenCalled();
  });

  it('speaks a catalog voice under flash-only slot authorization', async () => {
    qwenSlot(['qwen3-tts-flash']);
    const response = await speak('Cherry');
    expect(response.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'server-key',
        voice: 'Cherry',
        modelId: 'qwen3-tts-flash',
      }),
      'Hello',
    );
  });

  it('keeps a catalog voice on Qwen3 when clone models are authorized', async () => {
    const response = await speak('Cherry');
    expect(response.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({
        voice: 'Cherry',
        modelId: 'qwen3-tts-flash',
        speed: 1.25,
      }),
      'Hello',
    );
  });

  it('routes a clone voice to VC and normalizes speed', async () => {
    const response = await speak('cosyvoice-v3.5-plus-vendor-id');
    expect(response.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({
        voice: 'cosyvoice-v3.5-plus-vendor-id',
        modelId: 'cosyvoice-v3.5-plus',
        speed: 1,
      }),
      'Hello',
    );
  });

  it('trims a catalog voice before clone detection and rejects whitespace-only voices', async () => {
    const response = await speak(' Cherry ');
    expect(response.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({ voice: 'Cherry', modelId: 'qwen3-tts-flash' }),
      'Hello',
    );

    await expect(speak('   ')).rejects.toThrow('The contract refuses this body');
  });
});

it('keeps configured Qwen catalogue voices on the authorised normal model', async () => {
  setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: {
          qwen: {
            preset: 'qwen-tts',
            apiKey: 'server-key',
            models: ['qwen3-tts'],
            voices: [{ id: 'vivian', name: 'Vivian' }],
          },
        },
        slots: { tts: 'qwen:qwen3-tts' },
      },
    },
    legacy: false,
    notices: [],
  });
  mocks.generateTTS.mockReset().mockResolvedValue({ audio: new Uint8Array([1]), format: 'wav' });
  try {
    const response = await speak('vivian');
    expect(response.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'qwen3-tts',
        voice: 'vivian',
        speed: 1.25,
        voices: [{ id: 'vivian', name: 'Vivian' }],
      }),
      'Hello',
    );
  } finally {
    setDeploymentConfigForTests();
  }
});
