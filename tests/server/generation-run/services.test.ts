/**
 * The production step wiring of a run: which model slot a scene's content
 * resolves through (an unknown type reaches the content step's own refusal),
 * and the media type narration clips are stored with.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveModel: vi.fn(),
  searchWeb: vi.fn(),
  generateAgentProfiles: vi.fn(),
  synthesizeNarration: vi.fn(),
  generateImageStep: vi.fn(),
  generateVideoStep: vi.fn(),
  storeGeneratedAsset: vi.fn(),
}));

vi.mock('@/lib/server/resolve-model', () => ({ resolveModel: mocks.resolveModel }));
vi.mock('@/lib/server/generation/steps/agent-profiles', () => ({
  generateAgentProfiles: mocks.generateAgentProfiles,
}));
vi.mock('@/lib/server/generation/steps/narration', () => ({
  synthesizeNarration: mocks.synthesizeNarration,
}));
vi.mock('@/lib/server/generation/steps/image', async (original) => ({
  ...(await original<typeof import('@/lib/server/generation/steps/image')>()),
  generateImageStep: mocks.generateImageStep,
}));
vi.mock('@/lib/server/generation/steps/video', async (original) => ({
  ...(await original<typeof import('@/lib/server/generation/steps/video')>()),
  generateVideoStep: mocks.generateVideoStep,
}));
vi.mock('@/lib/server/store-generated-asset', () => ({
  storeGeneratedAsset: mocks.storeGeneratedAsset,
}));

vi.mock('@/lib/web-search', async (original) => ({
  ...(await original<typeof import('@/lib/web-search')>()),
  searchWeb: mocks.searchWeb,
}));

import { configureGenerationRunHooks } from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { mediaFailure } from '@/lib/server/generation/run/media';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { StepRefusal } from '@/lib/server/generation/steps/context';
import { defaultRunStepServices } from '@/lib/server/generation/run/services';
import type { MediaConnection } from '@/lib/server/model-config/media';
import type { SceneOutline } from '@/lib/types/generation';

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

describe('run step services', () => {
  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', '');
    mocks.resolveModel.mockReset().mockResolvedValue({
      model: { id: 'test-model' },
      modelInfo: {},
      modelString: 'test:model',
      resolution: {
        registryId: 'openai',
        apiKey: 'sk-primary',
        baseUrl: 'https://models.example.test/v1',
        fallback: { registryId: 'openai', apiKey: 'sk-fallback' },
      },
      serverManaged: true,
    });
  });

  afterEach(() => {
    setDeploymentConfigForTests();
    resetGenerationRunHooksForTests();
    vi.unstubAllEnvs();
  });

  it.each([false, true])('uses only a configured search slot (assigned=%s)', async (assigned) => {
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: { search: { preset: 'tavily', apiKey: 'stored-search-key' } },
          slots: assigned ? { webSearch: 'search' } : {},
        },
      },
      legacy: false,
      notices: [],
    });
    mocks.resolveModel.mockRejectedValue(new Error('No rewrite model'));
    mocks.searchWeb.mockReset().mockResolvedValue({
      answer: 'A result',
      sources: [],
      query: 'Solar system',
    });

    const result = await defaultRunStepServices.research(
      'user:a',
      { query: 'Solar system' },
      { log },
    );
    if (assigned) {
      expect(result).toMatchObject({ answer: 'A result' });
      expect(mocks.searchWeb).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'tavily',
          apiKey: 'stored-search-key',
          query: 'Solar system',
        }),
      );
    } else {
      expect(result).toBeNull();
      expect(mocks.searchWeb).not.toHaveBeenCalled();
    }
  });

  const outline = (type: string): SceneOutline =>
    ({ id: 'o1', type, title: 'Scene', description: '', keyPoints: [], order: 1 }) as never;

  it("resolves a known type's content through its own slot", async () => {
    await expect(
      defaultRunStepServices.sceneContent('user:a', { outline: outline('slide') }, { log }),
    ).rejects.toBeDefined();
    expect(mocks.resolveModel).toHaveBeenCalledWith({
      stage: 'scene-content:slide',
      workspaceId: 'user:a',
    });
  });

  it('leaves the keys and addresses of the model and its fallback out of a failure', async () => {
    mocks.generateAgentProfiles.mockRejectedValue(
      new Error(
        'POST https://models.example.test/v1/chat with sk-primary, then https://api.openai.com/v1 with sk-fallback',
      ),
    );
    await expect(
      defaultRunStepServices.agentProfiles('user:a', {} as never, { log }),
    ).rejects.toThrow('POST [address]/chat with [key], then [address] with [key]');
  });

  it.each(['image', 'video'] as const)(
    'leaves the key and address of the service out of a failed %s a host classifies',
    async (kind) => {
      configureGenerationRunHooks({
        name: 'host',
        classifyFailure: () => ({ errorCode: 'BALANCE_USED_UP', retryable: false }),
      });
      const failure = new Error(
        'POST https://media.example.test/v1/generate with Bearer sk-media: balance used up',
      );
      mocks.generateImageStep.mockRejectedValue(failure);
      mocks.generateVideoStep.mockRejectedValue(failure);
      const input = {
        request: { type: kind, prompt: 'A fox', elementId: 'gen_1' },
        stageId: 'stage-1',
        connection: {
          providerId: kind === 'image' ? 'openai-image' : 'seedance',
          apiKey: 'sk-media',
          baseUrl: 'https://media.example.test/v1',
        } as MediaConnection,
        onProviderTask: async () => undefined,
      };
      const failed =
        kind === 'image'
          ? defaultRunStepServices.generateImage('user:a', input, { log })
          : defaultRunStepServices.generateVideo('user:a', input, { log });
      const error = await failed.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(mediaFailure(error, kind)).toEqual({
        message: 'POST [address]/generate with Bearer [key]: balance used up',
        errorCode: 'BALANCE_USED_UP',
      });
    },
  );

  it('resolves an unknown type through course.content and reaches the content refusal', async () => {
    const result = defaultRunStepServices.sceneContent(
      'user:a',
      { outline: outline('video') },
      { log },
    );
    await expect(result).rejects.toBeInstanceOf(StepRefusal);
    await expect(result).rejects.toMatchObject({ reason: 'generation-failed' });
    expect(mocks.resolveModel).toHaveBeenCalledWith({
      stage: 'scene-content',
      workspaceId: 'user:a',
    });
  });

  it.each([
    ['mp3', 'audio/mpeg'],
    ['wav', 'audio/wav'],
    ['ogg', 'audio/ogg'],
    ['opus', 'audio/ogg'],
    ['aac', 'audio/aac'],
    ['flac', 'audio/flac'],
    ['webm', 'audio/webm'],
  ])('stores a %s clip as %s', async (format, mimeType) => {
    mocks.synthesizeNarration.mockResolvedValue({ audio: new Uint8Array([1]), format });
    mocks.storeGeneratedAsset.mockReset().mockResolvedValue({ status: 'stored', assetId: 'ast_1' });
    const id = await defaultRunStepServices.narrateClip(
      'user:a',
      {
        target: {
          connection: { providerId: 'openai-tts' } as MediaConnection,
          providerId: 'openai-tts',
        },
        stageId: 'stage-1',
        text: 'Hello',
        audioId: 'tts_s1_a',
        voice: 'alloy',
        speed: 1,
        fence: async () => undefined,
      },
      { log },
    );
    expect(id).toBe('ast_1');
    expect(mocks.storeGeneratedAsset).toHaveBeenCalledWith(expect.objectContaining({ mimeType }));
  });

  it('refuses audio in a format it cannot serve', async () => {
    mocks.synthesizeNarration.mockResolvedValue({ audio: new Uint8Array([1]), format: 'pcm' });
    await expect(
      defaultRunStepServices.narrateClip(
        'user:a',
        {
          target: { connection: { providerId: 'x' } as MediaConnection, providerId: 'x' as never },
          stageId: 'stage-1',
          text: 'Hello',
          audioId: 'tts_s1_a',
          voice: 'v',
          speed: 1,
          fence: async () => undefined,
        },
        { log },
      ),
    ).rejects.toThrow(/unknown format: pcm/);
  });
});
