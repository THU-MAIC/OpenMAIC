import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDERS, MONO_LOGO_PROVIDERS } from '@/lib/ai/providers';
import { getProviderPreset } from '@/lib/config/provider-presets';
import { parseModelConfig } from '@/lib/server/model-config/openmaic-yml';
import { resolveModelReference, resolveSlot } from '@/lib/server/model-config/resolve-slot';
import {
  setDeploymentConfigForTests,
  setWorkspaceLayerLoaderForTests,
} from '@/lib/server/model-config/runtime';
import { applyModelSettingsChange, modelSettingsView } from '@/lib/server/model-config/settings';
import { listSavedProviderModels } from '@/lib/server/model-config/provider-checks';
import { validateClientBaseUrl } from '@/lib/server/ssrf-guard';

vi.mock('@/lib/persistence/server-provider', () => ({ getServerPersistenceProvider: vi.fn() }));
const send = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('@/lib/server/provider-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/provider-fetch')>()),
  createProviderFetch: () => send,
}));
vi.mock('@/lib/server/ssrf-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/ssrf-guard')>()),
  validateClientBaseUrl: vi.fn(async () => null),
}));

const id = 'openai-gpt-4o-mini-2024-07-18';
const visual = 'gemini-3-5-flash-lite';
const text = {
  id,
  type: 'text',
  operations: ['chat'],
  input_modalities: ['text'],
  output_modalities: ['text'],
  capabilities: { streaming: true, tools: true },
};
const vision = { ...text, id: visual, input_modalities: ['text', 'image'] };
const school = parseModelConfig(
  `
providers:
  school:
    preset: unbound
    apiKey: \${SECRET}
    models: [${id}]
slots:
  course.outline: school:${id}
`,
  { env: { SECRET: 'org-secret-12345' } },
);
const deployment = { source: 'deployment' as const, config: school };

beforeEach(() => {
  send.mockReset();
  setDeploymentConfigForTests({ layer: deployment, legacy: false, notices: [] });
  setWorkspaceLayerLoaderForTests(async (owner) =>
    owner === 'other'
      ? null
      : {
          source: 'workspace',
          config: {
            providers: {
              mine: {
                preset: 'unbound',
                apiKey: owner === 'empty' ? undefined : 'key-for-' + owner,
              },
            },
          },
        },
  );
});
afterEach(() => {
  setDeploymentConfigForTests();
  setWorkspaceLayerLoaderForTests();
  vi.clearAllMocks();
});

describe('Unbound AI discovery and configuration', () => {
  it('lists only reviewed chat models with compatible capabilities for the authenticated workspace', async () => {
    const excluded = [
      { ...text, id: 'new-model' },
      { ...text, id: id + '-SPICY' },
      { ...text, name: 'Future Spicy model' },
      { ...text, tags: ['sPiCy'] },
      { ...text, simulated: true },
      { ...text, type: 'audio' },
      { ...text, operations: ['audio_speech'] },
      { ...text, output_modalities: ['image'] },
      { ...text, capabilities: { streaming: true } },
      { ...text, capabilities: { tools: true, streaming: false } },
      { ...vision, input_modalities: ['text'] },
      { ...vision, capabilities: { ...text.capabilities, vision: false } },
    ];
    send
      .mockResolvedValueOnce(Response.json({ data: [text, vision, ...excluded] }))
      .mockResolvedValueOnce(Response.json({ data: [text] }));
    const first = await listSavedProviderModels('alice', 'mine');
    const second = await listSavedProviderModels('bob', 'mine');
    expect(first).toEqual({
      models: [{ id: visual }, { id }],
      total: excluded.length + 2,
      filtered: excluded.length,
    });
    expect(second.models).toEqual([{ id }]);
    expect(validateClientBaseUrl).toHaveBeenCalledWith('https://api.useunbound.ai/v1');
    for (const [index, owner] of ['alice', 'bob'].entries()) {
      const [url, init] = send.mock.calls[index];
      expect(url).toBe('https://api.useunbound.ai/v1/models');
      expect(init).toMatchObject({
        method: 'GET',
        redirect: 'manual',
        headers: { Authorization: 'Bearer key-for-' + owner },
      });
    }
    expect(JSON.stringify(first)).not.toContain('key-for-');
  });

  it('never borrows a deployment key or another workspace key', async () => {
    await expect(listSavedProviderModels('alice', 'school')).rejects.toThrow();
    await expect(listSavedProviderModels('empty', 'mine')).rejects.toThrow(/key/i);
    await expect(listSavedProviderModels('other', 'mine')).rejects.toThrow();
    setDeploymentConfigForTests({
      layer: { ...deployment, config: { ...school, allowUserKeys: false } },
      legacy: false,
      notices: [],
    });
    await expect(listSavedProviderModels('alice', 'mine')).rejects.toThrow();
    await expect(
      applyModelSettingsChange(null, {
        kind: 'provider',
        id: 'mine',
        preset: 'unbound',
        apiKey: 'test',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDERS_NOT_ALLOWED' });
    expect(modelSettingsView(null).presets).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the operator allowlist and the native preset separate from media', async () => {
    expect(PROVIDERS.unbound).toMatchObject({
      name: 'Unbound AI',
      icon: '/logos/unbound.svg',
      requiresApiKey: true,
    });
    expect(MONO_LOGO_PROVIDERS.has('unbound')).toBe(true);
    expect(Object.keys(getProviderPreset('unbound')!.capabilities)).toEqual(['chat']);
    expect(resolveSlot('course.outline', [deployment])).toMatchObject({
      modelId: id,
      registryId: 'unbound',
    });
    expect(() => resolveModelReference('school:' + visual, 'chat', [deployment])).toThrow(
      /authorized/,
    );
    const view = modelSettingsView(null);
    expect(JSON.stringify(view)).not.toContain('org-secret-12345');
    expect(
      view.providers.find((p) => p.id === 'school')?.capabilities.chat?.models.map((m) => m.id),
    ).toEqual([id]);
    expect(view.presets.find((p) => p.id === 'unbound')).toMatchObject({
      customEndpoint: false,
      capabilities: { chat: { models: [] } },
    });
    const provider = {
      kind: 'provider' as const,
      id: 'mine',
      preset: 'unbound',
      apiKey: 'private-workspace-key',
    };
    const config = await applyModelSettingsChange(null, { ...provider, models: [visual] });
    const saved = modelSettingsView({ config, revision: 1, unreadableSecrets: [] });
    expect(JSON.stringify(saved)).not.toContain(provider.apiKey);
    expect(
      saved.providers.find((p) => p.id === 'mine')?.capabilities.chat?.models[0],
    ).toMatchObject({ id: visual, capabilities: { vision: true } });
    const rotated = await applyModelSettingsChange(config, {
      ...provider,
      apiKey: 'new-workspace-key',
    });
    expect(rotated.providers?.mine.models).toBeUndefined();
    expect(() =>
      parseModelConfig('providers: {school: {preset: unbound, models: [spicy-future]}}'),
    ).toThrow(/catalogue/);
    await expect(
      applyModelSettingsChange(null, { ...provider, models: ['spicy-future'] }),
    ).rejects.toThrow();
    await expect(
      applyModelSettingsChange(null, { ...provider, baseUrl: 'http://127.0.0.1' }),
    ).rejects.toThrow();
    await expect(
      applyModelSettingsChange(config, { kind: 'slots', set: { llm: 'mine:spicy-future' } }),
    ).rejects.toThrow();
  });

  it.each([
    [401, 'PROVIDER_AUTH_FAILED'],
    [403, 'PROVIDER_AUTH_FAILED'],
    [302, 'REDIRECT_NOT_ALLOWED'],
    [500, 'UPSTREAM_ERROR'],
  ] as const)('sanitizes HTTP %i', async (status, code) => {
    send.mockResolvedValueOnce(new Response('private-key-in-body', { status }));
    await expect(listSavedProviderModels('alice', 'mine')).rejects.toMatchObject({
      code,
      message: expect.not.stringContaining('private-key-in-body'),
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('respects an SSRF refusal before sending the key', async () => {
    vi.mocked(validateClientBaseUrl).mockResolvedValueOnce('blocked');
    await expect(listSavedProviderModels('alice', 'mine')).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(send).not.toHaveBeenCalled();
  });
});
