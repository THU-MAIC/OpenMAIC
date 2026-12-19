/**
 * `openai-tts` offers no models since OpenAI retired its /audio/speech models
 * (#2502). It stays the adapter for OpenAI-compatible endpoints, and a
 * reference to the provider alone still means the model the adapter sends
 * without one: slot resolution, model authorization and the request body agree
 * on it. These cases run the real settings change, slot resolution, the TTS
 * route and the adapter; only the outbound transport is a stub.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';

const captures = vi.hoisted(() => ({ models: [] as (string | undefined)[] }));

vi.mock('@/lib/server/audio-provider-fetch', async (original) => ({
  ...(await original<typeof import('@/lib/server/audio-provider-fetch')>()),
  audioProviderFetch: async (_url: unknown, init: RequestInit) => {
    captures.models.push(JSON.parse(String(init.body)).model);
    return new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/mpeg' } });
  },
}));
vi.mock('@/lib/server/usage-storage', () => ({ recordGenerationUsage: async () => {} }));
vi.mock('@/lib/server/identity/resolve', async (original) => ({
  ...(await original<typeof import('@/lib/server/identity/resolve')>()),
  resolveRequestOwner: async () => ({
    ok: true,
    principal: { ownerId: 'owner', assurance: 'verified' },
  }),
}));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: {} }),
}));
vi.mock('@/lib/persistence/owner-merges', () => ({
  isOwnerRetired: async () => false,
  canonicalizeStoredOwner: async (ownerId: string) => ownerId,
}));

const runtime = await import('@/lib/server/model-config/runtime');
const { applyModelSettingsChange } = await import('@/lib/server/model-config/settings');
const { POST } = await import('@/app/api/generate/tts/route');
const { TTS_PROVIDERS } = await import('@/lib/audio/constants');

const gateway = { preset: 'openai-tts', baseUrl: 'https://tts.example/v1', apiKey: 'server-key' };
const FALLBACK = 'gpt-4o-mini-tts';

function deploy(config: ModelConfigFile) {
  runtime.setDeploymentConfigForTests({
    layer: { source: 'deployment', config },
    legacy: false,
    notices: [],
  });
}

/** The workspace's own config, as its saved settings layer. */
function workspace(config: ModelConfigFile) {
  runtime.setWorkspaceLayerLoaderForTests(async () => ({ source: 'workspace', config }));
  return config;
}

/** Saving the workspace's slots as they are: the refusal code, or 'ok'. */
async function save(current: ModelConfigFile): Promise<string> {
  return applyModelSettingsChange(current, { kind: 'slots', set: { ...current.slots } })
    .then(() => 'ok')
    .catch((error: { code?: string; message: string }) => error.code ?? error.message);
}

async function narrate(extra: Record<string, unknown> = {}) {
  const response = await POST(
    new NextRequest('http://localhost/api/generate/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audioId: 'a', text: 'Hello', ttsVoice: 'alloy', ...extra }),
    }),
  );
  return { status: response.status, wire: captures.models };
}

beforeEach(() => {
  captures.models = [];
  vi.stubEnv('DATABASE_URL', 'postgres://mock.invalid/db');
});
afterEach(() => {
  vi.unstubAllEnvs();
  runtime.setDeploymentConfigForTests();
  runtime.setWorkspaceLayerLoaderForTests();
});

describe('the openai-tts catalogue', () => {
  it('offers no models, no default and none of the retired voices', () => {
    const openai = TTS_PROVIDERS['openai-tts'];
    expect(openai.models).toEqual([]);
    expect(openai.defaultModelId).toBe('');
    const voices = openai.voices.map((voice) => voice.id);
    expect(voices).not.toContain('marin');
    expect(voices).not.toContain('cedar');
    expect(voices).toHaveLength(11);
  });
});

describe('a deployment that authorizes only kokoro on its gateway', () => {
  beforeEach(() => {
    deploy({
      providers: { speech: { ...gateway, models: ['kokoro'] } },
      slots: { tts: 'speech:kokoro' },
    });
  });

  it('refuses a workspace that picks the provider alone, before any request', async () => {
    const current = workspace({ slots: { tts: 'speech' } });
    expect(await save(current)).toBe('PROVIDER_DISABLED');
    expect(await narrate()).toEqual({ status: 403, wire: [] });
  });

  it('refuses a settings preview of the provider alone', async () => {
    workspace({});
    expect(await narrate({ previewProvider: 'speech' })).toEqual({ status: 403, wire: [] });
  });

  it('sends kokoro for the deployment default and for an explicit pick', async () => {
    workspace({});
    expect(await narrate()).toEqual({ status: 200, wire: ['kokoro'] });
    captures.models = [];
    const current = workspace({ slots: { tts: 'speech:kokoro' } });
    expect(await save(current)).toBe('ok');
    expect(await narrate()).toEqual({ status: 200, wire: ['kokoro'] });
  });

  it('refuses an explicit pick the deployment did not authorize', async () => {
    const current = workspace({ slots: { tts: 'speech:unlisted' } });
    expect(await save(current)).toBe('PROVIDER_DISABLED');
    expect(await narrate()).toEqual({ status: 403, wire: [] });
  });
});

describe('a deployment that references its gateway without a model', () => {
  beforeEach(() => {
    deploy({ providers: { speech: gateway }, slots: { tts: 'speech' } });
  });

  it('sends the same model as before when nobody names one', async () => {
    workspace({});
    expect(await narrate()).toEqual({ status: 200, wire: [FALLBACK] });
  });

  it('keeps a workspace that saved that model explicitly working', async () => {
    const current = workspace({ slots: { tts: `speech:${FALLBACK}` } });
    expect(await save(current)).toBe('ok');
    expect(await narrate()).toEqual({ status: 200, wire: [FALLBACK] });
  });

  it('still refuses any other model on the operator key', async () => {
    const current = workspace({ slots: { tts: 'speech:unlisted' } });
    expect(await save(current)).toBe('PROVIDER_DISABLED');
    expect(await narrate()).toEqual({ status: 403, wire: [] });
  });
});
