import { beforeEach, describe, expect, it, vi } from 'vitest';

const openAiMock = vi.hoisted(() => ({
  chat: vi.fn((modelId: string) => ({ endpoint: 'chat', modelId })),
  createOpenAI: vi.fn(),
}));

vi.mock('@ai-sdk/openai', () => ({
  createOpenAI: openAiMock.createOpenAI,
}));

vi.mock('@ai-sdk/azure', () => ({
  createAzure: vi.fn(),
}));

vi.mock('@ai-sdk/anthropic', () => ({
  createAnthropic: vi.fn(),
}));

vi.mock('@ai-sdk/google', () => ({
  createGoogleGenerativeAI: vi.fn(),
}));

vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>();
  return {
    ...actual,
    wrapLanguageModel: vi.fn(({ model }) => model),
    extractReasoningMiddleware: vi.fn(() => ({})),
  };
});

import { getModel, getModelInfo, getProvider } from '@/lib/ai/providers';
import { getCatalogThinkingCapability } from '@/lib/ai/model-metadata';

const EXPECTED_BEATAPI_MODEL_IDS = [
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6-luna',
  'gemini-4-neon',
  'gemini-3.8-flash',
  'deepseek-v4-pro-0813',
  'deepseek-v4.1-flash',
  'qwen4-max',
  'minimax-m4',
] as const;

describe('BeatAPI provider', () => {
  beforeEach(() => {
    openAiMock.chat.mockClear();
    openAiMock.createOpenAI.mockReset();
    openAiMock.createOpenAI.mockReturnValue({
      chat: openAiMock.chat,
      responses: vi.fn(),
    });
  });

  it('registers BeatAPI as an OpenAI-compatible built-in provider', () => {
    expect(getProvider('beatapi')).toMatchObject({
      id: 'beatapi',
      name: 'BeatAPI',
      type: 'openai',
      defaultBaseUrl: 'https://api.beatapi.io/v1',
      supportsModelDiscovery: true,
      requiresApiKey: true,
    });
  });

  it('includes the verified BeatAPI model catalog entries', () => {
    const provider = getProvider('beatapi');
    expect(provider?.models.map((model) => model.id)).toEqual(EXPECTED_BEATAPI_MODEL_IDS);

    expect(getModelInfo('beatapi', 'claude-opus-5-6')).toMatchObject({
      id: 'claude-opus-5-6',
      name: 'Claude Opus 5.6',
      contextWindow: 1000000,
      outputWindow: 128000,
      capabilities: { streaming: true, tools: true, vision: true },
    });
    expect(getModelInfo('beatapi', 'gpt-6.2-sol')).toMatchObject({
      id: 'gpt-6.2-sol',
      name: 'GPT-6.2 Sol',
      contextWindow: 1050000,
      outputWindow: 128000,
      capabilities: { streaming: true, tools: true, vision: true },
    });
    expect(getModelInfo('beatapi', 'deepseek-v4-pro-0813')).toMatchObject({
      id: 'deepseek-v4-pro-0813',
      name: 'DeepSeek V4 Pro',
      contextWindow: 1000000,
      outputWindow: 128000,
      capabilities: { streaming: true, tools: true, vision: false },
    });
    expect(getModelInfo('beatapi', 'deepseek-v4.1-flash')).toMatchObject({
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      contextWindow: 1000000,
      outputWindow: 384000,
      capabilities: { streaming: true, tools: true, vision: true },
    });
  });

  it('creates BeatAPI models with the BeatAPI base URL over Chat Completions', () => {
    const { model } = getModel({
      providerId: 'beatapi',
      modelId: 'gpt-6.2-sol',
      apiKey: 'sk-beatapi-test',
    });

    expect(openAiMock.createOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'sk-beatapi-test',
        baseURL: 'https://api.beatapi.io/v1',
      }),
    );
    expect(openAiMock.chat).toHaveBeenCalledWith('gpt-6.2-sol');
    expect(model).toEqual({ endpoint: 'chat', modelId: 'gpt-6.2-sol' });
  });

  it('respects a custom BeatAPI base URL override', () => {
    getModel({
      providerId: 'beatapi',
      modelId: 'claude-sonnet-5-6',
      apiKey: 'sk-beatapi-test',
      baseUrl: 'https://proxy.example.com/v1',
    });

    expect(openAiMock.createOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'sk-beatapi-test',
        baseURL: 'https://proxy.example.com/v1',
      }),
    );
    expect(openAiMock.chat).toHaveBeenCalledWith('claude-sonnet-5-6');
  });

  it('leaves BeatAPI model thinking capabilities unconfigured until verified', () => {
    for (const modelId of EXPECTED_BEATAPI_MODEL_IDS) {
      expect(getCatalogThinkingCapability('beatapi', modelId)).toBeUndefined();
    }
  });
});
