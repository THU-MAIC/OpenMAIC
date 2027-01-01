import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceRefusedError, VoiceVerificationRequiredError } from '@/lib/audio/provider-error';
import {
  setDeploymentConfigForTests,
  setWorkspaceLayerLoaderForTests,
} from '@/lib/server/model-config/runtime';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';

import { speechCall } from '../helpers/speech-call';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  delete: vi.fn(),
  register: vi.fn(),
  workspaceId: vi.fn(async () => 'user:one'),
}));

vi.mock('@/lib/server/model-config/runtime', async (original) => ({
  ...(await original<typeof import('@/lib/server/model-config/runtime')>()),
  principalWorkspaceId: mocks.workspaceId,
}));
vi.mock('@/lib/audio/voice-registration', async (original) => {
  const actual = await original<typeof import('@/lib/audio/voice-registration')>();
  return {
    ...actual,
    getVoiceRegistrationAdapter: (id: string) =>
      id === 'minimax-tts' || id === 'elevenlabs-tts'
        ? {
            ...actual.getVoiceRegistrationAdapter(id),
            listVoices: mocks.list,
            deleteVoice: mocks.delete,
            registerVoice: mocks.register,
          }
        : actual.getVoiceRegistrationAdapter(id),
  };
});

const cloud = { id: 'my-narrator', name: 'My narrator', kind: 'designed' };
const model = 'speech-2.8-hd';

function config(apiKey: string, voices?: { id: string; name: string }[]): ModelConfigFile {
  return {
    providers: { speech: { preset: 'minimax-tts', apiKey, models: [model], voices } },
    slots: { tts: `speech:${model}` },
  };
}

interface Service {
  provider?: string;
  service?: string;
  expectedSeq?: number;
}
const MINIMAX: Service = { provider: 'minimax-tts' };
const RECORDED = Buffer.from('a recording').toString('base64');

const list = (query = MINIMAX) => speechCall('listVoices', { query: { ...query } });
const remove = (kind: string, service = MINIMAX) =>
  speechCall('deleteVoice', { id: cloud.id, body: { ...service, kind } });
const register = (service: Service) =>
  speechCall('registerVoice', {
    body: { ...service, voiceId: 'Narrator', referenceAudio: RECORDED },
  });

describe('account voice management on the active workspace speech service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.workspaceId.mockResolvedValue('user:one');
    mocks.list.mockResolvedValue([cloud]);
    setDeploymentConfigForTests({ layer: null, legacy: false, notices: [] });
    setWorkspaceLayerLoaderForTests(async (ownerId) => ({
      source: 'workspace',
      config: config(`key-for-${ownerId}`),
    }));
  });
  afterEach(() => {
    setDeploymentConfigForTests();
    setWorkspaceLayerLoaderForTests();
  });

  it('reads only the requesting workspace’s own account', async () => {
    const response = await list();
    expect(await response.json()).toEqual({ voices: [cloud], canDelete: true });
    expect(mocks.list).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'key-for-user:one' }),
      expect.any(AbortSignal),
    );
    mocks.workspaceId.mockResolvedValue('user:two');
    await list();
    expect(mocks.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ apiKey: 'key-for-user:two' }),
      expect.any(AbortSignal),
    );
  });

  it.each([undefined, [{ id: 'published', name: 'Classroom voice' }]])(
    'keeps the upstream catalogue and remote delete private for deployment keys (%j)',
    async (voices) => {
      setDeploymentConfigForTests({
        layer: { source: 'deployment', config: config('shared', voices) },
        legacy: false,
        notices: [],
      });
      // A workspace choosing an operator provider does not own the provider's key.
      setWorkspaceLayerLoaderForTests(async () => ({
        source: 'workspace',
        config: { slots: { tts: `speech:${model}` } },
      }));
      expect(await (await list()).json()).toEqual({ voices: [], canDelete: false });
      expect((await remove('clone')).status).toBe(403);
      expect(mocks.list).not.toHaveBeenCalled();
      expect(mocks.delete).not.toHaveBeenCalled();
    },
  );

  it('answers a refusal of the service with its code, and any other failure without one', async () => {
    mocks.register.mockRejectedValueOnce(new VoiceRefusedError('VOICE_ACCOUNT_FULL', 'No slots'));
    const refused = await register({});
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({
      error: { code: 'VOICE_ACCOUNT_FULL', message: 'No slots' },
    });
    mocks.register.mockRejectedValueOnce(new Error('Something else'));
    expect(await (await register({})).json()).toMatchObject({
      error: { code: 'GENERATION_FAILED' },
    });
  });

  it('returns the created ElevenLabs ID without marking a voice awaiting verification as registered', async () => {
    setWorkspaceLayerLoaderForTests(async () => ({
      source: 'workspace',
      config: {
        providers: {
          speech: {
            preset: 'elevenlabs-tts',
            apiKey: 'personal',
            models: ['eleven_multilingual_v2'],
          },
        },
        slots: { tts: 'speech:eleven_multilingual_v2' },
      },
    }));
    mocks.register.mockRejectedValueOnce(new VoiceVerificationRequiredError('created-id'));
    const response = await register({ provider: 'elevenlabs-tts' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      registered: false,
      requiresVerification: true,
      voiceId: 'created-id',
    });
  });

  it('keeps an ElevenLabs deployment account private even when a workspace selects it', async () => {
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            speech: {
              preset: 'elevenlabs-tts',
              apiKey: 'shared',
              models: ['eleven_multilingual_v2'],
            },
          },
        },
      },
      legacy: false,
      notices: [],
    });
    setWorkspaceLayerLoaderForTests(async () => ({
      source: 'workspace',
      config: { slots: { tts: 'speech:eleven_multilingual_v2' } },
    }));
    expect(await (await list({ provider: 'elevenlabs-tts' })).json()).toMatchObject({
      voices: [],
      canDelete: false,
    });
    expect((await remove('clone', { provider: 'elevenlabs-tts' })).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it('never fetches an account list when there is an explicit catalogue', async () => {
    setWorkspaceLayerLoaderForTests(async () => ({
      source: 'workspace',
      config: config('key', [{ id: 'published', name: 'Classroom voice' }]),
    }));
    expect((await (await list()).json()).voices).toEqual([]);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('deletes a designed voice only in the caller’s account', async () => {
    expect(await (await remove('designed')).json()).toEqual({ voiceId: cloud.id });
    expect(mocks.delete).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'key-for-user:one' }),
      cloud.id,
      expect.any(AbortSignal),
      'designed',
    );
  });

  it('refuses a stale picker when its provider no longer matches the TTS slot', async () => {
    expect((await list({ provider: 'qwen-tts' })).status).toBe(409);
    expect((await register({ provider: 'qwen-tts' })).status).toBe(409);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('keeps an old tab from uploading, listing or deleting after its service key is replaced', async () => {
    setWorkspaceLayerLoaderForTests(async () => ({
      source: 'workspace',
      config: config('replacement-account-key'),
      revision: 8,
    }));
    const stale = { ...MINIMAX, service: 'speech', expectedSeq: 7 };
    for (const answer of [
      await list(stale),
      await register(stale),
      await remove('designed', stale),
    ]) {
      expect(answer.status).toBe(409);
      expect(await answer.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    }
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.register).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
    expect((await list({ ...stale, expectedSeq: 8 })).status).toBe(200);
  });

  it('refuses account operations from another saved service using the same MiniMax preset', async () => {
    const other = { ...MINIMAX, service: 'other-speech' };
    expect((await list(other)).status).toBe(409);
    expect((await remove('clone', other)).status).toBe(409);
    expect((await register(other)).status).toBe(409);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.register).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it('says of a failing account no more than that, and of one that is slow too', async () => {
    mocks.list.mockRejectedValue(new Error('upstream said: key-for-user:one'));
    mocks.delete.mockRejectedValue(new Error('upstream said: key-for-user:one'));
    for (const answer of [await list(), await remove('clone')]) {
      expect(answer.status).toBe(502);
      expect(await answer.json()).toEqual({
        error: {
          code: 'UPSTREAM_ERROR',
          message: 'The speech provider could not complete the voice request.',
        },
      });
    }

    const slow = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(slow.signal);
    mocks.list.mockImplementation(
      (_config, signal: AbortSignal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );
    const waiting = list();
    await vi.waitFor(() => expect(timeout).toHaveBeenCalledWith(29_000));
    slow.abort(new DOMException('', 'TimeoutError'));
    expect((await waiting).status).toBe(502);
    timeout.mockRestore();
  });

  it('never deletes a voice on the key of the deployment', async () => {
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: { qwen: { preset: 'qwen-tts', apiKey: 'server-managed-key' } },
          slots: { tts: 'qwen:qwen3-tts-flash' },
        },
      },
      legacy: false,
      notices: [],
    });
    setWorkspaceLayerLoaderForTests(async () => null);
    const answer = await speechCall('deleteVoice', {
      id: 'exported-vendor-id',
      body: { provider: 'qwen-tts', kind: 'clone' },
    });
    expect(answer.status).toBe(403);
  });
});
