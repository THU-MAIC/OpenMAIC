import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RECORDING, speechCall } from '../helpers/speech-call';

const mocks = vi.hoisted(() => ({
  transcribeAudio: vi.fn(),
}));

vi.mock('@/lib/audio/asr-providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audio/asr-providers')>();
  return {
    ...actual,
    transcribeAudio: mocks.transcribeAudio,
  };
});

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

const transcribe = () => speechCall('transcribe', { body: { ...RECORDING, language: 'en' } });

describe('transcription with a configured service', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    delete process.env.ALLOW_LOCAL_NETWORKS;
    mocks.transcribeAudio.mockReset();
    mocks.transcribeAudio.mockResolvedValue({ text: 'hello' });
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests();
  });

  it('lets a server-managed provider use a private-network backend when ALLOW_LOCAL_NETWORKS=true', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
    const { setDeploymentConfigForTests } = await import('@/lib/server/model-config/runtime');
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            openai: {
              preset: 'openai-whisper',
              apiKey: 'server-key',
              baseUrl: 'http://asr.example.com/v1',
              models: ['whisper-1'],
            },
          },
          slots: { asr: 'openai:whisper-1' },
        },
      },
      legacy: false,
      notices: [],
    });
    const res = await transcribe();

    expect(res.status).toBe(200);
    expect(mocks.transcribeAudio).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'openai-whisper', publicOnly: false, managed: true }),
      expect.any(File),
    );
  });

  it('returns a provider input-limit error to the user as is (413)', async () => {
    const { setDeploymentConfigForTests } = await import('@/lib/server/model-config/runtime');
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: { speech: { preset: 'openai-whisper', apiKey: 'stored-key' } },
          slots: { asr: 'speech:whisper-1' },
        },
      },
      legacy: false,
      notices: [],
    });
    const { ASRInputLimitError } = await import('@/lib/audio/asr-providers');
    mocks.transcribeAudio.mockRejectedValueOnce(
      new ASRInputLimitError(
        'Provider accepts at most 8 MiB of audio per request. Record a shorter clip.',
      ),
    );
    const res = await transcribe();
    const json = await res.json();

    expect(res.status).toBe(413);
    expect(json).toMatchObject({
      error: {
        code: 'ASR_INPUT_TOO_LARGE',
        message: 'Provider accepts at most 8 MiB of audio per request. Record a shorter clip.',
      },
    });
  });
});
