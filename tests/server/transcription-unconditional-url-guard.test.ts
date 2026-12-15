import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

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

async function postTranscription(baseUrl: string) {
  const { POST } = await import('@/app/api/transcription/route');
  const formData = new FormData();
  formData.append('audio', new File([new Uint8Array([1, 2, 3])], 'clip.mp3'), 'clip.mp3');
  formData.append('language', 'en');
  if (baseUrl) formData.append('baseUrl', baseUrl);
  const req = new NextRequest('http://localhost/api/transcription', {
    method: 'POST',
    body: formData,
  });
  return POST(req);
}

describe('transcription connection fields and configured slots', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    delete process.env.ALLOW_LOCAL_NETWORKS;
    mocks.transcribeAudio.mockReset();
    mocks.transcribeAudio.mockResolvedValue({ text: 'hello' });
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests();
  });

  it('rejects a private-network base URL when NODE_ENV is not production', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const res = await postTranscription('http://192.168.1.10/v1/');
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });

  it('still lets a server-managed provider use a private-network backend when ALLOW_LOCAL_NETWORKS=true', async () => {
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
    const res = await postTranscription('');

    expect(res.status).toBe(200);
    expect(mocks.transcribeAudio).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'openai-whisper', publicOnly: false, managed: true }),
      expect.any(File),
    );
  });

  it('refuses a client-supplied private-network base URL even when ALLOW_LOCAL_NETWORKS=true', async () => {
    // The operator's local-network opt-in governs server-owned backends only.
    // A client BYOK URL stays on the strict public policy, so enabling local
    // networks for self-hosted providers can never be turned into a
    // client-driven request to loopback/RFC1918/metadata.
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
    const res = await postTranscription('http://192.168.1.10/v1/');
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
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
    const res = await postTranscription('');
    const json = await res.json();

    expect(res.status).toBe(413);
    expect(json).toMatchObject({
      success: false,
      errorCode: 'ASR_INPUT_TOO_LARGE',
      error: 'Provider accepts at most 8 MiB of audio per request. Record a shorter clip.',
    });
  });
});
