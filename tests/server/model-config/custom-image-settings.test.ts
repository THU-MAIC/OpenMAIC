import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  validatePublicUrlForSSRF: vi.fn(async (_url: string): Promise<string | null> => null),
}));

vi.mock('@/lib/server/ssrf-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/ssrf-guard')>();
  return {
    ...actual,
    validatePublicUrlForSSRF: (url: string) => mocks.validatePublicUrlForSSRF(url),
  };
});

import { OPENAI_COMPATIBLE_IMAGE_PRESET_ID } from '@/lib/config/provider-presets';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import {
  applyModelSettingsChange,
  ModelSettingsError,
  modelSettingsView,
} from '@/lib/server/model-config/settings';

beforeEach(() => {
  mocks.validatePublicUrlForSSRF.mockReset();
  mocks.validatePublicUrlForSSRF.mockResolvedValue(null);
  setDeploymentConfigForTests({ layer: null, legacy: false, notices: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
  setDeploymentConfigForTests();
});

describe('custom OpenAI-compatible image providers in model-config settings', () => {
  it('exposes the openai-compatible-image preset with customEndpoint when allowUserKeys is enabled', () => {
    const view = modelSettingsView(null);
    const preset = view.presets.find((entry) => entry.id === OPENAI_COMPATIBLE_IMAGE_PRESET_ID);
    expect(preset).toMatchObject({
      id: OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
      kind: 'single',
      requiresBaseUrl: true,
      customEndpoint: true,
      capabilities: { image: { models: [], registryId: 'openai-image' } },
    });
  });

  it('hides the preset and rejects writes when allowUserKeys is false', async () => {
    setDeploymentConfigForTests({
      layer: { source: 'deployment', config: { allowUserKeys: false } },
      legacy: false,
      notices: [],
    });

    const view = modelSettingsView(null);
    expect(view.presets).toEqual([]);

    await expect(
      applyModelSettingsChange(null, {
        kind: 'provider',
        id: 'my-flux',
        preset: OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
        baseUrl: 'https://images.example.com/v1',
        models: ['flux-schnell'],
      }),
    ).rejects.toMatchObject({ code: 'PROVIDERS_NOT_ALLOWED' });
  });

  it('supports adding multiple custom image providers, write-only keys, pinned models, and slot assignment', async () => {
    let config = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'flux-a',
      preset: OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
      baseUrl: 'https://flux-a.example.com/v1',
      models: ['flux-schnell', 'flux-dev'],
      apiKey: 'sk-secret-key-1234',
    });

    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'flux-b',
      preset: OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
      baseUrl: 'https://flux-b.example.com/v1',
      models: ['sdxl-turbo'],
    });

    config = await applyModelSettingsChange(config, {
      kind: 'slots',
      set: { image: 'flux-a:flux-schnell' },
    });

    const view = modelSettingsView({ config, revision: 1, unreadableSecrets: [] });
    const providerA = view.providers.find((entry) => entry.id === 'flux-a');
    expect(providerA).toMatchObject({
      id: 'flux-a',
      preset: OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
      source: 'workspace',
      baseUrl: 'https://flux-a.example.com/v1',
      models: ['flux-schnell', 'flux-dev'],
      key: { set: true, mask: '…1234' },
    });
    expect(JSON.stringify(view)).not.toContain('sk-secret-key-1234');
    expect(providerA?.capabilities.image?.models.map((m) => m.id)).toEqual([
      'flux-schnell',
      'flux-dev',
    ]);

    const imageSlot = view.slots.find((slot) => slot.slot === 'image');
    expect(imageSlot?.effective).toMatchObject({
      status: 'assigned',
      providerId: 'flux-a',
      modelId: 'flux-schnell',
      registryId: 'openai-image',
    });

    // Removing the optional API key keeps the image slot assignment intact.
    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'flux-a',
      preset: OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
      apiKey: '',
    });
    expect(config.slots?.image).toBe('flux-a:flux-schnell');
  });

  it('rejects local/private endpoints for workspace custom image providers even when ALLOW_LOCAL_NETWORKS=true', async () => {
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');

    await expect(
      applyModelSettingsChange(null, {
        kind: 'provider',
        id: 'local-sd',
        preset: OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
        baseUrl: 'http://127.0.0.1:8080/v1',
        models: ['sdxl'],
      }),
    ).rejects.toBeInstanceOf(ModelSettingsError);

    mocks.validatePublicUrlForSSRF.mockResolvedValueOnce(
      'Local/private network URLs are not allowed for a client-supplied endpoint.',
    );
    await expect(
      applyModelSettingsChange(null, {
        kind: 'provider',
        id: 'internal-gateway',
        preset: OPENAI_COMPATIBLE_IMAGE_PRESET_ID,
        baseUrl: 'https://internal.corp.example/v1',
        models: ['sdxl'],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PROVIDER' });
  });
});
