import { WEB_FETCH_PROVIDERS } from '@/lib/web-fetch/registry';
import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '@/lib/ai/providers';
import { ASR_PROVIDERS, TTS_PROVIDERS } from '@/lib/audio/constants';
import { IMAGE_PROVIDERS } from '@/lib/media/image-providers';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import { PDF_PROVIDERS } from '@/lib/pdf/constants';
import { WEB_SEARCH_PROVIDERS } from '@/lib/web-search/constants';
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import {
  isAccountPlanPreset,
  MODALITY_ORDER,
  TOKEN_PLAN_PRESETS,
  tokenPlanInRegion,
} from '@/lib/config/token-plan-presets';
import { getSlot, isSlotId, type SlotCapability, type SlotId } from '@/lib/config/model-slots';
import {
  PROVIDER_PRESETS,
  getProviderPreset,
  presetModel,
  presetModels,
  tokenPlanToPreset,
} from '@/lib/config/provider-presets';

const REGISTRIES: Record<SlotCapability, Record<string, unknown>> = {
  chat: PROVIDERS,
  tts: TTS_PROVIDERS,
  asr: ASR_PROVIDERS,
  image: IMAGE_PROVIDERS,
  video: VIDEO_PROVIDERS,
  webSearch: WEB_SEARCH_PROVIDERS,
  webFetch: WEB_FETCH_PROVIDERS,
  document: PDF_PROVIDERS,
};

describe('provider presets', () => {
  it('has unique ids', () => {
    const ids = PROVIDER_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('serves every registry entry through at least one preset', () => {
    for (const [capability, registry] of Object.entries(REGISTRIES) as [SlotCapability, object][]) {
      for (const registryId of Object.keys(registry)) {
        const served = PROVIDER_PRESETS.some(
          (preset) => preset.capabilities[capability]?.registryId === registryId,
        );
        expect(served, `${capability}/${registryId}`).toBe(true);
      }
    }
  });

  it('only points at registry entries that exist', () => {
    for (const preset of PROVIDER_PRESETS) {
      for (const [capability, target] of Object.entries(preset.capabilities)) {
        const registry = REGISTRIES[capability as SlotCapability];
        expect(
          target!.registryId in registry,
          `${preset.id} → ${capability}/${target!.registryId}`,
        ).toBe(true);
      }
    }
  });

  it('renames registry ids that collide across capabilities', () => {
    expect(getProviderPreset('minimax-search')?.capabilities.webSearch?.registryId).toBe('minimax');
    expect(getProviderPreset('doubao-search')?.capabilities.webSearch?.registryId).toBe('doubao');
    expect(getProviderPreset('lemonade-image')?.capabilities.image?.registryId).toBe('lemonade');
    expect(getProviderPreset('lemonade')?.capabilities.chat?.registryId).toBe('lemonade');
    expect(getProviderPreset('doubao')?.capabilities).toEqual({ chat: { registryId: 'doubao' } });
  });

  it('turns every token plan into a multi-capability preset', () => {
    expect(PROVIDER_PRESETS.filter((preset) => preset.kind === 'token-plan')).toHaveLength(
      TOKEN_PLAN_PRESETS.length,
    );
    const minimax = getProviderPreset('minimax')!;
    expect(minimax.kind).toBe('token-plan');
    expect(Object.keys(minimax.capabilities).sort()).toEqual(
      ['chat', 'image', 'tts', 'video', 'webSearch'].sort(),
    );
    // The coding plan is not the Moonshot open platform, so the chat provider keeps its id.
    expect(getProviderPreset('kimi')?.kind).toBe('single');
    expect(Object.keys(getProviderPreset('kimi-coding-plan')!.capabilities)).toEqual([
      'chat',
      'webSearch',
      'webFetch',
    ]);
    expect(getProviderPreset('kimi')?.capabilities).toEqual({
      chat: { registryId: 'kimi' },
      webSearch: { registryId: 'kimi' },
      webFetch: { registryId: 'kimi', baseUrl: undefined },
    });
  });

  it('offers Firecrawl search and fetch as one shared-account preset', () => {
    expect(PROVIDER_PRESETS.filter((preset) => preset.id === 'firecrawl')).toHaveLength(1);
    expect(getProviderPreset('firecrawl')).toMatchObject({
      kind: 'single',
      capabilities: {
        webSearch: { registryId: 'firecrawl' },
        webFetch: { registryId: 'firecrawl' },
      },
    });
    expect(Object.keys(getProviderPreset('firecrawl')!.capabilities).sort()).toEqual([
      'webFetch',
      'webSearch',
    ]);
  });

  it('offers Jina AI search and fetch as one shared-account preset', () => {
    expect(PROVIDER_PRESETS.filter((preset) => preset.id === 'jina')).toHaveLength(1);
    expect(getProviderPreset('jina')).toMatchObject({
      kind: 'single',
      capabilities: {
        webSearch: { registryId: 'jina' },
        webFetch: { registryId: 'jina' },
      },
    });
    expect(Object.keys(getProviderPreset('jina')!.capabilities).sort()).toEqual([
      'webFetch',
      'webSearch',
    ]);
  });

  it('offers the services of an account plan through the plan only', () => {
    const ids = PROVIDER_PRESETS.map((preset) => preset.id).filter((id) => id.includes('olive'));
    expect(ids).toEqual([tokenPlanPresetId('olive')]);
    expect(getProviderPreset('olive')!.recommended).toMatchObject({
      webSearch: 'olive',
      webFetch: 'olive',
    });
    expect(isAccountPlanPreset(tokenPlanPresetId('olive'))).toBe(true);
    expect(isAccountPlanPreset(tokenPlanPresetId('tokendance'))).toBe(false);
  });

  it('carries plan recommendations onto slots', () => {
    const tokendance = getProviderPreset('tokendance')!;
    expect(tokendance.recommended).toMatchObject({
      llm: 'cogevol-base',
      'course.content.slide': 'cogevol-slide-0828',
      'course.content.interactive': 'cogevol-interactive-0828',
      // Web search has no models: the plan's search serves it by itself.
      webSearch: 'bocha',
    });
    expect(getProviderPreset('minimax')!.recommended).toMatchObject({ webSearch: 'minimax' });
    for (const preset of PROVIDER_PRESETS) {
      for (const [slot, model] of Object.entries(preset.recommended ?? {})) {
        expect(isSlotId(slot), `${preset.id} → ${slot}`).toBe(true);
        const capability = getSlot(slot as SlotId).capability;
        const models = preset.capabilities[capability]?.models;
        if (models) expect(models, `${preset.id} → ${slot}`).toContain(model);
      }
    }
  });

  it('offers a short list of current models per vendor and keeps older ids callable', () => {
    const offered = (id: string) =>
      presetModels(getProviderPreset(id)!, 'chat').map((model) => model.id);
    expect(offered('openai')).toEqual([
      'gpt-6.2-sol',
      'gpt-6.3-astra',
      'gpt-6.1-terra',
      'gpt-6-luna',
    ]);
    expect(offered('anthropic')).toEqual([
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
      'claude-fable-5-2',
    ]);
    for (const id of [
      'openai',
      'anthropic',
      'google',
      'glm',
      'qwen',
      'deepseek',
      'kimi',
      'minimax',
      'doubao',
    ]) {
      expect(offered(id).length, id).toBeGreaterThanOrEqual(2);
      expect(offered(id).length, id).toBeLessThanOrEqual(4);
      for (const model of presetModels(getProviderPreset(id)!, 'chat')) {
        expect(model.name, model.id).not.toBe(model.id);
        expect(model.capabilities?.thinking, model.id).toBeDefined();
      }
    }
    // Out of the list, but still a known model for a configuration that names it.
    expect(offered('anthropic')).not.toContain('claude-opus-5');
    expect(presetModel(getProviderPreset('anthropic')!, 'chat', 'claude-opus-5')).toMatchObject({
      name: 'Claude Opus 5',
      contextWindow: 1_000_000,
    });
  });

  it('offers Ark migration targets with thinking metadata at the plan endpoint', () => {
    const preset = getProviderPreset('volcengine-ark')!;
    expect(preset.capabilities.chat?.baseUrl).toBe('https://ark.cn-beijing.volces.com/api/plan/v3');
    const models = presetModels(preset, 'chat');
    for (const id of ['doubao-seed-2.1-lite', 'deepseek-v4.1-flash', 'glm-5.4', 'kimi-k3.1-pro']) {
      const model = models.find((entry) => entry.id === id);
      expect(model, id).toBeDefined();
      expect(model?.capabilities?.thinking?.defaultMode, id).toBe('enabled');
    }
    for (const id of ['glm-5.4', 'kimi-k3.1-pro']) {
      expect(models.find((entry) => entry.id === id)?.capabilities?.thinking?.toggleable, id).toBe(
        false,
      );
    }
    expect(preset.capabilities.chat?.models).not.toContain('glm-5.2');
    expect(preset.recommended?.llm).toBe('doubao-seed-2.1-pro');
  });
});

it('preserves the Coding Plan endpoint for web fetch', () => {
  expect(getProviderPreset('kimi-coding-plan')?.capabilities.webFetch).toEqual({
    registryId: 'kimi',
    baseUrl: 'https://api.kimi.com/coding/v1',
  });
});

it('lets any token plan declare a fetch provider and endpoint', () => {
  expect(MODALITY_ORDER).toContain('webFetch');
  const preset = tokenPlanToPreset({
    id: 'fetch-plan',
    name: 'Fetch Plan',
    category: 'token_plan',
    modalities: { webFetch: { providerId: 'kimi', baseUrl: 'https://api.kimi.ai/coding/v1' } },
  });
  expect(preset.capabilities).toEqual({
    webFetch: { registryId: 'kimi', baseUrl: 'https://api.kimi.ai/coding/v1' },
  });
  expect(preset.recommended).toEqual({ webFetch: 'kimi' });
  expect(getProviderPreset('kimi-coding-plan')?.recommended).toMatchObject({
    webFetch: 'kimi',
    webSearch: 'kimi',
  });
  expect(getProviderPreset('kimi')?.recommended).not.toHaveProperty('webFetch');
});

it('shares one DeepSeek account across chat, search and fetch without recommending tool assignments', () => {
  expect(getProviderPreset('deepseek')?.capabilities).toEqual({
    chat: { registryId: 'deepseek' },
    webSearch: { registryId: 'deepseek' },
    webFetch: { registryId: 'deepseek', baseUrl: undefined },
  });
  expect(getProviderPreset('deepseek')?.recommended).toBeUndefined();
});

it('turns the DeepSeek plan into its own preset beside the personal DeepSeek account', () => {
  expect(getProviderPreset('deepseek')?.kind).toBe('single');
  const preset = getProviderPreset('deepseek-token-plan')!;
  expect(preset.kind).toBe('token-plan');
  expect(preset.capabilities).toEqual({
    chat: {
      registryId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-flash', 'deepseek-v4-pro'],
      defaultModel: 'deepseek-flash',
    },
    tts: { registryId: 'deepseek-tts', baseUrl: 'https://api.deepseek.com/v1' },
    asr: { registryId: 'deepseek-asr', baseUrl: 'https://api.deepseek.com/v1' },
    document: { registryId: 'deepseek-ocr', baseUrl: 'https://api.deepseek.com/v1' },
    webSearch: { registryId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' },
    webFetch: { registryId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' },
  });
  // The speech and OCR tools have no model parameter: provider-only assignments.
  expect(preset.recommended).toEqual({
    llm: 'deepseek-flash',
    tts: 'deepseek-tts',
    asr: 'deepseek-asr',
    document: 'deepseek-ocr',
    webSearch: 'deepseek',
    webFetch: 'deepseek',
  });
  expect(TOKEN_PLAN_PRESETS.at(-1)?.id).toBe('deepseek');
});

it('seeds the DeepSeek plan models with the registry metadata', () => {
  const models = presetModels(getProviderPreset('deepseek-token-plan')!, 'chat');
  expect(models.map((model) => model.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
  const flash = models[0];
  expect(flash.name).toBe('DeepSeek Flash');
  expect(flash.contextWindow).toBe(1048576);
  expect(flash.capabilities).toMatchObject({ tools: true, vision: true });
  expect(flash.capabilities?.thinking?.toggleable).toBe(true);
  expect(models[1].capabilities).toMatchObject({ tools: true, vision: false });
});

it.each([
  ['xiaomi-token-plan', 'https://token-plan-cn.xiaomimimo.com/v1'],
  ['xiaomi-intl', 'https://token-plan-sgp.xiaomimimo.com/v1'],
])('serves chat, TTS and ASR of %s from its own cluster', (id, baseUrl) => {
  const preset = getProviderPreset(id)!;
  expect(preset.kind).toBe('token-plan');
  expect(preset.capabilities).toEqual({
    chat: {
      registryId: 'xiaomi',
      baseUrl,
      models: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
      defaultModel: 'mimo-v2.6-pro',
    },
    tts: {
      registryId: 'xiaomi-tts',
      baseUrl,
      models: ['mimo-v2.5-tts'],
      defaultModel: 'mimo-v2.5-tts',
    },
    asr: {
      registryId: 'xiaomi-asr',
      baseUrl,
      models: ['mimo-v2.5-asr'],
      defaultModel: 'mimo-v2.5-asr',
    },
  });
  expect(preset.recommended).toEqual({
    llm: 'mimo-v2.6-pro',
    tts: 'mimo-v2.5-tts',
    asr: 'mimo-v2.5-asr',
  });
  const ultraspeed = presetModels(preset, 'chat')[2];
  expect(ultraspeed).toMatchObject({
    name: 'MiMo V2.6 Pro UltraSpeed',
    capabilities: { tools: true, vision: true, thinking: { toggleable: true } },
  });
});

it('keeps the pay-as-you-go Xiaomi preset and its model list', () => {
  const preset = getProviderPreset('xiaomi')!;
  expect(preset).toMatchObject({
    kind: 'single',
    capabilities: { chat: { registryId: 'xiaomi' } },
  });
  expect(presetModels(preset, 'chat').map((model) => model.id)).not.toContain(
    'mimo-v2.6-pro-ultraspeed',
  );
});

describe('token plan regions', () => {
  const idsIn = (region: 'domestic' | 'international') =>
    TOKEN_PLAN_PRESETS.filter((plan) => tokenPlanInRegion(plan, region)).map((plan) => plan.id);
  const hosts = (id: string) =>
    new Set(
      Object.values(TOKEN_PLAN_PRESETS.find((plan) => plan.id === id)!.modalities).map(
        (target) => new URL(target!.baseUrl).hostname,
      ),
    );

  it('lists only the plans for international keys on the international side', () => {
    expect(idsIn('international')).toEqual([
      'minimax-intl',
      'xiaomi-intl',
      'kimi-intl',
      'deepseek',
    ]);
    expect(idsIn('domestic')).toEqual([
      'olive',
      'tokendance',
      'minimax',
      'volcengine-ark',
      'xiaomi',
      'kimi',
      'deepseek',
    ]);
  });

  it('serves every capability of an international plan from the international site', () => {
    expect([...hosts('minimax-intl')]).toEqual(['api.minimax.io']);
    expect([...hosts('kimi-intl')]).toEqual(['api.kimi.ai']);
    expect([...hosts('xiaomi-intl')]).toEqual(['token-plan-sgp.xiaomimimo.com']);
    expect([...hosts('minimax')]).toEqual(['api.minimaxi.com']);
    expect([...hosts('kimi')]).toEqual(['api.kimi.com']);
    expect([...hosts('xiaomi')]).toEqual(['token-plan-cn.xiaomimimo.com']);
  });

  it('keeps the domestic capabilities on the international plans', () => {
    const modalities = (id: string) =>
      Object.keys(TOKEN_PLAN_PRESETS.find((plan) => plan.id === id)!.modalities);
    expect(modalities('minimax-intl')).toEqual(modalities('minimax'));
    expect(modalities('kimi-intl')).toEqual(modalities('kimi'));
    expect(modalities('xiaomi-intl')).toEqual(modalities('xiaomi'));
  });

  it('offers international MiniMax only the models the international site serves', () => {
    const preset = getProviderPreset('minimax-intl')!;
    expect(preset.kind).toBe('token-plan');
    expect(presetModels(preset, 'chat').map((model) => model.id)).toEqual([
      'MiniMax-M4',
      'MiniMax-M3.1-Flash',
      'DeepSeek-Flash',
    ]);
    expect(TOKEN_PLAN_PRESETS.find((plan) => plan.id === 'minimax-intl')?.apiKeyPlaceholder).toBe(
      'sk-cp-...',
    );
  });
});
