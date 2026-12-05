import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Mock fs — only intercept server-providers.yml so a host-machine YAML config
// can never leak into the route's provider-config (same pattern as
// provider-config.test.ts).
let yamlOverride: string | null = null;

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const isYaml = (p: unknown) => typeof p === 'string' && p.endsWith('server-providers.yml');
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: (p: string) => (isYaml(p) ? yamlOverride !== null : actual.existsSync(p)),
      readFileSync: (p: string, ...args: unknown[]) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        isYaml(p) ? (yamlOverride ?? '') : (actual.readFileSync as any)(p, ...args),
    },
    existsSync: (p: string) => (isYaml(p) ? yamlOverride !== null : actual.existsSync(p)),
    readFileSync: (p: string, ...args: unknown[]) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      isYaml(p) ? (yamlOverride ?? '') : (actual.readFileSync as any)(p, ...args),
  };
});

const mocks = vi.hoisted(() => ({ generateTTS: vi.fn() }));

vi.mock('@/lib/audio/tts-providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audio/tts-providers')>();
  return { ...actual, generateTTS: mocks.generateTTS };
});

const TTS_ENV_PREFIXES = [
  'TTS_OPENAI',
  'TTS_AZURE',
  'TTS_GLM',
  'TTS_QWEN',
  'TTS_VOXCPM',
  'TTS_DOUBAO',
  'TTS_ELEVENLABS',
  'TTS_GOOGLE',
  'TTS_MINIMAX',
  'TTS_LEMONADE',
  'TTS_BROWSER_NATIVE',
];

function clearTtsEnv() {
  for (const prefix of TTS_ENV_PREFIXES) {
    delete process.env[`${prefix}_API_KEY`];
    delete process.env[`${prefix}_BASE_URL`];
    delete process.env[`${prefix}_MODELS`];
    delete process.env[`${prefix}_ENABLED`];
  }
  delete process.env.TTS_QWEN_VOICE_CLONE_MODEL;
}

function ttsRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest('http://localhost/api/generate/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'Hello',
      audioId: 'audio-1',
      ...body,
    }),
  });
}

async function speechSlot(preset: string, config: { apiKey?: string; baseUrl?: string }) {
  const { setDeploymentConfigForTests } = await import('@/lib/server/model-config/runtime');
  setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: { providers: { speech: { preset, ...config } }, slots: { tts: 'speech' } },
    },
    legacy: false,
    notices: [],
  });
}

describe('POST /api/generate/tts missing-key contract (#665)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    clearTtsEnv();
    yamlOverride = null;
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests();
    mocks.generateTTS.mockReset().mockResolvedValue({ audio: new Uint8Array([1]), format: 'wav' });
  });

  afterEach(() => vi.restoreAllMocks());

  it('returns 400 MISSING_API_KEY for a keyed provider with no key (server or client)', async () => {
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(ttsRequest({ ttsProviderId: 'openai-tts', ttsVoice: 'alloy' }));
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json).toMatchObject({
      success: false,
      errorCode: 'MISSING_API_KEY',
    });
    expect(mocks.generateTTS).not.toHaveBeenCalled();
  });

  it('no longer falls through to a 500 GENERATION_FAILED for a missing key', async () => {
    // Regression guard: before the pre-flight guard, the library threw
    // "API key required for TTS provider: ..." which the route's catch mapped
    // to 500 GENERATION_FAILED. The contract is now a client error.
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(ttsRequest({ ttsProviderId: 'qwen-tts', ttsVoice: 'Cherry' }));
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.errorCode).not.toBe('GENERATION_FAILED');
    expect(mocks.generateTTS).not.toHaveBeenCalled();
  });

  it('uses a server-configured key (managed provider) so no client key is needed', async () => {
    await speechSlot('openai-tts', { apiKey: 'sk-server' });
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(ttsRequest({ ttsProviderId: 'openai-tts', ttsVoice: 'alloy' }));

    expect(res.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'openai-tts', apiKey: 'sk-server' }),
      'Hello',
    );
  });

  it("keeps the request's voice on the server's provider when it names no provider", async () => {
    await speechSlot('openai-tts', { apiKey: 'sk-server' });
    const { POST } = await import('@/app/api/generate/tts/route');

    expect((await POST(ttsRequest({ ttsVoice: 'nova' }))).status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: 'openai-tts', voice: 'nova' }),
      'Hello',
    );
  });

  it('accepts a client-supplied key for an unmanaged keyed provider', async () => {
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(
      ttsRequest({
        ttsProviderId: 'openai-tts',
        ttsVoice: 'alloy',
        ttsApiKey: 'client-key',
      }),
    );

    expect(res.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'openai-tts', apiKey: 'client-key' }),
      'Hello',
    );
  });

  it.each([true, false])(
    'opts into reconnecting only for resumable narration (%s)',
    async (resumableNarration) => {
      const { POST } = await import('@/app/api/generate/tts/route');
      const request = ttsRequest({
        ttsProviderId: 'openai-tts',
        ttsVoice: 'alloy',
        ttsApiKey: 'client-key',
        resumableNarration,
      });
      expect((await POST(request)).status).toBe(200);
      const [config] = mocks.generateTTS.mock.lastCall!;
      expect(config.retryConnectTimeout).toBe(resumableNarration ? true : undefined);
      expect(config.signal).toBe(resumableNarration ? request.signal : undefined);
    },
  );

  it('does not pre-empt keyless providers (e.g. voxcpm-tts) with the key guard', async () => {
    // A server-managed keyless provider owns a local base URL; the key guard
    // must not fire, and a server-configured localhost backend is allowed under
    // the operator's ALLOW_LOCAL_NETWORKS opt-in.
    await speechSlot('voxcpm-tts', { baseUrl: 'http://localhost:8000/v1' });
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(ttsRequest({ ttsProviderId: 'voxcpm-tts', ttsVoice: 'auto' }));

    expect(res.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'voxcpm-tts', publicOnly: false }),
      'Hello',
    );
  });

  it('marks a server-configured provider as managed, so its local endpoint needs no opt-in', async () => {
    await speechSlot('voxcpm-tts', { baseUrl: 'http://127.0.0.1:8000/v1' });
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(ttsRequest({ ttsProviderId: 'voxcpm-tts', ttsVoice: 'auto' }));

    expect(res.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'voxcpm-tts',
        baseUrl: 'http://127.0.0.1:8000/v1',
        managed: true,
        publicOnly: false,
      }),
      'Hello',
    );
  });

  it('does not mark an unmanaged provider on its catalog default endpoint as managed', async () => {
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(ttsRequest({ ttsProviderId: 'voxcpm-tts', ttsVoice: 'auto' }));

    expect(res.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'voxcpm-tts', managed: false, publicOnly: false }),
      'Hello',
    );
  });

  it('refuses a client-supplied localhost base URL even with ALLOW_LOCAL_NETWORKS=true', async () => {
    // The local-network opt-in is for the operator's own providers, never for a
    // client-chosen BYOK endpoint. A loopback literal is refused at the URL
    // preflight, and the 403 must not tell the caller to set the flag; the
    // supported alternative is an operator-managed provider.
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(
      ttsRequest({
        ttsProviderId: 'voxcpm-tts',
        ttsVoice: 'auto',
        ttsBaseUrl: 'http://127.0.0.1:8000/v1',
      }),
    );
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json).toMatchObject({
      success: false,
      errorCode: 'INVALID_URL',
      error:
        'Local/private network URLs are not allowed for a client-supplied endpoint. ALLOW_LOCAL_NETWORKS does not apply to this path. The endpoint must be a provider configured by the operator in openmaic.yml.',
    });
    expect(mocks.generateTTS).not.toHaveBeenCalled();
  });

  it('passes a refused voice to the player as a recoverable voice error', async () => {
    const { TTSVoiceUnavailableError } = await import('@/lib/audio/provider-error');
    mocks.generateTTS.mockRejectedValueOnce(new TTSVoiceUnavailableError());
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(
      ttsRequest({ ttsProviderId: 'minimax-tts', ttsVoice: 'old-clone', ttsApiKey: 'client-key' }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ success: false, errorCode: 'TTS_VOICE_UNAVAILABLE' });
  });

  it('keeps the 500 GENERATION_FAILED envelope for a non-key library failure', async () => {
    // Only the missing-key case moved to 400; genuine downstream failures keep
    // the existing server-error contract.
    mocks.generateTTS.mockRejectedValueOnce(new Error('upstream exploded'));
    const { POST } = await import('@/app/api/generate/tts/route');
    const res = await POST(
      ttsRequest({
        ttsProviderId: 'openai-tts',
        ttsVoice: 'alloy',
        ttsApiKey: 'client-key',
      }),
    );
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json).toMatchObject({ success: false, errorCode: 'GENERATION_FAILED' });
  });

  it.each(['UND_ERR_CONNECT_TIMEOUT', 'private-upstream-code'])(
    'only adds recognized transport codes to the server failure log (%s)',
    async (code) => {
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
      const cause = Object.assign(new Error('private-upstream-detail'), { code });
      mocks.generateTTS.mockRejectedValueOnce(new TypeError('fetch failed', { cause }));
      const { POST } = await import('@/app/api/generate/tts/route');
      const response = await POST(
        ttsRequest({ ttsProviderId: 'openai-tts', ttsVoice: 'alloy', ttsApiKey: 'client-key' }),
      );
      const log = logger.mock.calls
        .flat()
        .find((line) => String(line).includes('TTS generation failed'));
      expect(log).toBeDefined();
      expect(String(log).includes('transport=' + code)).toBe(code === 'UND_ERR_CONNECT_TIMEOUT');
      expect(log).not.toContain('private-upstream');
      expect(log).not.toContain('client-key');
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain(code);
    },
  );
});
