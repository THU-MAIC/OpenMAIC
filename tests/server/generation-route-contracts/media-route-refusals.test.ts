/**
 * Characterization: the answers the narration route gives when a
 * resolved connection cannot be used. They import nothing but the route, so
 * they run unchanged against the route before and after the step
 * moved into lib/server/generation.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  resolveMediaSlot: vi.fn(),
  generateTTS: vi.fn(),
}));

vi.mock('@/lib/server/model-config/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/model-config/media')>()),
  resolveMediaSlot: mocks.resolveMediaSlot,
}));
vi.mock('@/lib/audio/tts-providers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audio/tts-providers')>()),
  generateTTS: mocks.generateTTS,
}));
vi.mock('@/lib/server/usage-storage', () => ({ recordGenerationUsage: vi.fn() }));

function post(path: string, body: unknown): NextRequest {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function connection(providerId: string, extra: Record<string, unknown> = {}) {
  return {
    providerId,
    apiKey: 'key',
    managed: true,
    userEndpoint: false,
    origin: 'configuration',
    ...extra,
  };
}

async function answer(response: Response) {
  return { status: response.status, body: await response.json() };
}

describe('narration route refusals', () => {
  beforeEach(() => {
    vi.resetModules();
    for (const mock of Object.values(mocks)) mock.mockReset();
  });

  it.each([
    [
      'no voice for a provider without a default',
      connection('unlisted-tts'),
      {},
      'MISSING_REQUIRED_FIELD',
      'Missing required field: ttsVoice',
    ],
    [
      'a browser-side provider',
      connection('browser-native-tts'),
      { ttsVoice: 'x' },
      'INVALID_REQUEST',
      'browser-native-tts must be handled client-side',
    ],
    [
      'the automatic voice without context',
      connection('voxcpm-tts'),
      { ttsVoice: 'voxcpm:auto' },
      'VOXCPM_AUTO_VOICE_REQUIRES_CONTEXT',
      'VoxCPM Auto Voice requires agent context',
    ],
    [
      'a keyed provider without a key',
      connection('openai-tts', { apiKey: undefined }),
      { ttsVoice: 'alloy' },
      'MISSING_API_KEY',
      'No API key configured for TTS provider: openai-tts',
    ],
  ])('POST /api/generate/tts answers %s with 400', async (_case, slot, extra, errorCode, error) => {
    mocks.resolveMediaSlot.mockResolvedValue(slot);
    const { POST } = await import('@/app/api/generate/tts/route');
    const response = await POST(
      post('/api/generate/tts', { text: 'Hello', audioId: 'a1', ...extra }),
    );
    expect(await answer(response)).toEqual({
      status: 400,
      body: { success: false, errorCode, error },
    });
    expect(mocks.generateTTS).not.toHaveBeenCalled();
  });
});
