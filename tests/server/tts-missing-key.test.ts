import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { speechCall } from '../helpers/speech-call';

// Mock fs — only intercept server-providers.yml so a host-machine YAML config
// can never leak into the provider-config (same pattern as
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

const speak = (body: Record<string, unknown>) =>
  speechCall('synthesizeSpeech', { body: { text: 'Hello', ...body } });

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

describe('speech missing-key contract (#665)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    clearTtsEnv();
    yamlOverride = null;
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests();
    mocks.generateTTS.mockReset().mockResolvedValue({ audio: new Uint8Array([1]), format: 'wav' });
  });

  afterEach(() => vi.restoreAllMocks());

  it('returns 400 MISSING_API_KEY for a keyed provider with no stored key', async () => {
    await speechSlot('openai-tts', {});
    const res = await speak({ voice: 'alloy' });
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json).toMatchObject({ error: { code: 'MISSING_API_KEY' } });
    expect(mocks.generateTTS).not.toHaveBeenCalled();
  });

  it('no longer falls through to a 500 GENERATION_FAILED for a missing key', async () => {
    // Regression guard: before the pre-flight guard, the library threw
    // "API key required for TTS provider: ..." which the catch mapped
    // to 500 GENERATION_FAILED. The contract is now a client error.
    await speechSlot('qwen-tts', {});
    const res = await speak({ voice: 'Cherry' });
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.error.code).not.toBe('GENERATION_FAILED');
    expect(mocks.generateTTS).not.toHaveBeenCalled();
  });

  it('uses a server-configured key (managed provider) so no client key is needed', async () => {
    await speechSlot('openai-tts', { apiKey: 'sk-server' });
    const res = await speak({ voice: 'alloy' });

    expect(res.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'openai-tts', apiKey: 'sk-server' }),
      'Hello',
    );
  });

  it("keeps the request's voice on the server's provider when it names no provider", async () => {
    await speechSlot('openai-tts', { apiKey: 'sk-server' });

    expect((await speak({ voice: 'nova' })).status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: 'openai-tts', voice: 'nova' }),
      'Hello',
    );
  });

  it('does not pre-empt keyless providers (e.g. voxcpm-tts) with the key guard', async () => {
    // A server-managed keyless provider owns a local base URL; the key guard
    // must not fire, and a server-configured localhost backend is allowed under
    // the operator's ALLOW_LOCAL_NETWORKS opt-in.
    await speechSlot('voxcpm-tts', { baseUrl: 'http://localhost:8000/v1' });
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
    const res = await speak({ voice: 'auto' });

    expect(res.status).toBe(200);
    expect(mocks.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'voxcpm-tts', publicOnly: false }),
      'Hello',
    );
  });

  it('marks a server-configured provider as managed, so its local endpoint needs no opt-in', async () => {
    await speechSlot('voxcpm-tts', { baseUrl: 'http://127.0.0.1:8000/v1' });
    const res = await speak({ voice: 'auto' });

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

  it('passes a refused voice to the player as a recoverable voice error', async () => {
    await speechSlot('minimax-tts', { apiKey: 'client-key' });
    const { TTSVoiceUnavailableError } = await import('@/lib/audio/provider-error');
    mocks.generateTTS.mockRejectedValueOnce(new TTSVoiceUnavailableError());
    const res = await speak({ voice: 'old-clone' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: 'TTS_VOICE_UNAVAILABLE' } });
  });

  it('keeps the 500 GENERATION_FAILED envelope for a non-key library failure', async () => {
    // Only the missing-key case moved to 400; genuine downstream failures keep
    // the existing server-error contract.
    await speechSlot('openai-tts', { apiKey: 'client-key' });
    mocks.generateTTS.mockRejectedValueOnce(new Error('upstream exploded'));
    const res = await speak({
      voice: 'alloy',
    });
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json).toMatchObject({ error: { code: 'GENERATION_FAILED' } });
  });

  it.each(['UND_ERR_CONNECT_TIMEOUT', 'private-upstream-code'])(
    'only adds recognized transport codes to the server failure log (%s)',
    async (code) => {
      await speechSlot('openai-tts', { apiKey: 'client-key' });
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
      const cause = Object.assign(new Error('private-upstream-detail'), { code });
      mocks.generateTTS.mockRejectedValueOnce(new TypeError('fetch failed', { cause }));
      const response = await speak({ voice: 'alloy' });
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
