/**
 * Characterization: the answers the speech operation gives when a
 * resolved connection cannot be used.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { speechCall } from '../../helpers/speech-call';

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
      { voice: 'x' },
      'INVALID_REQUEST',
      'browser-native-tts must be handled client-side',
    ],
    [
      'the automatic voice without context',
      connection('voxcpm-tts'),
      { voice: 'voxcpm:auto' },
      'VOICE_CONTEXT_REQUIRED',
      'VoxCPM Auto Voice requires agent context',
    ],
    [
      'a keyed provider without a key',
      connection('openai-tts', { apiKey: undefined }),
      { voice: 'alloy' },
      'MISSING_API_KEY',
      'No API key configured for TTS provider: openai-tts',
    ],
  ])('speech answers %s with 400', async (_case, slot, extra, code, message) => {
    mocks.resolveMediaSlot.mockResolvedValue(slot);
    const response = await speechCall('synthesizeSpeech', { body: { text: 'Hello', ...extra } });
    expect(await answer(response)).toEqual({
      status: 400,
      body: { error: { code, message } },
    });
    expect(mocks.generateTTS).not.toHaveBeenCalled();
  });
});
