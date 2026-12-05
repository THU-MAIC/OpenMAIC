import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PolledTaskControl } from '@/lib/media/polled-task';
import type {
  MediaProviderFetch,
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
  VideoProviderId,
} from '@/lib/media/types';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import {
  generateVideo,
  getVideoProvider,
  testVideoConnectivity,
} from '@/lib/server/media/video-registry';

const adapterMocks = vi.hoisted(() => {
  const connectivity = () => ({ success: true, message: 'ok' });
  return {
    seedance: { generate: vi.fn(), test: vi.fn(connectivity) },
    kling: { generate: vi.fn(), test: vi.fn(connectivity) },
    'minimax-video': { generate: vi.fn(), test: vi.fn(connectivity) },
    'grok-video': { generate: vi.fn(), test: vi.fn(connectivity) },
    happyhorse: { generate: vi.fn(), test: vi.fn(connectivity) },
    'openrouter-video': { generate: vi.fn(), test: vi.fn(connectivity) },
    'atlascloud-video': { generate: vi.fn(), test: vi.fn(connectivity) },
  };
});

vi.mock('@/lib/media/adapters/seedance-adapter', () => ({
  generateWithSeedance: adapterMocks.seedance.generate,
  testSeedanceConnectivity: adapterMocks.seedance.test,
}));
vi.mock('@/lib/media/adapters/kling-adapter', () => ({
  generateWithKling: adapterMocks.kling.generate,
  testKlingConnectivity: adapterMocks.kling.test,
}));
vi.mock('@/lib/media/adapters/minimax-video-adapter', () => ({
  generateWithMiniMaxVideo: adapterMocks['minimax-video'].generate,
  testMiniMaxVideoConnectivity: adapterMocks['minimax-video'].test,
}));
vi.mock('@/lib/media/adapters/grok-video-adapter', () => ({
  generateWithGrokVideo: adapterMocks['grok-video'].generate,
  testGrokVideoConnectivity: adapterMocks['grok-video'].test,
}));
vi.mock('@/lib/media/adapters/happyhorse-adapter', () => ({
  generateWithHappyHorse: adapterMocks.happyhorse.generate,
  testHappyHorseConnectivity: adapterMocks.happyhorse.test,
}));
vi.mock('@/lib/media/adapters/openrouter-video-adapter', () => ({
  generateWithOpenRouterVideo: adapterMocks['openrouter-video'].generate,
  testOpenRouterVideoConnectivity: adapterMocks['openrouter-video'].test,
}));
vi.mock('@/lib/media/adapters/atlascloud-video-adapter', () => ({
  generateWithAtlasCloudVideo: adapterMocks['atlascloud-video'].generate,
  testAtlasCloudVideoConnectivity: adapterMocks['atlascloud-video'].test,
}));

/** Every catalog id must dispatch to its own adapter for both operations. */
const CATALOG_IDS = Object.keys(VIDEO_PROVIDERS) as VideoProviderId[];

describe('video provider catalog', () => {
  it.each([
    ['seedance', 'doubao-seedance-1-0-pro-250528'],
    ['seedance', 'doubao-seedance-1-0-pro-fast-251015'],
    ['seedance', 'doubao-seedance-1-0-lite-t2v-250428'],
    ['openrouter-video', 'kwaivgi/kling-v3.0-pro'],
  ] as const)('does not list the retired %s model %s', (providerId, modelId) => {
    // Ark shut the Seedance 1.0 models down; OpenRouter no longer has an
    // endpoint serving Kling v3.0 Pro. A model that cannot generate is not
    // offered.
    expect(VIDEO_PROVIDERS[providerId].models.map((model) => model.id)).not.toContain(modelId);
  });

  it('does not list a selectable provider that has no adapter (sora)', () => {
    // `sora` used to be selectable in the catalog with no connectivity or
    // generation case, so choosing it failed only at execution time. A catalog
    // entry that cannot execute is worse than an absent one.
    expect(CATALOG_IDS).not.toContain('sora');
  });

  it('does not list the retired Veo provider', () => {
    // Google shut down every Veo model the provider listed on 2026-10-22
    // (#1940): with nothing left to select, the entry is removed rather than
    // kept as a provider that cannot generate.
    expect(CATALOG_IDS).not.toContain('veo');
  });

  it.each(CATALOG_IDS)(
    'dispatches %s to its adapter in connectivity and generation',
    async (id) => {
      const mocks = adapterMocks[id];

      await testVideoConnectivity({ providerId: id, apiKey: 'test-key' });
      expect(mocks.test).toHaveBeenCalledTimes(1);

      await generateVideo({ providerId: id, apiKey: 'test-key' }, { prompt: 'a test video' });
      expect(mocks.generate).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the registry in sync with the catalog', async () => {
    for (const id of CATALOG_IDS) {
      const result = await testVideoConnectivity({ providerId: id, apiKey: 'test-key' });
      // An id without a registry entry (a catalog entry without an adapter) answers
      // "Unsupported video provider"; a catalog entry must never reach it.
      expect(result.message).not.toMatch(/^Unsupported video provider:/);
    }
  });
});

function allAdapterCalls(): number {
  return Object.values(adapterMocks).reduce(
    (total, mocks) => total + mocks.generate.mock.calls.length + mocks.test.mock.calls.length,
    0,
  );
}

/** A config carrying both transports, as the video step builds it. */
function configFor(providerId: VideoProviderId): VideoGenerationConfig {
  const fetchImpl: MediaProviderFetch = vi.fn();
  const downloadFetchImpl: MediaProviderFetch = vi.fn();
  return { providerId, apiKey: 'test-key', model: 'test-model', fetchImpl, downloadFetchImpl };
}

describe('video provider dispatch contract', () => {
  beforeEach(() => {
    for (const mocks of Object.values(adapterMocks)) {
      mocks.generate.mockReset();
      mocks.test.mockReset();
    }
  });

  it('has an adapter for every catalog id', () => {
    expect([...CATALOG_IDS].sort()).toEqual(Object.keys(adapterMocks).sort());
  });

  it.each(CATALOG_IDS)('registers %s with its own catalog entry', (id) => {
    expect(getVideoProvider(id)?.catalog).toBe(VIDEO_PROVIDERS[id]);
  });

  it.each(CATALOG_IDS)(
    'hands %s generation its own adapter, with the same config, options and task control',
    async (id) => {
      const config = configFor(id);
      const options: VideoGenerationOptions = {
        prompt: 'a test video',
        signal: new AbortController().signal,
      };
      const control: PolledTaskControl = { onSubmitted: vi.fn(), resumeTaskId: 'task-1' };
      const result: VideoGenerationResult = {
        url: `https://cdn.example/${id}.mp4`,
        width: 8,
        height: 8,
        duration: 5,
      };
      adapterMocks[id].generate.mockResolvedValue(result);

      await expect(generateVideo(config, options, control)).resolves.toBe(result);

      expect(adapterMocks[id].generate).toHaveBeenCalledTimes(1);
      const [receivedConfig, receivedOptions, receivedControl] =
        adapterMocks[id].generate.mock.calls[0]!;
      expect(receivedConfig).toBe(config);
      expect(receivedConfig.fetchImpl).toBe(config.fetchImpl);
      expect(receivedConfig.downloadFetchImpl).toBe(config.downloadFetchImpl);
      expect(receivedConfig.downloadFetchImpl).not.toBe(config.fetchImpl);
      expect(receivedOptions).toBe(options);
      expect(receivedOptions.signal).toBe(options.signal);
      expect(receivedControl).toBe(control);
      expect(receivedControl.onSubmitted).toBe(control.onSubmitted);
      expect(receivedControl.resumeTaskId).toBe('task-1');
      expect(allAdapterCalls()).toBe(1);
    },
  );

  it.each(CATALOG_IDS)('passes a %s generation failure through unchanged', async (id) => {
    const failure = new Error(`${id} task failed`);
    adapterMocks[id].generate.mockRejectedValue(failure);

    await expect(generateVideo(configFor(id), { prompt: 'a test video' })).rejects.toBe(failure);
  });

  it.each(CATALOG_IDS)(
    'hands %s connectivity its own adapter and returns its answer unchanged',
    async (id) => {
      const config = configFor(id);
      const success = { success: true, message: `${id} reachable` };
      adapterMocks[id].test.mockResolvedValueOnce(success);

      await expect(testVideoConnectivity(config)).resolves.toBe(success);
      expect(adapterMocks[id].test).toHaveBeenCalledTimes(1);
      // The shared mock is typed without parameters; the adapter receives the config.
      const [probed] = adapterMocks[id].test.mock.calls[0] as unknown as [VideoGenerationConfig];
      expect(probed).toBe(config);
      expect(probed.fetchImpl).toBe(config.fetchImpl);

      const refusal = { success: false, message: `${id}: HTTP 401 invalid key` };
      adapterMocks[id].test.mockResolvedValueOnce(refusal);
      await expect(testVideoConnectivity(config)).resolves.toBe(refusal);
      expect(allAdapterCalls()).toBe(2);
    },
  );

  it.each([
    ['an id outside the catalog', 'unknown-video'],
    ['an Object.prototype key', 'toString'],
    ['the prototype accessor', '__proto__'],
    ['a boxed catalog id', new String('seedance')],
  ])('refuses %s without reaching any adapter', async (_case, providerId) => {
    const config = { providerId, apiKey: 'test-key' } as unknown as VideoGenerationConfig;
    const message = `Unsupported video provider: ${String(providerId)}`;

    await expect(testVideoConnectivity(config)).resolves.toEqual({ success: false, message });
    await expect(generateVideo(config, { prompt: 'a test video' })).rejects.toThrow(
      new Error(message),
    );
    expect(allAdapterCalls()).toBe(0);
  });
});
