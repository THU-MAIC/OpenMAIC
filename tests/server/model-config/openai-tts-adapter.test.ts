/**
 * `openai-tts` has no built-in models since OpenAI retired its /audio/speech
 * models (#2502). It stays the adapter for OpenAI-compatible endpoints: model
 * authorization still applies to it, and an endpoint whose model the
 * deployment does not name keeps receiving the adapter's fallback model.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { TTS_PROVIDERS } from '@/lib/audio/constants';
import { generateTTS } from '@/lib/audio/tts-providers';
import {
  ModelAuthorizationError,
  selectsUpstreamModel,
} from '@/lib/server/model-config/model-authorization';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';
import { resolveSlot } from '@/lib/server/model-config/resolve-slot';

const mockFetch = vi.hoisted(() => vi.fn() as Mock);
vi.mock('@/lib/server/audio-provider-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/audio-provider-fetch')>()),
  audioProviderFetch: mockFetch,
}));

const gateway = { preset: 'openai-tts', baseUrl: 'https://tts.example/v1', apiKey: 'server-key' };

function resolveTts(deployment: ModelConfigFile, workspace?: ModelConfigFile) {
  return resolveSlot('tts', [
    { source: 'deployment', config: deployment },
    ...(workspace ? [{ source: 'workspace' as const, config: workspace }] : []),
  ]);
}

describe('openai-tts without built-in models', () => {
  it('has no catalogue default but still sends a model', () => {
    expect(TTS_PROVIDERS['openai-tts'].defaultModelId).toBe('');
    expect(selectsUpstreamModel('openai-tts', 'tts')).toBe(true);
  });

  it("keeps a workspace to the deployment's models on the operator's key", () => {
    const deployment = {
      providers: { gw: { ...gateway, models: ['kokoro'] } },
      slots: { tts: 'gw:kokoro' },
    };
    expect(() => resolveTts(deployment, { slots: { tts: 'gw:unlisted' } })).toThrow(
      ModelAuthorizationError,
    );
    expect(resolveTts(deployment, { slots: { tts: 'gw:kokoro' } })).toMatchObject({
      modelId: 'kokoro',
    });
  });

  it('leaves the model to the adapter when the deployment names none', () => {
    const target = resolveTts({ providers: { gw: gateway }, slots: { tts: 'gw' } });
    expect(target.status).toBe('assigned');
    expect(target).not.toHaveProperty('modelId');
  });
});

describe('the openai-tts adapter', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } }),
    );
  });

  const sentModel = () => JSON.parse(String(mockFetch.mock.calls[0][1].body)).model;

  it('sends the same fallback model as before when no model is configured', async () => {
    await generateTTS(
      { providerId: 'openai-tts', apiKey: 'k', baseUrl: gateway.baseUrl, voice: 'alloy' },
      'Hello',
    );
    expect(mockFetch.mock.calls[0][0]).toBe('https://tts.example/v1/audio/speech');
    expect(sentModel()).toBe('gpt-4o-mini-tts');
  });

  it("sends the endpoint's declared model", async () => {
    await generateTTS(
      {
        providerId: 'openai-tts',
        apiKey: 'k',
        baseUrl: gateway.baseUrl,
        modelId: 'kokoro',
        voice: 'alloy',
      },
      'Hello',
    );
    expect(sentModel()).toBe('kokoro');
  });
});
