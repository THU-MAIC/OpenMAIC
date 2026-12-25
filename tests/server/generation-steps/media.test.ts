import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StepRefusal } from '@/lib/server/generation/steps/context';
import { generateImageStep } from '@/lib/server/generation/steps/image';
import { generateVideoStep } from '@/lib/server/generation/steps/video';
import type { VideoProviderId } from '@/lib/media/types';
import type { MediaConnection } from '@/lib/server/model-config/media';

import { jsonRequest, testLogger } from './helpers';

const mocks = vi.hoisted(() => ({
  generateImage: vi.fn(),
  generateVideo: vi.fn(),
  resolveMediaSlot: vi.fn(),
  recordGenerationUsage: vi.fn(),
}));

vi.mock('@/lib/server/media/image-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/media/image-registry')>()),
  generateImage: mocks.generateImage,
}));
vi.mock('@/lib/server/media/video-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/media/video-registry')>()),
  generateVideo: mocks.generateVideo,
}));
vi.mock('@/lib/server/model-config/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/model-config/media')>()),
  resolveMediaSlot: mocks.resolveMediaSlot,
}));
vi.mock('@/lib/server/usage-storage', () => ({
  recordGenerationUsage: mocks.recordGenerationUsage,
}));

const imageConnection: MediaConnection = {
  providerId: 'seedream',
  apiKey: 'image-key',
  managed: true,
  userEndpoint: false,
  origin: 'configuration',
};
const videoConnection: MediaConnection = {
  providerId: 'seedance',
  apiKey: 'video-key',
  managed: true,
  userEndpoint: false,
  origin: 'configuration',
};

const imageResult = { url: 'https://cdn.example.com/a.png', width: 1024, height: 576 };
const videoResult = { url: 'https://cdn.example.com/a.mp4', width: 1280, height: 720, duration: 5 };

/**
 * The provider config without its fetch transports: the route runs on a fresh
 * module registry, so its transports are other instances of the same functions.
 */
function providerCall(call: unknown[] | undefined) {
  const [config, ...rest] = call ?? [];
  const {
    fetchImpl: _fetchImpl,
    downloadFetchImpl: _downloadFetchImpl,
    ...plain
  } = config as Record<string, unknown>;
  return [plain, ...rest];
}

describe('image step', () => {
  beforeEach(() => {
    vi.resetModules();
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            seedream: { preset: 'seedream', apiKey: 'image-key' },
            seedance: { preset: 'seedance', apiKey: 'video-key', models: ['model-a'] },
            'openai-tts': { preset: 'openai-tts', apiKey: 'server-key' },
          },
          slots: { image: 'seedream', video: 'seedance', tts: 'openai-tts:gpt-4o-mini-tts' },
        },
      },
      legacy: false,
      notices: [],
    });
    mocks.generateImage.mockReset();
    mocks.generateImage.mockResolvedValue(imageResult);
    mocks.resolveMediaSlot.mockReset();
    mocks.resolveMediaSlot.mockResolvedValue(imageConnection);
    mocks.recordGenerationUsage.mockReset();
  });

  it("generates with the slot's first catalogue model when the slot names none", async () => {
    const result = await generateImageStep(
      { options: { prompt: 'A leaf', aspectRatio: '16:9' }, connection: imageConnection },
      { log: testLogger() },
    );
    expect(result).toEqual(imageResult);
    const [config, options] = providerCall(mocks.generateImage.mock.calls[0]);
    expect(config).toMatchObject({ providerId: 'seedream', apiKey: 'image-key' });
    expect((config as { model?: string }).model).toBeTruthy();
    expect(options).toMatchObject({ prompt: 'A leaf' });
    expect(mocks.recordGenerationUsage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'image', quantity: 1 }),
    );
  });

  it('refuses a keyed provider without a key', async () => {
    const failure = await generateImageStep(
      { options: { prompt: 'A leaf' }, connection: { ...imageConnection, apiKey: undefined } },
      { log: testLogger() },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StepRefusal);
    expect((failure as StepRefusal).reason).toBe('missing-api-key');
  });

  it('answers the route exactly as the step does', async () => {
    const body = { prompt: 'A leaf', aspectRatio: '16:9' as const };
    const { POST } = await import('@/app/api/generate/image/route');
    const response = await POST(jsonRequest('http://localhost/api/generate/image', body));
    const routedCall = providerCall(mocks.generateImage.mock.calls[0]);
    mocks.generateImage.mockClear();
    const stepped = await generateImageStep(
      { options: body, connection: imageConnection },
      { log: testLogger() },
    );
    expect(await response.json()).toEqual({ success: true, result: stepped });
    expect(providerCall(mocks.generateImage.mock.calls[0])).toEqual(routedCall);
  });

  it('answers a refusal with the 401 the route always answered', async () => {
    mocks.resolveMediaSlot.mockResolvedValue({ ...imageConnection, apiKey: undefined });
    const { POST } = await import('@/app/api/generate/image/route');
    const response = await POST(
      jsonRequest('http://localhost/api/generate/image', { prompt: 'A leaf' }),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ errorCode: 'MISSING_API_KEY' });
  });
});

describe('video step', () => {
  beforeEach(() => {
    vi.resetModules();
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            seedream: { preset: 'seedream', apiKey: 'image-key' },
            seedance: { preset: 'seedance', apiKey: 'video-key', models: ['model-a'] },
            'openai-tts': { preset: 'openai-tts', apiKey: 'server-key' },
          },
          slots: { image: 'seedream', video: 'seedance', tts: 'openai-tts:gpt-4o-mini-tts' },
        },
      },
      legacy: false,
      notices: [],
    });
    mocks.generateVideo.mockReset();
    mocks.generateVideo.mockResolvedValue(videoResult);
    mocks.resolveMediaSlot.mockReset();
    mocks.resolveMediaSlot.mockResolvedValue(videoConnection);
    mocks.recordGenerationUsage.mockReset();
  });

  it('calls the provider exactly as before when no task control is asked for', async () => {
    const result = await generateVideoStep(
      { options: { prompt: 'A river' }, connection: videoConnection },
      { log: testLogger() },
    );
    expect(result).toEqual(videoResult);
    expect(mocks.generateVideo.mock.calls[0]).toHaveLength(2);
    expect(mocks.recordGenerationUsage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'video', quantity: 5 }),
    );
  });

  it('reports the submitted task with the endpoint it was submitted on', async () => {
    const onProviderTask = vi.fn();
    mocks.generateVideo.mockImplementation(
      async (
        _config: unknown,
        _options: unknown,
        control: { onSubmitted: (id: string) => void },
      ) => {
        await control.onSubmitted('task-1');
        return videoResult;
      },
    );
    await generateVideoStep(
      {
        options: { prompt: 'A river' },
        connection: { ...videoConnection, modelId: 'model-a', baseUrl: 'https://v.example.com/' },
        onProviderTask,
      },
      { log: testLogger() },
    );
    expect(onProviderTask).toHaveBeenCalledWith({
      taskId: 'task-1',
      providerId: 'seedance',
      model: 'model-a',
      endpoint: 'https://v.example.com/api/v3',
    });
    expect(mocks.generateVideo.mock.calls[0]![2]).toMatchObject({ resumeTaskId: undefined });
  });

  const recorded = {
    taskId: 'task-7',
    providerId: 'seedance',
    model: 'model-a',
    endpoint: 'https://ark.cn-beijing.volces.com/api/v3',
  };

  it.each([
    ['no base URL', undefined],
    ['the default host', 'https://ark.cn-beijing.volces.com'],
    ['the default host with a trailing slash', 'https://ark.cn-beijing.volces.com/'],
    ['the API root itself', 'https://ark.cn-beijing.volces.com/api/v3/'],
  ])('resumes a task on an equivalent endpoint (%s)', async (_case, baseUrl) => {
    await generateVideoStep(
      {
        options: { prompt: 'A river' },
        connection: { ...videoConnection, modelId: 'model-a', ...(baseUrl ? { baseUrl } : {}) },
        resume: recorded,
      },
      { log: testLogger() },
    );
    expect(mocks.generateVideo.mock.calls[0]![2]).toEqual({
      onSubmitted: undefined,
      resumeTaskId: 'task-7',
    });
  });

  it('resumes a task submitted on a token plan path from the same path with a trailing slash', async () => {
    await generateVideoStep(
      {
        options: { prompt: 'A river' },
        connection: {
          ...videoConnection,
          modelId: 'model-a',
          baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3/',
        },
        resume: { ...recorded, endpoint: 'https://ark.cn-beijing.volces.com/api/plan/v3' },
      },
      { log: testLogger() },
    );
    expect(mocks.generateVideo.mock.calls[0]![2]).toEqual({
      onSubmitted: undefined,
      resumeTaskId: 'task-7',
    });
  });

  it.each([
    ['another provider', { providerId: 'kling' }, {}],
    ['another model', { model: 'model-b' }, {}],
    ['another host', {}, { baseUrl: 'https://elsewhere.example.com' }],
    ['another API path', {}, { baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3' }],
  ])('refuses to resume a task submitted on %s', async (_case, task, slot) => {
    const failure = await generateVideoStep(
      {
        options: { prompt: 'A river' },
        connection: { ...videoConnection, modelId: 'model-a', ...slot },
        resume: { ...recorded, ...task },
      },
      { log: testLogger() },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StepRefusal);
    expect((failure as StepRefusal).reason).toBe('task-connection-changed');
    expect(mocks.generateVideo).not.toHaveBeenCalled();
  });

  it.each([
    ['seedance', undefined, 'https://ark.cn-beijing.volces.com/api/v3'],
    [
      'seedance',
      'https://ark.cn-beijing.volces.com/api/plan/v3/',
      'https://ark.cn-beijing.volces.com/api/plan/v3',
    ],
    ['kling', undefined, 'https://api-beijing.klingai.com'],
    ['kling', 'https://api-beijing.klingai.com/', 'https://api-beijing.klingai.com'],
    ['grok-video', undefined, 'https://api.x.ai/v1'],
    ['happyhorse', undefined, 'https://dashscope.aliyuncs.com'],
    ['openrouter-video', undefined, 'https://openrouter.ai/api/v1'],
    ['openrouter-video', 'https://openrouter.ai/api/v1/videos/', 'https://openrouter.ai/api/v1'],
    ['minimax-video', '', 'https://api.minimaxi.com'],
  ] as const)('names the endpoint %s reaches from %o', async (providerId, baseUrl, endpoint) => {
    const { videoTaskEndpoint } = await import('@/lib/server/media/video-registry');
    expect(videoTaskEndpoint(providerId, baseUrl)).toBe(endpoint);
  });

  it.each([
    ['no base URL', undefined, ''],
    ['a custom base URL', 'https://video.example.com/v1//', 'https://video.example.com/v1'],
  ])('names the endpoint of an unknown provider from %s', async (_case, baseUrl, endpoint) => {
    // The id is not in the catalog: the endpoint is the configured URL as given,
    // without trailing slashes, and nothing at all when none is configured.
    const { videoTaskEndpoint } = await import('@/lib/server/media/video-registry');
    expect(videoTaskEndpoint('unknown-video' as VideoProviderId, baseUrl)).toBe(endpoint);
  });

  it('refuses a provider without a key', async () => {
    const failure = await generateVideoStep(
      { options: { prompt: 'A river' }, connection: { ...videoConnection, apiKey: undefined } },
      { log: testLogger() },
    ).catch((error: unknown) => error);
    expect((failure as StepRefusal).reason).toBe('missing-api-key');
  });

  describe('per-model option validation', () => {
    // Unmanaged: the deployment allowlist above names only model-a.
    const unmanaged = { ...videoConnection, managed: false };
    const fast = { ...unmanaged, modelId: 'doubao-seedance-2-0-fast-260128' };

    it('refuses a value the model does not accept, before any provider call', async () => {
      const log = testLogger();
      const failure = await generateVideoStep(
        { options: { prompt: 'A river', resolution: '1080p', duration: 20 }, connection: fast },
        { log },
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(StepRefusal);
      expect((failure as StepRefusal).reason).toBe('invalid-options');
      expect((failure as StepRefusal).message).toBe(
        'Unsupported video options: resolution "1080p" is not supported (supported: 480p, 720p); ' +
          'duration 20 is not supported (supported: 4–15 s in whole seconds, or -1).',
      );
      expect(mocks.generateVideo).not.toHaveBeenCalled();
      // The server log names the model; the refusal does not.
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('doubao-seedance-2-0-fast-260128'),
      );
    });

    it('keeps the course default separate from native Seedance’s adaptive default', async () => {
      mocks.resolveMediaSlot.mockResolvedValue(fast);
      const { POST } = await import('@/app/api/generate/video/route');
      for (const options of [{ fromOutline: true }, {}]) {
        await POST(
          jsonRequest('http://localhost/api/generate/video', { prompt: 'A river', ...options }),
        );
      }
      expect(mocks.generateVideo.mock.calls.map(([, options]) => options.aspectRatio)).toEqual([
        '16:9',
        'adaptive',
      ]);
    });

    it('fills unset fields with the model defaults and logs both', async () => {
      const log = testLogger();
      await generateVideoStep(
        { options: { prompt: 'A river', aspectRatio: '16:9' }, connection: fast },
        { log },
      );
      expect(mocks.generateVideo.mock.calls[0]![1]).toEqual({
        prompt: 'A river',
        aspectRatio: '16:9',
        resolution: '720p',
        duration: 5,
      });
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining(
          'requested={duration=unset, aspect="16:9", resolution=unset}, ' +
            'resolved={duration=5, aspect="16:9", resolution="720p"}',
        ),
      );
    });

    it('sends the model the configured id, an alias included', async () => {
      const onProviderTask = vi.fn();
      mocks.generateVideo.mockImplementation(
        async (
          _config: unknown,
          _options: unknown,
          control: { onSubmitted: (id: string) => void },
        ) => {
          await control.onSubmitted('task-1');
          return videoResult;
        },
      );
      await generateVideoStep(
        {
          options: { prompt: 'A river', resolution: '4k' },
          connection: { ...unmanaged, modelId: 'doubao-seedance-2.0' },
          onProviderTask,
        },
        { log: testLogger() },
      );
      expect(mocks.generateVideo.mock.calls[0]![0]).toMatchObject({ model: 'doubao-seedance-2.0' });
      expect(onProviderTask).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'doubao-seedance-2.0' }),
      );
    });

    it('waits on a resumed task whatever its options', async () => {
      await generateVideoStep(
        {
          options: { prompt: 'A river', resolution: '1080p' },
          connection: fast,
          resume: { ...recorded, model: fast.modelId },
        },
        { log: testLogger() },
      );
      expect(mocks.generateVideo.mock.calls[0]![1]).toEqual({
        prompt: 'A river',
        resolution: '1080p',
      });
      expect(mocks.generateVideo.mock.calls[0]![2]).toMatchObject({ resumeTaskId: 'task-7' });
    });

    it('answers the route with 400 and the supported values', async () => {
      mocks.resolveMediaSlot.mockResolvedValue(fast);
      const { POST } = await import('@/app/api/generate/video/route');
      const response = await POST(
        jsonRequest('http://localhost/api/generate/video', { prompt: 'A river', resolution: '4k' }),
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body).toEqual({
        success: false,
        errorCode: 'INVALID_REQUEST',
        error:
          'Unsupported video options: resolution "4k" is not supported (supported: 480p, 720p).',
      });
      expect(JSON.stringify(body)).not.toContain('seedance');
      expect(mocks.generateVideo).not.toHaveBeenCalled();
    });

    it('answers a refusal of the provider with its code', async () => {
      mocks.resolveMediaSlot.mockResolvedValue(fast);
      mocks.generateVideo.mockRejectedValue(
        Object.assign(new Error('Incorrect API key sk-1'), { statusCode: 401 }),
      );
      const { POST } = await import('@/app/api/generate/video/route');
      const response = await POST(
        jsonRequest('http://localhost/api/generate/video', { prompt: 'A river' }),
      );
      const body = await response.json();
      expect(body).toMatchObject({ errorCode: 'PROVIDER_AUTH_FAILED' });
      expect(JSON.stringify(body)).not.toContain('sk-1');
    });

    it('leaves any other failure on its existing path', async () => {
      mocks.resolveMediaSlot.mockResolvedValue(fast);
      mocks.generateVideo.mockRejectedValue(new Error('upstream exploded'));
      const { POST } = await import('@/app/api/generate/video/route');
      const response = await POST(
        jsonRequest('http://localhost/api/generate/video', { prompt: 'A river' }),
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ errorCode: 'INTERNAL_ERROR' });
    });
  });

  it('answers the route exactly as the step does', async () => {
    const body = { prompt: 'A river', duration: 5 };
    const { POST } = await import('@/app/api/generate/video/route');
    const response = await POST(jsonRequest('http://localhost/api/generate/video', body));
    const routedCall = providerCall(mocks.generateVideo.mock.calls[0]);
    mocks.generateVideo.mockClear();
    const stepped = await generateVideoStep(
      { options: body, connection: videoConnection },
      { log: testLogger() },
    );
    expect(await response.json()).toEqual({ success: true, result: stepped });
    expect(providerCall(mocks.generateVideo.mock.calls[0])).toEqual(routedCall);
  });
});
