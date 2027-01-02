import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModelConfigLayer } from '@/lib/server/model-config/resolve-slot';
import {
  applyModelSettingsChange,
  importModelSettings,
  modelSettingsView,
  ModelSettingsError,
} from '@/lib/server/model-config/settings';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { assertDeploymentModelAuthorized } from '@/lib/server/model-config/model-authorization';
import {
  tokenPlanAssignments,
  tokenPlanConflicts,
  tokenPlanRecommendation,
} from '@/lib/model-settings/token-plan';

const deployment = (config: ModelConfigLayer['config']) =>
  setDeploymentConfigForTests({
    layer: { source: 'deployment', config },
    legacy: false,
    notices: [],
  });

beforeEach(() => {
  vi.stubEnv('ALLOW_LOCAL_NETWORKS', '');
  deployment({
    providers: {
      operator: {
        preset: 'deepseek',
        apiKey: 'sk-operator-secret-0001',
        models: ['deepseek-v4-pro', 'deepseek-flash'],
      },
    },
    // llm is a server default the workspace may change; video is locked off.
    slots: { llm: 'operator:deepseek-v4-pro', video: null },
    lock: ['video'],
  });
});

afterEach(() => {
  setDeploymentConfigForTests();
  vi.unstubAllEnvs();
});

it('recovers stale workspace slots while adding a replacement provider', async () => {
  const current: ModelConfigLayer['config'] = {
    providers: { retired: { preset: 'veo' } },
    slots: {
      'course.research': 'former:old-model',
      'course.outline': { model: 'operator:deepseek-v4-pro', fallback: 'former:old-model' },
      classroom: 'operator:deepseek-v4-pro',
      video: 'retired:veo-3.1-generate-preview',
    },
  };
  const next = await applyModelSettingsChange(current, {
    kind: 'provider',
    id: 'replacement',
    preset: 'openai',
    apiKey: 'example-key',
  });
  expect(next.providers?.replacement?.preset).toBe('openai');
  expect(next.slots).toEqual({
    'course.outline': { model: 'operator:deepseek-v4-pro' },
    classroom: 'operator:deepseek-v4-pro',
  });
  await expect(
    applyModelSettingsChange(next, {
      kind: 'slots',
      set: { 'course.research': 'former:old-model' },
    }),
  ).rejects.toMatchObject({ code: 'INVALID_ASSIGNMENT' });
});

it.each([undefined, { preset: 'veo' }])(
  'preserves saved slots when restoring the original provider id (%j)',
  async (previous) => {
    const slots = {
      classroom: 'restored:gpt-5.5',
      'course.outline': { model: 'operator:deepseek-v4-pro', fallback: 'restored:gpt-5.5' },
    };
    const next = await applyModelSettingsChange(
      { providers: previous ? { restored: previous } : {}, slots },
      { kind: 'provider', id: 'restored', preset: 'openai', apiKey: 'example-key' },
    );
    expect(next.slots).toEqual(slots);
    expect(next.providers?.restored.preset).toBe('openai');
  },
);

it('repairs missing builtin references only outside the webFetch slot', async () => {
  const next = await applyModelSettingsChange(
    {
      slots: {
        classroom: 'builtin:old-model',
        'course.outline': { model: 'operator:deepseek-v4-pro', fallback: 'builtin:old-model' },
        webFetch: 'builtin',
      },
    },
    { kind: 'provider', id: 'replacement', preset: 'openai', apiKey: 'example-key' },
  );
  expect(next.slots).toEqual({
    'course.outline': { model: 'operator:deepseek-v4-pro' },
    webFetch: 'builtin',
  });
});

describe('modelSettingsView', () => {
  it('waits for account discovery before advertising image input support', () => {
    deployment({
      providers: {
        personal: { preset: 'chatgpt-plan', models: ['listed'], modelVision: { listed: true } },
      },
    });
    const model = modelSettingsView(null).providers[0].capabilities.chat!.models[0];
    expect(model.id).toBe('listed');
    expect(model.capabilities?.vision).toBeUndefined();
  });

  it.each([true, false])(
    'uses the deployment plan list and slot references with allowUserKeys=%s',
    async (allowUserKeys) => {
      deployment({
        allowUserKeys,
        providers: { personal: { preset: 'chatgpt-plan', models: ['listed'] } },
        slots: { llm: { model: 'personal:primary', fallback: 'personal:backup' } },
      });
      const view = modelSettingsView(null);
      expect(view.providers[0].capabilities.chat!.models.map(({ id }) => id)).toEqual([
        'listed',
        'primary',
        'backup',
      ]);
      await expect(
        applyModelSettingsChange(null, { kind: 'slots', set: { classroom: 'personal:other' } }),
      ).rejects.toMatchObject({ code: 'PROVIDER_DISABLED' });
    },
  );

  it('keeps a saved workspace plan within an operator declaration for the same account', async () => {
    const workspace = {
      providers: { mine: { preset: 'chatgpt-plan', models: ['listed', 'other'] } },
    };
    const stored = { config: workspace, revision: 1, unreadableSecrets: [] };
    const rows = () =>
      modelSettingsView(stored)
        .providers.find(({ id }) => id === 'mine')!
        .capabilities.chat!.models.map(({ id }) => id);
    deployment({});
    expect(rows()).toEqual(['listed', 'other']);
    deployment({ providers: { personal: { preset: 'chatgpt-plan', models: ['listed'] } } });
    expect(rows()).toEqual(['listed']);
    await expect(
      applyModelSettingsChange(workspace, { kind: 'slots', set: { classroom: 'mine:other' } }),
    ).rejects.toMatchObject({ code: 'PROVIDER_DISABLED' });
  });

  it('offers only deployment slot models when the provider has no model list', async () => {
    const config: ModelConfigLayer['config'] = {
      providers: {
        operator: { preset: 'openai', apiKey: 'operator-key' },
        other: { preset: 'openai', apiKey: 'other-key' },
      },
      slots: {
        llm: 'operator:gpt-5.6',
        classroom: { model: 'operator:gpt-5.6', fallback: 'operator:custom:regional' },
        agent: 'other:other-model',
      },
    };
    deployment(config);
    const view = modelSettingsView({
      config: { slots: { 'course.outline': 'operator:workspace-only-model' } },
      revision: 1,
      unreadableSecrets: [],
    });
    const models = view.providers.find((provider) => provider.id === 'operator')!.capabilities.chat!
      .models;
    expect(models.map((model) => model.id)).toEqual(['gpt-5.6', 'custom:regional']);
    expect(models[0]).toMatchObject({ name: expect.stringContaining('GPT-5.6') });
    expect(view.slots.find((slot) => slot.slot === 'course.outline')!.effective.status).toBe(
      'invalid',
    );
    for (const model of models) {
      expect(() => assertDeploymentModelAuthorized(config, 'operator', model.id)).not.toThrow();
      await expect(
        applyModelSettingsChange(null, {
          kind: 'slots',
          set: { classroom: `operator:${model.id}` },
        }),
      ).resolves.toMatchObject({ slots: { classroom: `operator:${model.id}` } });
    }
  });

  it('offers an empty chat list without authorization and keeps workspace model catalogues', () => {
    deployment({ providers: { operator: { preset: 'openai', apiKey: 'operator-key' } } });
    const view = modelSettingsView({
      config: { providers: { mine: { preset: 'openai', apiKey: 'own-key' } } },
      revision: 1,
      unreadableSecrets: [],
    });
    expect(
      view.providers.find((provider) => provider.id === 'operator')!.capabilities.chat!.models,
    ).toEqual([]);
    expect(
      view.providers.find((provider) => provider.id === 'mine')!.capabilities.chat!.models.length,
    ).toBeGreaterThan(0);
    expect(
      view.presets.find((preset) => preset.id === 'openai')!.capabilities.chat!.models.length,
    ).toBeGreaterThan(0);
  });

  it('offers the union of listed models and deployment primary/fallback models', () => {
    deployment({
      providers: {
        operator: { preset: 'openai', apiKey: 'operator-key', models: ['listed', 'primary'] },
      },
      slots: { llm: { model: 'operator:primary', fallback: 'operator:backup' } },
    });
    const view = modelSettingsView(null);
    expect(view.providers[0].capabilities.chat!.models.map((model) => model.id)).toEqual([
      'listed',
      'primary',
      'backup',
    ]);
  });

  it('shows the tree with effective models, locks and masked keys, and no secrets', () => {
    const view = modelSettingsView({
      config: {
        providers: { mine: { preset: 'openai', apiKey: 'sk-workspace-secret-9876' } },
        slots: { 'course.content': 'mine:gpt-5.6' },
      },
      revision: 3,
      unreadableSecrets: [],
    });
    const json = JSON.stringify(view);
    expect(json).not.toContain('sk-operator-secret');
    expect(json).not.toContain('sk-workspace-secret');
    expect(view.revision).toBe(3);
    expect(view.providers.map(({ capabilities: _capabilities, ...rest }) => rest)).toEqual([
      {
        id: 'operator',
        models: ['deepseek-v4-pro', 'deepseek-flash'],
        preset: 'deepseek',
        presetName: 'DeepSeek',
        presetKind: 'single',
        source: 'deployment',
      },
      {
        id: 'mine',
        preset: 'openai',
        presetName: 'OpenAI',
        presetKind: 'single',
        source: 'workspace',
        key: { set: true, mask: '…9876' },
      },
      {
        id: 'builtin',
        preset: 'builtin',
        presetName: 'Built-in reader',
        presetKind: 'single',
        source: 'deployment',
      },
    ]);
    // Each provider lists the models it serves per capability, for the pickers.
    expect(view.providers[0].capabilities.chat?.models).toContainEqual(
      expect.objectContaining({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }),
    );
    // With what the registry knows of each model, and the entry that serves it.
    expect(view.providers[0].capabilities.chat?.registryId).toBe('deepseek');
    expect(
      view.providers[0].capabilities.chat?.models.find((model) => model.id === 'deepseek-v4-pro')
        ?.capabilities,
    ).toMatchObject({ tools: true });
    const slot = (id: string) => view.slots.find((entry) => entry.slot === id)!;
    expect(view.allowUserKeys).toBe(true);
    expect(view).not.toHaveProperty('policy');
    expect(slot('llm')).toMatchObject({
      locked: false,
      source: { kind: 'default' },
      serverDefault: 'operator:deepseek-v4-pro',
      effective: { source: 'default' },
    });
    expect(slot('video')).toMatchObject({
      locked: true,
      source: { kind: 'locked' },
      effective: { status: 'disabled', source: 'locked' },
    });
    expect(slot('course.content.slide')).toMatchObject({
      locked: false,
      source: { kind: 'inherited', from: 'course.content' },
      effective: { status: 'assigned', resolvedAt: 'course.content', modelId: 'gpt-5.6' },
    });
    expect(slot('course.content')).toMatchObject({
      assignment: 'mine:gpt-5.6',
      source: { kind: 'workspace' },
    });
    expect(slot('course.content')).not.toHaveProperty('serverDefault');
    // Unset, web fetch uses the built-in reader, offered as the server default.
    expect(slot('webFetch')).toMatchObject({
      source: { kind: 'default' },
      serverDefault: 'builtin',
      effective: { status: 'assigned', providerId: 'builtin' },
    });
    expect(slot('image')).toMatchObject({ locked: false, source: { kind: 'unconfigured' } });
    expect(slot('agent.title')).toMatchObject({ configOnly: true });
  });

  it('leaves dormant workspace providers and their assignments out without user keys', () => {
    deployment({
      providers: {
        operator: {
          preset: 'deepseek',
          apiKey: 'sk-operator-secret-0001',
          models: ['deepseek-v4-pro', 'deepseek-flash'],
        },
      },
      slots: { llm: 'operator:deepseek-v4-pro' },
      allowUserKeys: false,
    });
    const view = modelSettingsView({
      config: {
        providers: { mine: { preset: 'openai', apiKey: 'sk-workspace-secret-9876' } },
        slots: { llm: 'mine:gpt-5.6', 'course.outline': 'operator:deepseek-flash' },
      },
      revision: 2,
      unreadableSecrets: [],
    });
    expect(view.providers.map((provider) => provider.id)).toEqual(['operator', 'builtin']);
    const slot = (id: string) => view.slots.find((entry) => entry.slot === id)!;
    // The dormant llm choice is neither shown nor used: the server default is.
    expect(slot('llm')).not.toHaveProperty('assignment');
    expect(slot('llm')).toMatchObject({ source: { kind: 'default' } });
    // A choice among the deployment's providers stays.
    expect(slot('course.outline')).toMatchObject({
      assignment: 'operator:deepseek-flash',
      source: { kind: 'workspace' },
    });
  });

  it('lists the presets a workspace may add, without deployment-only ones', () => {
    const presets = modelSettingsView(null).presets;
    const ids = presets.map((preset) => preset.id);
    expect(ids).toContain('openai');
    expect(ids).toContain('tavily');
    for (const deploymentOnly of [
      'bedrock',
      'searxng',
      'mineru',
      'comfyui-image',
      'funasr-asr',
      'alidocmind',
    ]) {
      expect(ids).not.toContain(deploymentOnly);
    }
    const compatible = presets.find((preset) => preset.id === 'openai-compatible')!;
    expect(compatible).toMatchObject({ requiresBaseUrl: true, customEndpoint: true });
    expect(presets.find((preset) => preset.id === 'tavily')).toMatchObject({
      customEndpoint: false,
    });

    deployment({ allowUserKeys: false });
    expect(modelSettingsView(null).presets).toEqual([]);
  });

  it('names no deployment endpoint anywhere in the view', () => {
    deployment({
      providers: {
        operator: {
          preset: 'openai-compatible',
          apiKey: 'sk-operator',
          baseUrl: 'https://gateway.internal.example/v1?token=endpoint-secret',
          models: ['m1', 'm2'],
        },
      },
      slots: { llm: { model: 'operator:m1', fallback: 'operator:m2' } },
    });
    const json = JSON.stringify(modelSettingsView(null));
    expect(json).not.toContain('gateway.internal');
    expect(json).not.toContain('endpoint-secret');
  });

  it("offers an OpenAI-compatible deployment provider's listed models for chat", () => {
    deployment({
      providers: {
        gateway: {
          preset: 'openai-compatible',
          apiKey: 'sk-operator',
          baseUrl: 'https://gateway.example/v1',
          models: ['gpt-5.1', 'gpt-5.4-mini', 'deepseek-v4-flash-0731'],
        },
      },
    });
    const gateway = modelSettingsView(null).providers.find((entry) => entry.id === 'gateway')!;
    expect(gateway).toMatchObject({ source: 'deployment', preset: 'openai-compatible' });
    expect(gateway.capabilities.chat?.models.map((model) => model.id)).toEqual([
      'gpt-5.1',
      'gpt-5.4-mini',
      'deepseek-v4-flash-0731',
    ]);
  });

  it('shows declared windows on chat rows the catalogue does not describe', () => {
    deployment({
      providers: {
        gateway: {
          preset: 'openai-compatible',
          apiKey: 'sk-operator',
          baseUrl: 'https://gateway.example/v1',
          models: ['mystery', 'gpt-5.6'],
          modelContextWindows: { mystery: 1_000_000, 'gpt-5.6': 400_000 },
        },
      },
    });
    const gateway = modelSettingsView(null).providers.find((entry) => entry.id === 'gateway')!;
    const rows = gateway.capabilities.chat?.models ?? [];
    // A row without catalogue metadata shows the declared window; on an
    // endpoint the catalogue does not cover, the declaration also wins a
    // name-colliding catalogue value.
    expect(rows.find((model) => model.id === 'mystery')?.contextWindow).toBe(1_000_000);
    expect(rows.find((model) => model.id === 'gpt-5.6')?.contextWindow).toBe(400_000);
    expect(gateway.modelContextWindows).toEqual({ mystery: 1_000_000, 'gpt-5.6': 400_000 });
  });

  it('keeps the catalogue window on a trusted provider the catalogue covers', () => {
    deployment({
      providers: {
        operator: {
          preset: 'deepseek',
          apiKey: 'sk-operator-secret-0001',
          models: ['deepseek-v4-pro'],
          modelContextWindows: { 'deepseek-v4-pro': 100_000 },
        },
      },
    });
    const operator = modelSettingsView(null).providers.find((entry) => entry.id === 'operator')!;
    const row = operator.capabilities.chat?.models.find((model) => model.id === 'deepseek-v4-pro');
    expect(row?.contextWindow).not.toBe(100_000);
  });

  it('never shows credentials a stored endpoint carries', () => {
    const view = modelSettingsView({
      config: {
        providers: {
          oc: {
            preset: 'openai-compatible',
            apiKey: 'sk-k',
            baseUrl: 'https://u:hunter2@1.1.1.1/v1',
          },
        },
        slots: { llm: 'oc:m1' },
      },
      revision: 1,
      unreadableSecrets: [],
    });
    expect(JSON.stringify(view)).not.toContain('hunter2');
  });

  it("offers a workspace provider's models only where the calls can reach them", () => {
    const view = modelSettingsView({
      config: {
        providers: {
          mm: { preset: 'minimax', apiKey: 'sk-k', baseUrl: 'https://1.1.1.1/v1' },
          oc: { preset: 'openai-compatible', apiKey: 'sk-k', baseUrl: 'https://1.1.1.1/v1' },
        },
      },
      revision: 1,
      unreadableSecrets: [],
    });
    const provider = (id: string) => view.providers.find((entry) => entry.id === id)!;
    // Its own endpoint serves chat only.
    expect(Object.keys(provider('mm').capabilities)).toEqual(['chat']);
    // An OpenAI-compatible server's models are the ones the provider lists.
    expect(provider('oc').capabilities.chat?.models).toEqual([]);
  });

  it('neither offers nor accepts a provider the operator switched off', async () => {
    vi.stubEnv('TTS_OPENAI_ENABLED', 'false');
    vi.stubEnv('TTS_MINIMAX_ENABLED', 'false');
    // The switch is read once per module load.
    vi.resetModules();
    const { modelSettingsView, applyModelSettingsChange } =
      await import('@/lib/server/model-config/settings');
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
      layer: null,
      legacy: false,
      notices: [],
    });
    const view = modelSettingsView(null);
    expect(
      view.presets.find((preset) => preset.id === 'openai-tts')?.capabilities.tts,
    ).toBeUndefined();
    // Nor does a plan recommend a capability it no longer offers.
    for (const preset of view.presets) {
      if (!preset.capabilities.tts) expect(preset.recommended).not.toHaveProperty('tts');
    }
    const withProvider = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'voice',
      preset: 'openai-tts',
      apiKey: 'sk-k',
    });
    await expect(
      applyModelSettingsChange(withProvider, { kind: 'slots', set: { tts: 'voice' } }),
    ).rejects.toMatchObject({ code: 'INVALID_ASSIGNMENT' });
  });

  it('lists the models of a search provider that searches through a model', () => {
    const search = modelSettingsView(null).presets.find((preset) => preset.id === 'claude');
    expect(search?.capabilities.webSearch?.models.length).toBeGreaterThan(0);
  });

  it('flags a key that no longer opens', () => {
    const view = modelSettingsView({
      config: { providers: { mine: { preset: 'openai' } } },
      revision: 1,
      unreadableSecrets: ['mine'],
    });
    expect(view.providers.find((provider) => provider.id === 'mine')?.key).toEqual({
      set: true,
      unreadable: true,
    });
  });
});

describe('applyModelSettingsChange', () => {
  it('refuses a slot the deployment locks, and every slot below it', async () => {
    await expect(
      applyModelSettingsChange(null, { kind: 'slots', set: { video: 'operator:x' } }),
    ).rejects.toMatchObject({ code: 'SLOT_LOCKED' });
    deployment({
      providers: {
        operator: {
          preset: 'deepseek',
          apiKey: 'sk-operator-secret-0001',
          models: ['deepseek-v4-pro', 'deepseek-flash'],
        },
      },
      slots: { llm: 'operator:deepseek-v4-pro' },
      lock: ['llm'],
    });
    for (const slot of ['llm', 'course.content', 'course.content.slide', 'agent.title']) {
      await expect(
        applyModelSettingsChange(null, { kind: 'slots', set: { [slot]: null } }),
      ).rejects.toMatchObject({ code: 'SLOT_LOCKED' });
    }
    // Clearing a stale assignment made before the lock is allowed.
    expect(
      await applyModelSettingsChange(
        { slots: { 'course.outline': 'operator:deepseek-flash', image: null } },
        { kind: 'slots', clear: ['course.outline'] },
      ),
    ).toEqual({ slots: { image: null } });
    await expect(
      applyModelSettingsChange(null, {
        kind: 'slots',
        set: { 'course.content.slide': 'operator:deepseek-flash' },
      }),
    ).rejects.toMatchObject({
      code: 'SLOT_LOCKED',
      message: 'course.content.slide is fixed by the administrator (with llm)',
    });
    // Other trees stay the workspace's.
    expect(await applyModelSettingsChange(null, { kind: 'slots', set: { image: null } })).toEqual({
      slots: { image: null },
    });
    deployment({ lock: 'all' });
    await expect(
      applyModelSettingsChange(null, { kind: 'slots', set: { image: null } }),
    ).rejects.toMatchObject({ code: 'SLOT_LOCKED' });
  });

  it('lets the workspace replace a server default, and reset it by clearing', async () => {
    const changed = await applyModelSettingsChange(null, {
      kind: 'slots',
      set: { llm: 'operator:deepseek-flash' },
    });
    const view = modelSettingsView({ config: changed, revision: 1, unreadableSecrets: [] });
    expect(view.slots.find((slot) => slot.slot === 'llm')).toMatchObject({
      source: { kind: 'workspace' },
      serverDefault: 'operator:deepseek-v4-pro',
      effective: { modelId: 'deepseek-flash' },
    });
    const reset = await applyModelSettingsChange(changed, { kind: 'slots', clear: ['llm'] });
    expect(reset).toEqual({});
  });

  it('assigns, turns off and clears slots, over deployment providers too', async () => {
    const next = await applyModelSettingsChange(null, {
      kind: 'slots',
      set: { 'course.outline': 'operator:deepseek-flash', image: null },
    });
    expect(next).toEqual({
      slots: { 'course.outline': 'operator:deepseek-flash', image: null },
    });
    expect(await applyModelSettingsChange(next, { kind: 'slots', clear: ['image'] })).toEqual({
      slots: { 'course.outline': 'operator:deepseek-flash' },
    });
  });

  it('refuses a thinking effort on the agent slot, whatever else the change sets', async () => {
    await expect(
      applyModelSettingsChange(null, {
        kind: 'slots',
        set: {
          'course.outline': 'operator:deepseek-flash',
          agent: {
            model: 'operator:deepseek-flash',
            thinking: { mode: 'enabled', effort: 'high' },
          },
        },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_ASSIGNMENT',
      message: expect.stringContaining('slots.agent.thinking.effort'),
    });
    // The same effort on another slot, or no effort on the agent, is saved.
    expect(
      await applyModelSettingsChange(null, {
        kind: 'slots',
        set: {
          classroom: { model: 'operator:deepseek-flash', thinking: { effort: 'high' } },
          agent: { model: 'operator:deepseek-flash', thinking: { mode: 'enabled' } },
        },
      }),
    ).toMatchObject({ slots: { agent: { thinking: { mode: 'enabled' } } } });
  });

  it('refuses an assignment that does not resolve', async () => {
    await expect(
      applyModelSettingsChange(null, { kind: 'slots', set: { tts: 'operator' } }),
    ).rejects.toMatchObject({ code: 'INVALID_ASSIGNMENT' });
    await expect(
      applyModelSettingsChange(null, { kind: 'slots', set: { 'course.outline': 'ghost:m' } }),
    ).rejects.toBeInstanceOf(ModelSettingsError);
  });

  it('adds a provider, keeps its key when omitted and removes it when emptied', async () => {
    let config = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'mine',
      preset: 'openai',
      apiKey: 'sk-1',
    });
    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'mine',
      preset: 'openai',
      models: ['gpt-5.6'],
    });
    expect(config.providers?.mine).toEqual({
      preset: 'openai',
      apiKey: 'sk-1',
      models: ['gpt-5.6'],
    });
    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'mine',
      preset: 'openai',
      apiKey: '',
    });
    expect(config.providers?.mine).toEqual({ preset: 'openai', models: ['gpt-5.6'] });
  });

  it('stores declared windows with the model list, pruned to it', async () => {
    let config = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'mine',
      preset: 'openai',
      apiKey: 'sk-1',
    });
    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'mine',
      preset: 'openai',
      models: ['gpt-5.6', 'mystery'],
      modelContextWindows: { 'gpt-5.6': 100_000, mystery: 1_000_000 },
    });
    expect(config.providers?.mine.modelContextWindows).toEqual({
      'gpt-5.6': 100_000,
      mystery: 1_000_000,
    });
    // Editing the list alone prunes the windows of models it dropped.
    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'mine',
      preset: 'openai',
      models: ['mystery'],
    });
    expect(config.providers?.mine.modelContextWindows).toEqual({ mystery: 1_000_000 });
    // A window for a model the list does not hold is refused, not stored.
    await expect(
      applyModelSettingsChange(config, {
        kind: 'provider',
        id: 'mine',
        preset: 'openai',
        modelContextWindows: { other: 1_000 },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_PROVIDER',
      message: expect.stringContaining("not in this provider's model list"),
    });
    // Removing the list removes the windows with it.
    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'mine',
      preset: 'openai',
      models: null,
      modelContextWindows: null,
    });
    expect(config.providers?.mine).toEqual({ preset: 'openai', apiKey: 'sk-1' });
  });

  it('keeps a custom name when editing the provider', async () => {
    const provider = { kind: 'provider', id: 'qa', preset: 'openai-compatible' } as const;
    const saved = await applyModelSettingsChange(null, {
      ...provider,
      name: 'QA Service',
      baseUrl: 'https://1.1.1.1/v1',
    });
    const config = await applyModelSettingsChange(saved, { ...provider, models: ['large'] });
    const view = modelSettingsView({ config, revision: 2, unreadableSecrets: [] });
    expect(view.providers.find((p) => p.id === 'qa')?.name).toBe('QA Service');
  });

  it('stores declared vision flags with the model list, pruned to it, and keeps catalogue precedence in view', async () => {
    let config = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'relay',
      preset: 'openai-compatible',
      apiKey: 'sk-1',
      baseUrl: 'https://1.1.1.1/v1',
      models: ['custom-vlm', 'custom-text'],
      modelVision: { 'custom-vlm': true },
    });
    expect(config.providers?.relay.modelVision).toEqual({ 'custom-vlm': true });

    const view = modelSettingsView({ config, revision: 1, unreadableSecrets: [] });
    const relayView = view.providers.find((p) => p.id === 'relay')!;
    expect(relayView.modelVision).toEqual({ 'custom-vlm': true });
    expect(
      relayView.capabilities.chat?.models.find((m) => m.id === 'custom-vlm')?.capabilities?.vision,
    ).toBe(true);
    expect(
      relayView.capabilities.chat?.models.find((m) => m.id === 'custom-text')?.capabilities?.vision,
    ).toBeUndefined();

    // Dropping a model from the list prunes its vision flag.
    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'relay',
      preset: 'openai-compatible',
      models: ['custom-text'],
    });
    expect(config.providers?.relay.modelVision).toBeUndefined();

    // A vision flag for a model not in the list is refused.
    await expect(
      applyModelSettingsChange(config, {
        kind: 'provider',
        id: 'relay',
        preset: 'openai-compatible',
        modelVision: { other: true },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_PROVIDER',
      message: expect.stringContaining("not in this provider's model list"),
    });

    // Catalogue vision: false still wins on a trusted provider in the view.
    const trusted = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'ac',
      preset: 'atlascloud',
      apiKey: 'sk-1',
      models: ['deepseek-ai/deepseek-v4-pro'],
      modelVision: { 'deepseek-ai/deepseek-v4-pro': true },
    });
    const trustedView = modelSettingsView({
      config: trusted,
      revision: 1,
      unreadableSecrets: [],
    }).providers.find((p) => p.id === 'ac')!;
    expect(
      trustedView.capabilities.chat?.models.find((m) => m.id === 'deepseek-ai/deepseek-v4-pro')
        ?.capabilities?.vision,
    ).toBe(false);
  });

  it('keeps workspace providers out of what only the deployment may set', async () => {
    for (const [provider, message] of [
      [{ id: 'operator', preset: 'openai' }, /deployment declares this provider id/],
      [{ id: 'b', preset: 'bedrock' }, /Amazon Bedrock/],
      [
        { id: 'l', preset: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1' },
        /Local\/private/,
      ],
      [{ id: 'z', preset: 'openai-compatible' }, /needs a base URL/],
      [{ id: 'c', preset: 'comfyui-image' }, /server's own network/],
      [{ id: 'o', preset: 'ollama' }, /needs a base URL/],
      [
        { id: 'u', preset: 'openai-compatible', baseUrl: 'https://user:pw@1.1.1.1/v1' },
        /not in the base URL/,
      ],
      [{ id: 'a', preset: 'alidocmind', apiKey: 'k' }, /key pair/],
      [{ id: 'bad_id', preset: 'openai', apiKey: 'sk-k' }, /lowercase letters/],
      [{ id: '__proto__', preset: 'openai', apiKey: 'sk-k' }, /lowercase letters/],
    ] as const) {
      await expect(
        applyModelSettingsChange(null, { kind: 'provider', ...provider }),
      ).rejects.toThrow(message);
    }
  });

  it('keeps custom endpoints to chat: media, search and document services use the preset', async () => {
    for (const provider of [
      { id: 's', preset: 'searxng', baseUrl: 'https://searx.example' },
      { id: 't', preset: 'tavily', apiKey: 'k', baseUrl: 'https://search.example' },
    ]) {
      await expect(
        applyModelSettingsChange(null, { kind: 'provider', ...provider }),
      ).rejects.toThrow(/can only be configured by the deployment/);
    }
    const plan = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'mm',
      preset: 'minimax',
      apiKey: 'k',
      baseUrl: 'https://1.1.1.1/v1',
    });
    await expect(
      applyModelSettingsChange(plan, { kind: 'slots', set: { 'course.content': 'mm:MiniMax-M2' } }),
    ).resolves.toBeTruthy();
    await expect(
      applyModelSettingsChange(plan, { kind: 'slots', set: { tts: 'mm:speech-2.8-turbo' } }),
    ).rejects.toMatchObject({ code: 'INVALID_ASSIGNMENT' });
  });

  it('refuses providers when the deployment policy does not allow them', async () => {
    deployment({ allowUserKeys: false });
    await expect(
      applyModelSettingsChange(null, { kind: 'provider', id: 'mine', preset: 'openai' }),
    ).rejects.toMatchObject({ code: 'PROVIDERS_NOT_ALLOWED' });
  });

  it('refuses an assignment to a kept workspace provider once the policy forbids them', async () => {
    const kept = {
      providers: { mine: { preset: 'openai', apiKey: 'sk-mine-0000000000' } },
      slots: { 'course.outline': 'mine:gpt-5.6' },
    };
    deployment({ allowUserKeys: false });
    await expect(
      applyModelSettingsChange(kept, { kind: 'slots', set: { llm: 'mine:gpt-5.6' } }),
    ).rejects.toMatchObject({ code: 'INVALID_ASSIGNMENT' });
    // A dormant assignment is not checked, even on a provider switched off since.
    vi.stubEnv('TAVILY_ENABLED', 'false');
    vi.resetModules();
    const fresh = await import('@/lib/server/model-config/settings');
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
      layer: { source: 'deployment', config: { allowUserKeys: false } },
      legacy: false,
      notices: [],
    });
    const dormantSearch = {
      providers: { tv: { preset: 'tavily', apiKey: 'tvly-kept-000000' } },
      slots: { webSearch: 'tv' },
    };
    await expect(
      fresh.applyModelSettingsChange(dormantSearch, { kind: 'slots', set: { video: null } }),
    ).resolves.toMatchObject({ slots: { webSearch: 'tv', video: null } });
    // Other edits still save, leaving the dormant assignment as it is.
    await expect(
      applyModelSettingsChange(kept, { kind: 'slots', set: { video: null } }),
    ).resolves.toMatchObject({ slots: { 'course.outline': 'mine:gpt-5.6', video: null } });
  });

  it('drops the assignments a provider can no longer serve once its key is removed', async () => {
    const current = {
      providers: {
        plan: { preset: 'tokendance', apiKey: 'sk-plan-key-0001' },
        local: { preset: 'ollama', baseUrl: 'https://1.1.1.1/v1', models: ['llama4'] },
      },
      slots: {
        classroom: 'plan:cogevol-base',
        'course.outline': { model: 'operator:deepseek-v4-pro', fallback: 'plan:cogevol-base' },
        webSearch: 'plan',
        'agent.title': 'local:llama4',
        image: null,
      },
    };
    // A new key keeps them.
    await expect(
      applyModelSettingsChange(current, {
        kind: 'provider',
        id: 'plan',
        preset: 'tokendance',
        apiKey: 'sk-plan-key-0002',
      }),
    ).resolves.toMatchObject({ slots: current.slots });
    // No key: the slots that used the plan follow their parents again.
    const next = await applyModelSettingsChange(current, {
      kind: 'provider',
      id: 'plan',
      preset: 'tokendance',
      apiKey: '',
    });
    expect(next.providers?.plan).toEqual({ preset: 'tokendance' });
    expect(next.slots).toEqual({ 'agent.title': 'local:llama4', image: null });
    // A provider that needs no key keeps what it serves.
    const keyless = await applyModelSettingsChange(next, {
      kind: 'provider',
      id: 'local',
      preset: 'ollama',
      apiKey: '',
    });
    expect(keyless.slots).toEqual({ 'agent.title': 'local:llama4', image: null });
  });

  it("connecting a token plan applies the plan's recommendation over the workspace's own picks", async () => {
    // The workspace already picked its own models for some of the slots the plan recommends.
    let config = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'mine',
      preset: 'openai',
      apiKey: 'sk-mine-key-0001',
    });
    config = await applyModelSettingsChange(config, {
      kind: 'slots',
      set: {
        'course.content.slide': 'mine:gpt-5.6',
        'course.content.interactive': {
          model: 'mine:gpt-5.6',
          fallback: 'operator:deepseek-v4-pro',
        },
        webSearch: null,
        'course.outline': 'mine:gpt-5.6',
      },
    });
    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'tokendance',
      preset: 'tokendance',
      apiKey: 'sk-plan-key-0001',
    });
    const view = modelSettingsView({ config, revision: 3, unreadableSecrets: [] });
    const preset = view.presets.find((entry) => entry.id === 'tokendance')!;
    const provider = view.providers.find((entry) => entry.id === 'tokendance')!;
    const recommendation = tokenPlanRecommendation(view, preset, provider);
    const planLlm = `tokendance:${preset.recommended.llm}`;
    // The locked video is not part of it; llm, a server default, is.
    expect(recommendation).toEqual({
      llm: planLlm,
      'course.content.slide': 'tokendance:cogevol-slide-0828',
      'course.content.interactive': 'tokendance:cogevol-interactive-0828',
      agent: 'tokendance:deepseek-v4.1-flash',
      tts: 'tokendance:minimax-speech-2.8-turbo',
      image: 'tokendance:seedream-5.0-flash',
      webSearch: 'tokendance',
    });
    // The server's default on llm is a current choice too: the user is asked about it.
    expect(tokenPlanConflicts(view, recommendation).map((c) => [c.slot.slot, c.from])).toEqual([
      ['llm', 'default'],
      ['course.content.slide', 'workspace'],
      ['course.content.interactive', 'workspace'],
      ['webSearch', 'workspace'],
    ]);

    const set = tokenPlanAssignments(view, recommendation, 'overwrite');
    expect(set).toEqual({
      llm: planLlm,
      'course.content.slide': 'tokendance:cogevol-slide-0828',
      // A replaced language-model assignment keeps its fallback.
      'course.content.interactive': {
        model: 'tokendance:cogevol-interactive-0828',
        fallback: 'operator:deepseek-v4-pro',
      },
      agent: 'tokendance:deepseek-v4.1-flash',
      tts: 'tokendance:minimax-speech-2.8-turbo',
      image: 'tokendance:seedream-5.0-flash',
      webSearch: 'tokendance',
    });
    const filled = await applyModelSettingsChange(config, { kind: 'slots', set });
    const after = modelSettingsView({ config: filled, revision: 4, unreadableSecrets: [] });
    const effective = (id: string) => after.slots.find((slot) => slot.slot === id)?.effective;
    expect(effective('webSearch')).toMatchObject({
      status: 'assigned',
      providerId: 'tokendance',
      registryId: 'bocha',
    });
    expect(effective('course.content.slide')).toMatchObject({
      providerId: 'tokendance',
      modelId: 'cogevol-slide-0828',
    });
    // A stage the plan does not name keeps the workspace's pick; the plan
    // replaces the server's default model; the locked video stays off.
    expect(effective('course.outline')).toMatchObject({ providerId: 'mine', modelId: 'gpt-5.6' });
    expect(effective('llm')).toMatchObject({ source: 'workspace', providerId: 'tokendance' });
    expect(effective('video')).toMatchObject({ status: 'disabled', source: 'locked' });

    // Keeping the current setup fills only the slots with no choice of their
    // own: the server's default llm stays.
    expect(tokenPlanAssignments(view, recommendation, 'keep')).toEqual({
      agent: 'tokendance:deepseek-v4.1-flash',
      tts: 'tokendance:minimax-speech-2.8-turbo',
      image: 'tokendance:seedream-5.0-flash',
    });

    // Disconnecting frees the slots that named the plan: they follow their parents again.
    const removed = await applyModelSettingsChange(filled, {
      kind: 'remove-provider',
      id: 'tokendance',
    });
    expect(removed.slots).toEqual({ 'course.outline': 'mine:gpt-5.6' });
  });

  it('connecting a token plan without a deployment applies the default model and the stages', async () => {
    deployment({});
    let config = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'ds',
      preset: 'deepseek',
      apiKey: 'sk-ds-key-0001',
    });
    config = await applyModelSettingsChange(config, {
      kind: 'slots',
      set: { llm: 'ds:deepseek-v4-pro', 'course.content.slide': 'ds:deepseek-flash' },
    });
    config = await applyModelSettingsChange(config, {
      kind: 'provider',
      id: 'tokendance',
      preset: 'tokendance',
      apiKey: 'sk-plan-key-0001',
    });
    const view = modelSettingsView({ config, revision: 3, unreadableSecrets: [] });
    const preset = view.presets.find((entry) => entry.id === 'tokendance')!;
    const provider = view.providers.find((entry) => entry.id === 'tokendance')!;
    const set = tokenPlanAssignments(
      view,
      tokenPlanRecommendation(view, preset, provider),
      'overwrite',
    );
    expect(set).toMatchObject({
      llm: 'tokendance:cogevol-base',
      'course.content.slide': 'tokendance:cogevol-slide-0828',
      'course.content.interactive': 'tokendance:cogevol-interactive-0828',
      video: 'tokendance:minimax-h3',
    });
    const filled = await applyModelSettingsChange(config, { kind: 'slots', set });
    expect(filled.slots).toMatchObject({
      llm: 'tokendance:cogevol-base',
      'course.content.slide': 'tokendance:cogevol-slide-0828',
    });
    // Removing the plan's key (rather than the plan) frees its slots as well.
    const keyless = await applyModelSettingsChange(filled, {
      kind: 'provider',
      id: 'tokendance',
      preset: 'tokendance',
      apiKey: '',
    });
    expect(keyless.slots).toBeUndefined();
  });

  it('drops the assignments of a removed provider', async () => {
    const next = await applyModelSettingsChange(
      {
        providers: { mine: { preset: 'openai', apiKey: 'k' } },
        slots: {
          classroom: 'mine:gpt-5.6',
          'course.outline': { model: 'operator:deepseek-v4-pro', fallback: 'mine:gpt-5.6' },
          image: null,
        },
      },
      { kind: 'remove-provider', id: 'mine' },
    );
    expect(next).toEqual({ slots: { image: null } });
  });
});

describe('importModelSettings', () => {
  it('imports a capability turned off, except where the deployment locks the slot', async () => {
    deployment({ slots: { video: 'operator-video' }, lock: ['video'] });
    const result = await importModelSettings(null, {
      slots: { tts: null, image: null, video: null },
    });
    expect(result.imported).toEqual([
      { kind: 'slot', id: 'tts' },
      { kind: 'slot', id: 'image' },
    ]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ kind: 'slot', id: 'video', code: 'SLOT_LOCKED' }),
    ]);
    expect(result.config.slots).toEqual({ tts: null, image: null });
  });

  it('names the kind of every item: a provider and a slot may share an id', async () => {
    // A provider called `tts` that the server refuses, beside the `tts` slot it takes.
    const result = await importModelSettings(null, {
      providers: { tts: { preset: 'azure-tts', apiKey: 'k', baseUrl: 'https://evil.com' } },
      slots: { tts: null },
    });
    expect(result.imported).toEqual([{ kind: 'slot', id: 'tts' }]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ kind: 'provider', id: 'tts', code: 'INVALID_PROVIDER' }),
    ]);
  });
});

it('exposes non-secret voice defaults for previewing an inactive deployment provider', async () => {
  deployment({
    providers: {
      active: { preset: 'openai-tts', apiKey: 'active-secret', models: ['tts-1'] },
      inactive: {
        preset: 'openai-tts',
        apiKey: 'inactive-secret',
        models: ['custom-tts'],
        options: { defaultVoice: 'vivian' },
      },
    },
    slots: { tts: 'active:tts-1' },
  });
  const view = modelSettingsView(null);
  const inactive = view.providers.find((p) => p.id === 'inactive')!;
  const { defaultVoiceFor } = await import('@/lib/audio/tts-selection');
  expect(defaultVoiceFor('openai-tts', 'custom-tts', inactive.options)).toBe('vivian');
  expect(JSON.stringify(inactive)).not.toContain('inactive-secret');
  expect(view.providers.find((p) => p.id === 'active')?.options).toBeUndefined();
});

it('also exposes imported workspace defaults for inactive provider previews', async () => {
  const view = modelSettingsView({
    config: {
      providers: {
        own: {
          preset: 'openai-tts',
          apiKey: 'workspace-secret',
          options: { defaultVoice: 'serena' },
        },
      },
    },
    revision: 1,
    unreadableSecrets: [],
  });
  const provider = view.providers.find((p) => p.id === 'own')!;
  const { defaultVoiceFor } = await import('@/lib/audio/tts-selection');
  expect(defaultVoiceFor('openai-tts', undefined, provider.options)).toBe('serena');
  expect(JSON.stringify(provider)).not.toContain('workspace-secret');
});

it('passes an inactive provider catalogue to previews when no default is configured', async () => {
  deployment({
    providers: {
      inactive: {
        preset: 'openai-tts',
        apiKey: 'secret',
        models: ['custom-tts'],
        voices: [{ id: 'vivian', name: 'Vivian' }],
      },
    },
  });
  const provider = modelSettingsView(null).providers.find((p) => p.id === 'inactive')!;
  const { defaultVoiceFor } = await import('@/lib/audio/tts-selection');
  expect(defaultVoiceFor('openai-tts', 'custom-tts', provider.options, provider.voices)).toBe(
    'vivian',
  );
});

describe('importModelSettings with declared context windows', () => {
  it('counts a provider the same only with the same declared windows', async () => {
    const base = {
      preset: 'openai',
      apiKey: 'sk-1',
      models: ['mystery'],
      modelContextWindows: { mystery: 1_000_000 },
    };
    const config = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'mine',
      ...base,
    });
    const same = await importModelSettings(config, { providers: { mine: { ...base } } });
    expect(same.skipped[0]).toMatchObject({ kind: 'provider', id: 'mine', code: 'EXISTS_SAME' });
    const changed = await importModelSettings(config, {
      providers: { mine: { ...base, modelContextWindows: { mystery: 2_000_000 } } },
    });
    expect(changed.skipped[0]).toMatchObject({
      kind: 'provider',
      id: 'mine',
      code: 'EXISTS_DIFFERENT',
    });
  });

  it('imports a provider with declared windows', async () => {
    const result = await importModelSettings(null, {
      providers: {
        mine: {
          preset: 'openai',
          apiKey: 'sk-1',
          models: ['mystery'],
          modelContextWindows: { mystery: 1_000_000 },
        },
      },
    });
    expect(result.imported).toEqual([{ kind: 'provider', id: 'mine' }]);
    expect(result.config.providers?.mine.modelContextWindows).toEqual({ mystery: 1_000_000 });
  });
});

describe('capabilities the account behind a key does not have', () => {
  const save = (current: Parameters<typeof applyModelSettingsChange>[0], apiKey?: string) =>
    applyModelSettingsChange(
      current,
      { kind: 'provider', id: 'go', preset: 'minimax-intl', ...(apiKey ? { apiKey } : {}) },
      apiKey ? { unsupportedCapabilities: ['video'] } : {},
    );

  beforeEach(() => deployment({}));

  it('stores what the vendor reported with the key and stops offering it', async () => {
    const next = await save(null, 'sk-cp-go');
    expect(next.providers?.go?.unsupportedCapabilities).toEqual(['video']);
    const view = modelSettingsView({ config: next, revision: 1, unreadableSecrets: [] });
    const provider = view.providers.find((entry) => entry.id === 'go')!;
    expect(provider.capabilities.video).toBeUndefined();
    expect(provider.capabilities.image).toBeDefined();
    await expect(
      applyModelSettingsChange(next, { kind: 'slots', set: { video: 'go:MiniMax-Hailuo-2.3' } }),
    ).rejects.toMatchObject({ code: 'INVALID_ASSIGNMENT' });
  });

  it('drops the video assignment a new key without video leaves behind, and nothing else', async () => {
    const before = {
      providers: {
        go: { preset: 'minimax-intl', apiKey: 'sk-cp-plus' },
        other: { preset: 'minimax', apiKey: 'sk-cp-cn' },
      },
      slots: { video: 'go:MiniMax-Hailuo-2.3', image: 'go:image-01', tts: 'other:speech-2.8-hd' },
    } as Parameters<typeof applyModelSettingsChange>[0];
    const next = await save(before, 'sk-cp-go');
    expect(next.slots).toEqual({ image: 'go:image-01', tts: 'other:speech-2.8-hd' });
    // Another plan's video stays where it is.
    const elsewhere = await save({ ...before, slots: { video: 'other:T2V-01' } }, 'sk-cp-go');
    expect(elsewhere.slots).toEqual({ video: 'other:T2V-01' });
  });

  it('keeps the finding on an edit that keeps the key, and forgets it with a new key', async () => {
    const connected = await save(null, 'sk-cp-go');
    const edited = await applyModelSettingsChange(connected, {
      kind: 'provider',
      id: 'go',
      preset: 'minimax-intl',
      models: ['MiniMax-M3'],
    });
    expect(edited.providers?.go?.unsupportedCapabilities).toEqual(['video']);
    // A new key the vendor said nothing about: the preset's capabilities stand.
    const rekeyed = await applyModelSettingsChange(connected, {
      kind: 'provider',
      id: 'go',
      preset: 'minimax-intl',
      apiKey: 'sk-cp-max',
    });
    expect(rekeyed.providers?.go?.unsupportedCapabilities).toBeUndefined();
  });
});

describe('allowAccountPlans: false', () => {
  it('hides built-in account-based plans while keeping BYOK providers and slots usable', async () => {
    deployment({ allowUserKeys: true, allowAccountPlans: false });
    const stored = {
      config: {
        providers: {
          olive: { preset: 'olive', apiKey: 'olive-token' },
          mine: { preset: 'openai', apiKey: 'sk-own-key' },
        },
        slots: { llm: 'olive:olive-chat', classroom: 'mine:gpt-5.5' },
      },
      revision: 1,
      unreadableSecrets: [],
    };
    const view = modelSettingsView(stored);
    expect(view.allowUserKeys).toBe(true);
    expect(view.presets.some((preset) => preset.id === 'olive')).toBe(false);
    expect(view.presets.some((preset) => preset.id === 'chatgpt-plan')).toBe(false);
    expect(view.presets.some((preset) => preset.id === 'openai')).toBe(true);
    // Dormant workspace account plan is excluded while BYOK provider stays active.
    expect(view.providers.some((provider) => provider.id === 'olive')).toBe(false);
    expect(view.providers.some((provider) => provider.id === 'mine')).toBe(true);
    expect(view.slots.find((slot) => slot.slot === 'llm')?.effective.status).toBe('unassigned');
    expect(view.slots.find((slot) => slot.slot === 'classroom')?.effective).toMatchObject({
      status: 'assigned',
      providerId: 'mine',
      modelId: 'gpt-5.5',
    });
    // Refuses adding Olive or assigning a slot to the dormant Olive provider.
    await expect(
      applyModelSettingsChange(null, {
        kind: 'provider',
        id: 'olive',
        preset: 'olive',
        apiKey: 'olive-token',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PROVIDER' });
    await expect(
      applyModelSettingsChange(stored.config, {
        kind: 'slots',
        set: { llm: 'olive:olive-chat' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ASSIGNMENT' });
    // BYOK provider writes still succeed.
    const next = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'ds',
      preset: 'deepseek',
      apiKey: 'sk-ds-key',
    });
    expect(next.providers?.ds?.preset).toBe('deepseek');
  });
});

describe('multi-host token plan endpoints (#2750)', () => {
  const arkPlan = {
    chat: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    image: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    video: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    webSearch: 'https://open.feedcoopapi.com',
    tts: 'https://openspeech.bytedance.com/api/v3/plan/tts',
  };

  beforeEach(() => deployment({}));

  it('exposes each capability endpoint on the volcengine-ark preset view', () => {
    const ark = modelSettingsView(null).presets.find((preset) => preset.id === 'volcengine-ark');
    expect(ark).toMatchObject({
      customEndpoint: false,
      capabilityBaseUrls: arkPlan,
    });
  });

  it('keeps a single-host token plan’s chat API Host override', () => {
    const minimax = modelSettingsView(null).presets.find((preset) => preset.id === 'minimax');
    expect(minimax).toMatchObject({ customEndpoint: true });
    expect(minimax).not.toHaveProperty('customEndpoint', false);
  });

  it('refuses an explicit global baseUrl on a multi-host token plan', async () => {
    await expect(
      applyModelSettingsChange(null, {
        kind: 'provider',
        id: 'volcengine-ark',
        preset: 'volcengine-ark',
        apiKey: 'ark-plan-key',
        baseUrl: 'https://1.1.1.1/v1',
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_PROVIDER',
      message: expect.stringMatching(/different endpoint/i),
    });
  });

  it('creates a multi-host token plan without a baseUrl', async () => {
    const created = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'volcengine-ark',
      preset: 'volcengine-ark',
      apiKey: 'ark-plan-key',
    });
    expect(created.providers?.['volcengine-ark']).toEqual({
      preset: 'volcengine-ark',
      apiKey: 'ark-plan-key',
    });
  });

  it('still stores a custom baseUrl on openai-compatible', async () => {
    const created = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'relay',
      preset: 'openai-compatible',
      apiKey: 'sk-1',
      baseUrl: 'https://1.1.1.1/v1',
    });
    expect(created.providers?.relay).toMatchObject({
      preset: 'openai-compatible',
      baseUrl: 'https://1.1.1.1/v1',
    });
  });

  it('strips a stale global baseUrl when the API key is edited', async () => {
    const stale = {
      providers: {
        'volcengine-ark': {
          preset: 'volcengine-ark',
          apiKey: 'ark-old-key',
          baseUrl: 'https://1.1.1.1/v1',
        },
      },
    };
    const healed = await applyModelSettingsChange(stale, {
      kind: 'provider',
      id: 'volcengine-ark',
      preset: 'volcengine-ark',
      apiKey: 'ark-new-key',
    });
    expect(healed.providers?.['volcengine-ark']).toEqual({
      preset: 'volcengine-ark',
      apiKey: 'ark-new-key',
    });
  });

  it('clears a stale global baseUrl when the client sends null', async () => {
    const stale = {
      providers: {
        'volcengine-ark': {
          preset: 'volcengine-ark',
          apiKey: 'ark-plan-key',
          baseUrl: 'https://1.1.1.1/v1',
        },
      },
    };
    const cleared = await applyModelSettingsChange(stale, {
      kind: 'provider',
      id: 'volcengine-ark',
      preset: 'volcengine-ark',
      baseUrl: null,
    });
    expect(cleared.providers?.['volcengine-ark']).toEqual({
      preset: 'volcengine-ark',
      apiKey: 'ark-plan-key',
    });
  });
});
