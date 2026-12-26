import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openAiMock = vi.hoisted(() => ({
  chat: vi.fn((modelId: string) => ({ endpoint: 'chat', modelId })),
  responses: vi.fn((modelId: string) => ({ endpoint: 'responses', modelId })),
  createOpenAI: vi.fn(),
}));

const azureMock = vi.hoisted(() => ({
  model: vi.fn((deploymentId: string) => ({ endpoint: 'azure-responses', deploymentId })),
  createAzure: vi.fn(),
}));

vi.mock('@ai-sdk/openai', () => ({
  createOpenAI: openAiMock.createOpenAI,
}));

vi.mock('@ai-sdk/azure', () => ({
  createAzure: azureMock.createAzure,
}));

import { getModel, getModelInfo, getProvider, LLM_FETCH_TIMEOUT_MS } from '@/lib/ai/providers';
import { normalizeAzureBaseUrl } from '@/lib/ai/azure';
import type { ProviderId } from '@/lib/types/provider';

async function captureInjectedRequestBody(
  providerId: ProviderId,
  modelId: string,
  thinkingConfig?: Record<string, unknown>,
  baseUrl?: string,
  request: { providerType?: 'openai'; messages?: Array<Record<string, unknown>> } = {},
) {
  const originalFetch = globalThis.fetch;
  const globalRecord = globalThis as Record<string, unknown>;
  const originalThinkingContext = globalRecord.__thinkingContext;
  const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  try {
    globalThis.fetch = fetchMock as typeof fetch;
    globalRecord.__thinkingContext = {
      getStore: () => thinkingConfig,
    };

    getModel({
      providerId,
      modelId,
      apiKey: 'sk-test',
      baseUrl,
      providerType: request.providerType,
    });

    const lastCall = openAiMock.createOpenAI.mock.calls.at(-1);
    const options = lastCall?.[0] as { fetch?: typeof fetch } | undefined;

    await options?.fetch?.('https://example.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: modelId,
        messages: request.messages ?? [{ role: 'user', content: 'hi' }],
      }),
    });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    return JSON.parse(init.body as string);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalThinkingContext === undefined) {
      delete globalRecord.__thinkingContext;
    } else {
      globalRecord.__thinkingContext = originalThinkingContext;
    }
  }
}

describe('OpenAI provider defaults', () => {
  beforeEach(() => {
    vi.stubEnv('OPENAI_COMPAT_USE_STREAMING_CHAT', 'false');
    openAiMock.chat.mockClear();
    openAiMock.responses.mockClear();
    openAiMock.createOpenAI.mockReset();
    openAiMock.createOpenAI.mockReturnValue({
      chat: openAiMock.chat,
      responses: openAiMock.responses,
    });
    azureMock.model.mockClear();
    azureMock.createAzure.mockReset();
    azureMock.createAzure.mockReturnValue(azureMock.model);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['gpt-5.6', 'GPT-5.6 Sol'],
    ['gpt-5.6-terra', 'GPT-5.6 Terra'],
    ['gpt-5.6-luna', 'GPT-5.6 Luna'],
  ])('includes %s as a built-in OpenAI model', (modelId, name) => {
    expect(getModelInfo('openai', modelId)).toMatchObject({
      id: modelId,
      name,
      contextWindow: 1050000,
      outputWindow: 128000,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
        thinking: {
          control: 'effort',
          requestAdapter: 'openai',
          effortValues: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'medium',
          toggleable: true,
          budgetAdjustable: true,
          defaultEnabled: true,
        },
      },
    });
  });

  it.each(['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])(
    'routes %s through the OpenAI Responses API',
    (modelId) => {
      const { model, modelInfo } = getModel({
        providerId: 'openai',
        modelId,
        apiKey: 'sk-test',
      });

      expect(openAiMock.responses).toHaveBeenCalledWith(modelId);
      expect(openAiMock.chat).not.toHaveBeenCalled();
      expect(model).toEqual({ endpoint: 'responses', modelId });
      expect(modelInfo).toBe(getModelInfo('openai', modelId));
    },
  );

  it('resolves GPT-5.6 Sol model info through the canonical built-in entry', () => {
    expect(getModelInfo('openai', 'gpt-5.6-sol')).toBe(getModelInfo('openai', 'gpt-5.6'));
  });

  it('includes GPT-5.5 as a built-in OpenAI model', () => {
    expect(getModelInfo('openai', 'gpt-5.5')).toMatchObject({
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      contextWindow: 1050000,
      outputWindow: 128000,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
        thinking: {
          toggleable: false,
          budgetAdjustable: true,
          defaultEnabled: true,
        },
      },
    });
  });

  it('routes GPT-5.5 through the OpenAI Responses API', () => {
    const { model } = getModel({
      providerId: 'openai',
      modelId: 'gpt-5.5',
      apiKey: 'sk-test',
    });

    expect(openAiMock.responses).toHaveBeenCalledWith('gpt-5.5');
    expect(openAiMock.chat).not.toHaveBeenCalled();
    expect(model).toEqual({ endpoint: 'responses', modelId: 'gpt-5.5' });
  });

  it('keeps the Responses API for a custom OpenAI base URL by default', () => {
    getModel({
      providerId: 'openai',
      modelId: 'gpt-5.6-sol',
      apiKey: 'sk-test',
      baseUrl: 'https://relay.example/v1',
    });

    const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
      | { fetch?: typeof fetch }
      | undefined;
    // Native transports always install the shared transport now (it carries
    // the extended-timeout dispatcher); "no compat" is proven by the dialect
    // assertions below.
    expect(options?.fetch).toBeTypeOf('function');
    expect(openAiMock.responses).toHaveBeenCalledWith('gpt-5.6-sol');
    expect(openAiMock.chat).not.toHaveBeenCalled();
  });

  it('routes a custom OpenAI base URL through Chat Completions when compatibility is enabled', () => {
    vi.stubEnv('OPENAI_COMPAT_USE_STREAMING_CHAT', 'true');

    getModel({
      providerId: 'openai',
      modelId: 'gpt-5.6-sol',
      apiKey: 'sk-test',
      baseUrl: 'https://relay.example/v1',
    });

    const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
      | { fetch?: typeof fetch }
      | undefined;
    expect(options?.fetch).toBeTypeOf('function');
    expect(openAiMock.chat).toHaveBeenCalledWith('gpt-5.6-sol');
    expect(openAiMock.responses).not.toHaveBeenCalled();
  });

  it.each([
    'https://api.openai.com/v1/',
    ' https://API.openai.com/v1 ',
    'https://api.openai.com/v1?api-version=latest',
  ])('does not enable compatibility for the official OpenAI base URL: %s', (baseUrl) => {
    vi.stubEnv('OPENAI_COMPAT_USE_STREAMING_CHAT', 'true');

    getModel({
      providerId: 'openai',
      modelId: 'gpt-5.6-sol',
      apiKey: 'sk-test',
      baseUrl,
    });

    const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
      | { fetch?: typeof fetch }
      | undefined;
    // See above: the shared transport is always installed; the dialect
    // assertions prove the compat path was not taken.
    expect(options?.fetch).toBeTypeOf('function');
    expect(openAiMock.responses).toHaveBeenCalledWith('gpt-5.6-sol');
    expect(openAiMock.chat).not.toHaveBeenCalled();
  });

  it('buffers custom OpenAI Chat streams for non-streaming SDK calls', async () => {
    vi.stubEnv('OPENAI_COMPAT_USE_STREAMING_CHAT', 'true');
    const originalFetch = globalThis.fetch;
    const chunks = [
      {
        id: 'chatcmpl_test',
        object: 'chat.completion.chunk',
        created: 123,
        model: 'gpt-5.6-sol',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content: '{"elements":',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_test',
                  type: 'function',
                  function: { name: 'buildSlide', arguments: '{"title":' },
                },
              ],
            },
          },
        ],
      },
      {
        id: 'chatcmpl_test',
        object: 'chat.completion.chunk',
        created: 123,
        model: 'gpt-5.6-sol',
        choices: [
          {
            index: 0,
            delta: {
              content: '[]}',
              tool_calls: [
                {
                  index: 0,
                  function: { name: 'buildSlide', arguments: '"Demo"}' },
                },
              ],
            },
            finish_reason: 'stop',
          },
          {
            index: 1,
            delta: { content: 'ignored secondary choice' },
            finish_reason: 'length',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      },
    ];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
      return new Response(body, {
        status: 200,
        // Some relays send SSE data with this incorrect content type.
        headers: { 'content-type': 'application/json', 'content-length': '1' },
      });
    });

    try {
      globalThis.fetch = fetchMock as typeof fetch;
      getModel({
        providerId: 'openai',
        modelId: 'gpt-5.6-sol',
        apiKey: 'sk-test',
        baseUrl: 'https://relay.example/v1',
      });

      const lastCall = openAiMock.createOpenAI.mock.calls.at(-1);
      const options = lastCall?.[0] as { fetch?: typeof fetch } | undefined;
      const response = await options?.fetch?.('https://relay.example/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'gpt-5.6-sol',
          messages: [],
          stream: false,
          stream_options: { include_usage: false, relay_option: 'preserve' },
        }),
      });
      const request = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
      const body = await response?.json();

      expect(request).toMatchObject({
        stream: true,
        stream_options: { include_usage: true, relay_option: 'preserve' },
      });
      expect(body.choices[0]).toMatchObject({
        message: {
          role: 'assistant',
          content: '{"elements":[]}',
          tool_calls: [
            {
              id: 'call_test',
              type: 'function',
              function: { name: 'buildSlide', arguments: '{"title":"Demo"}' },
            },
          ],
        },
        finish_reason: 'stop',
      });
      expect(body.usage.total_tokens).toBe(12);
      expect(response?.headers.get('content-type')).toBe('application/json');
      expect(response?.headers.get('content-length')).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('buffers SSE after preamble fields and preserves a missing finish reason', async () => {
    vi.stubEnv('OPENAI_COMPAT_USE_STREAMING_CHAT', 'true');
    const originalFetch = globalThis.fetch;
    const chunk = {
      id: 'chatcmpl_preamble',
      object: 'chat.completion.chunk',
      created: 123,
      model: 'gpt-5.6-sol',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }],
    };
    const fetchMock = vi.fn(async () => {
      const body = `: ping\n\nevent: message\ndata: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      globalThis.fetch = fetchMock as typeof fetch;
      getModel({
        providerId: 'openai',
        modelId: 'gpt-5.6-sol',
        apiKey: 'sk-test',
        baseUrl: 'https://relay.example/v1',
      });

      const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
        | { fetch?: typeof fetch }
        | undefined;
      const response = await options?.fetch?.('https://relay.example/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'gpt-5.6-sol', messages: [], stream: false }),
      });
      const body = await response?.json();

      expect(body.choices[0]).toMatchObject({
        message: { role: 'assistant', content: 'ok' },
        finish_reason: null,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('creates an Azure OpenAI model using the deployment name', () => {
    const { model } = getModel({
      providerId: 'azure',
      modelId: 'course-generation',
      apiKey: 'azure-key',
      baseUrl: 'https://test-resource.openai.azure.com/openai',
    });

    expect(getProvider('azure')).toMatchObject({
      type: 'azure',
      supportsModelDiscovery: false,
    });
    expect(azureMock.createAzure).toHaveBeenCalledWith({
      apiKey: 'azure-key',
      baseURL: 'https://test-resource.openai.azure.com/openai',
      fetch: expect.any(Function),
    });
    expect(azureMock.model).toHaveBeenCalledWith('course-generation');
    expect(model).toEqual({
      endpoint: 'azure-responses',
      deploymentId: 'course-generation',
    });
  });

  it('normalizes full Azure inference endpoints before creating the provider', () => {
    getModel({
      providerId: 'azure',
      modelId: 'course-generation',
      apiKey: 'azure-key',
      baseUrl: 'https://fast-ai-resource.services.ai.azure.com/openai/v1/chat/completions',
    });

    expect(azureMock.createAzure).toHaveBeenCalledWith({
      apiKey: 'azure-key',
      baseURL: 'https://fast-ai-resource.services.ai.azure.com/openai/v1',
      fetch: expect.any(Function),
    });
  });

  it('normalizes classic Azure OpenAI resource endpoints', () => {
    expect(normalizeAzureBaseUrl('https://example.openai.azure.com')).toBe(
      'https://example.openai.azure.com/openai',
    );
    expect(
      normalizeAzureBaseUrl(
        'https://example.openai.azure.com/openai/v1/chat/completions?api-version=v1',
      ),
    ).toBe('https://example.openai.azure.com/openai');
    expect(
      normalizeAzureBaseUrl(
        'https://example.openai.azure.com/openai/deployments/course-generation/chat/completions?api-version=2024-10-21',
      ),
    ).toBe('https://example.openai.azure.com/openai');
  });

  it('includes latest official GLM and Kimi models', () => {
    expect(getModelInfo('glm', 'glm-5.4')).toMatchObject({
      id: 'glm-5.4',
      name: 'GLM-5.4',
      contextWindow: 1000000,
      outputWindow: 128000,
      capabilities: { streaming: true, tools: true, vision: true },
    });
    expect(getModelInfo('glm', 'glm-5.3')).toMatchObject({
      id: 'glm-5.3',
      name: 'GLM-5.3',
      contextWindow: 1000000,
      outputWindow: 128000,
      capabilities: {
        streaming: true,
        tools: true,
        vision: false,
      },
    });
    expect(getModelInfo('glm', 'glm-5.3-flash')).toMatchObject({
      id: 'glm-5.3-flash',
      name: 'GLM-5.3-Flash',
      contextWindow: 1000000,
      outputWindow: 128000,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
      },
    });
    expect(getModelInfo('glm', 'glm-5.2')).toMatchObject({
      id: 'glm-5.2',
      name: 'GLM-5.2',
      contextWindow: 1000000,
      outputWindow: 128000,
      capabilities: {
        streaming: true,
        tools: true,
        vision: false,
      },
    });
    expect(getModelInfo('kimi', 'kimi-k2.7-code')).toMatchObject({
      id: 'kimi-k2.7-code',
      name: 'Kimi K2.7 Code',
      contextWindow: 256000,
      outputWindow: 32768,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
      },
    });
    expect(getModelInfo('kimi', 'kimi-k2.7-code-highspeed')).toMatchObject({
      id: 'kimi-k2.7-code-highspeed',
      name: 'Kimi K2.7 Code HighSpeed',
      contextWindow: 256000,
      outputWindow: 32768,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
      },
    });
    expect(getModelInfo('kimi', 'kimi-k3')).toMatchObject({
      id: 'kimi-k3',
      name: 'Kimi K3',
      contextWindow: 1048576,
      outputWindow: 131072,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
      },
    });
  });

  it('includes latest official Doubao Seed chat models', () => {
    expect(getModelInfo('doubao', 'doubao-seed-2-1-pro-260628')).toMatchObject({
      id: 'doubao-seed-2-1-pro-260628',
      name: 'Doubao Seed 2.1 Pro',
      contextWindow: 256000,
      outputWindow: 32768,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
      },
    });
    expect(getModelInfo('doubao', 'doubao-seed-2-1-turbo-260628')).toMatchObject({
      id: 'doubao-seed-2-1-turbo-260628',
      name: 'Doubao Seed 2.1 Turbo',
      contextWindow: 256000,
      outputWindow: 32768,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
      },
    });
    expect(getModelInfo('doubao', 'doubao-seed-evolving')).toMatchObject({
      id: 'doubao-seed-evolving',
      name: 'Doubao Seed Evolving',
      contextWindow: 256000,
      outputWindow: 32768,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
      },
    });
    expect(getModelInfo('doubao', 'doubao-seed-character-260628')).toMatchObject({
      id: 'doubao-seed-character-260628',
      name: 'Doubao Seed Character',
      contextWindow: 256000,
      outputWindow: 32768,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
      },
    });
  });

  it('includes latest official Grok models with explicit output limits', () => {
    expect(getProvider('grok')?.models[0]?.id).toBe('grok-4.6');
    expect(getModelInfo('grok', 'grok-4.6')).toMatchObject({
      id: 'grok-4.6',
      name: 'Grok 4.6',
      contextWindow: 500000,
      outputWindow: 500000,
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
      },
    });
    expect(getModelInfo('grok', 'grok-4.5')).toMatchObject({
      id: 'grok-4.5',
      contextWindow: 500000,
      outputWindow: 500000,
    });
    expect(getModelInfo('grok', 'grok-4.3')).toMatchObject({
      id: 'grok-4.3',
      contextWindow: 1000000,
      outputWindow: 30000,
    });
    expect(getModelInfo('grok', 'grok-build-0.1')).toMatchObject({
      id: 'grok-build-0.1',
      contextWindow: 256000,
      outputWindow: 256000,
    });
  });

  it.each([
    ['deepseek', 'deepseek-chat', { mode: 'disabled' }, { thinking: { type: 'disabled' } }],
    [
      'deepseek',
      'deepseek-chat',
      { mode: 'disabled', effort: 'low' },
      { thinking: { type: 'disabled' } },
    ],
    ['kimi', 'kimi-k3', { mode: 'enabled', effort: 'high' }, { reasoning_effort: 'high' }],
    ['grok', 'grok-4.6', { mode: 'enabled', effort: 'xhigh' }, { reasoning_effort: 'xhigh' }],
    ['grok', 'grok-4.5', { mode: 'enabled', effort: 'medium' }, { reasoning_effort: 'medium' }],
    ['grok', 'grok-4.3', { mode: 'disabled', effort: 'none' }, { reasoning_effort: 'none' }],
    ['kimi', 'kimi-k2.6', { mode: 'disabled' }, { thinking: { type: 'disabled' } }],
    ['glm', 'glm-5.1', { mode: 'enabled' }, { thinking: { type: 'enabled' } }],
    [
      'glm',
      'glm-5.2',
      { mode: 'enabled', effort: 'minimal' },
      { thinking: { type: 'enabled' }, reasoning_effort: 'minimal' },
    ],
    [
      'glm',
      'glm-5.2',
      { mode: 'enabled', effort: 'xhigh' },
      { thinking: { type: 'enabled' }, reasoning_effort: 'xhigh' },
    ],
    ['glm', 'glm-5.2', { mode: 'disabled' }, { thinking: { type: 'disabled' } }],
    [
      'glm',
      'glm-5.4',
      { mode: 'enabled', effort: 'max' },
      { thinking: { type: 'enabled' }, reasoning_effort: 'max' },
    ],
    [
      'glm',
      'glm-5.4',
      { mode: 'disabled' },
      { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
    ],
    [
      'glm',
      'glm-5.3',
      { mode: 'enabled', effort: 'low' },
      { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
    ],
    // GLM-5.3 always thinks; a "disabled" request degrades to the lightest
    // effort instead of the API-rejected thinking {type: 'disabled'}.
    [
      'glm',
      'glm-5.3',
      { mode: 'disabled' },
      { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
    ],
    [
      'glm',
      'glm-5.3-flash',
      { mode: 'disabled' },
      { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
    ],
    ['xiaomi', 'mimo-v2.5', { mode: 'disabled' }, { thinking: { type: 'disabled' } }],
    [
      'deepseek',
      'deepseek-v4-pro',
      { mode: 'enabled', effort: 'max' },
      { thinking: { type: 'enabled' }, reasoning_effort: 'max' },
    ],
    [
      'qwen',
      'qwen3.6-plus',
      { mode: 'enabled', budgetTokens: 4096 },
      { enable_thinking: true, thinking_budget: 4096 },
    ],
    [
      'siliconflow',
      'deepseek-ai/DeepSeek-R1',
      { mode: 'enabled', budgetTokens: 2048 },
      { thinking_budget: 2048 },
    ],
    [
      'doubao',
      'doubao-seed-2-0-pro-260215',
      { mode: 'enabled', effort: 'high' },
      { reasoning_effort: 'high' },
    ],
    [
      'doubao',
      'doubao-seed-2-1-pro-260628',
      { mode: 'enabled', effort: 'high' },
      { reasoning_effort: 'high' },
    ],
    [
      'doubao',
      'doubao-seed-evolving',
      { mode: 'enabled', effort: 'medium' },
      { reasoning_effort: 'medium' },
    ],
    [
      'doubao',
      'doubao-seed-character-260628',
      { mode: 'disabled' },
      { thinking: { type: 'disabled' } },
    ],
    [
      'openrouter',
      'deepseek/deepseek-v4-pro',
      { mode: 'enabled', effort: 'high' },
      { reasoning: { enabled: true, effort: 'high' } },
    ],
    [
      'tencent-hunyuan',
      'hy3',
      { mode: 'enabled', effort: 'high' },
      { chat_template_kwargs: { reasoning_effort: 'high' } },
    ],
    [
      'lemonade',
      'Gemma-4-26B-A4B-it-GGUF',
      { mode: 'enabled', budgetTokens: 4096 },
      { chat_template_kwargs: { enable_thinking: true, thinking_budget: 4096 } },
    ],
  ] as const)(
    'injects %s thinking params into the OpenAI-compatible request body',
    async (providerId, modelId, thinkingConfig, expected) => {
      const body = await captureInjectedRequestBody(providerId, modelId, thinkingConfig);
      expect(body).toMatchObject(expected);
    },
  );

  it('sends the driver route thinking toggle required by the custom OpenAI gateway', async () => {
    const body = await captureInjectedRequestBody(
      'openai',
      'deepseek-v4-flash-vision-exp',
      { enabled: true },
      'https://gateway.example/v1',
    );

    expect(body).toMatchObject({
      chat_template_kwargs: { thinking: true },
    });
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('enable_thinking');
  });

  describe('generic thinking toggle for uncatalogued models', () => {
    const selfHosted = {
      providerId: 'acme-vllm' as ProviderId,
      modelId: 'qwen3-32b-instruct-local',
      baseUrl: 'https://vllm.example/v1',
    };
    const capture = (thinkingConfig?: Record<string, unknown>) =>
      captureInjectedRequestBody(
        selfHosted.providerId,
        selfHosted.modelId,
        thinkingConfig,
        selfHosted.baseUrl,
        { providerType: 'openai' },
      );

    it('sends enable_thinking=false when thinking is explicitly disabled', async () => {
      const body = await capture({ enabled: false });
      expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    });

    it('sends enable_thinking=true with a positive budget when thinking is enabled', async () => {
      const body = await capture({ mode: 'enabled', budgetTokens: 2048 });
      expect(body.chat_template_kwargs).toEqual({ enable_thinking: true, thinking_budget: 2048 });
    });

    it('omits a non-positive budget when thinking is enabled', async () => {
      const body = await capture({ enabled: true, budgetTokens: 0 });
      expect(body.chat_template_kwargs).toEqual({ enable_thinking: true });
    });

    it('leaves the request unchanged when no thinking mode is configured', async () => {
      expect(await capture(undefined)).toEqual({
        model: selfHosted.modelId,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(await capture({ effort: 'high' })).not.toHaveProperty('chat_template_kwargs');
      expect(await capture({ mode: 'auto' })).not.toHaveProperty('chat_template_kwargs');
    });

    it('does not retry the reasoning pass-back when the toggle disables thinking', async () => {
      const originalFetch = globalThis.fetch;
      const globalRecord = globalThis as Record<string, unknown>;
      const originalThinkingContext = globalRecord.__thinkingContext;
      const bodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(init?.body as string));
        return new Response(
          JSON.stringify({
            error: { message: 'The `reasoning_content` in the thinking mode must be passed back.' },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;
      try {
        globalRecord.__thinkingContext = { getStore: () => ({ mode: 'disabled' }) };
        getModel({ ...selfHosted, providerType: 'openai', apiKey: 'sk-test' });
        const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
          | { fetch?: typeof fetch }
          | undefined;
        await options!.fetch!('https://example.test/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: selfHosted.modelId,
            messages: [
              { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function' }] },
            ],
          }),
        });
      } finally {
        globalThis.fetch = originalFetch;
        if (originalThinkingContext === undefined) delete globalRecord.__thinkingContext;
        else globalRecord.__thinkingContext = originalThinkingContext;
      }
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    });

    it('keeps catalogued adapters unchanged', async () => {
      const qwen = await captureInjectedRequestBody('qwen', 'qwen3.6-plus', { mode: 'disabled' });
      expect(qwen).toMatchObject({ enable_thinking: false });
      expect(qwen).not.toHaveProperty('chat_template_kwargs');
    });

    it('sends nothing for catalogued models whose thinking is not controllable', async () => {
      const body = await captureInjectedRequestBody('grok', 'grok-4.20-reasoning', {
        mode: 'disabled',
      });
      expect(body).toEqual({
        model: 'grok-4.20-reasoning',
        messages: [{ role: 'user', content: 'hi' }],
      });
    });
  });

  describe('Kimi Coding reasoning_effort on the OpenAI-compatible transport', () => {
    const kimiCodingUrl = 'https://api.kimi.com/coding/v1';

    it('sends reasoning_effort=low by default for k3.2-flash', async () => {
      const body = await captureInjectedRequestBody(
        'openai',
        'k3.2-flash',
        undefined,
        kimiCodingUrl,
        { providerType: 'openai' },
      );
      expect(body).toMatchObject({ reasoning_effort: 'low' });
      expect(body).not.toHaveProperty('chat_template_kwargs');
      expect(body).not.toHaveProperty('thinking');
    });

    it('forwards slot thinking.effort for Kimi Coding K3 models', async () => {
      for (const [providerId, modelId, effort] of [
        ['openai', 'k3.2-flash', 'medium'],
        ['openai', 'k3.1-pro', 'high'],
        ['kimi', 'k3.2-flash', 'medium'],
      ] as const) {
        const body = await captureInjectedRequestBody(
          providerId,
          modelId,
          { effort },
          kimiCodingUrl,
          { providerType: 'openai' },
        );
        expect(body).toMatchObject({ reasoning_effort: effort });
        expect(body).not.toHaveProperty('chat_template_kwargs');
      }
    });

    it('sends reasoning_effort=low by default for K3 aliases on the Coding endpoint', async () => {
      for (const [providerId, modelId] of [
        ['kimi', 'k3'],
        ['kimi', 'k3-256k'],
        ['openai', 'k3'],
      ] as const) {
        const body = await captureInjectedRequestBody(
          providerId,
          modelId,
          undefined,
          kimiCodingUrl,
          {
            providerType: 'openai',
          },
        );
        expect(body).toMatchObject({ reasoning_effort: 'low' });
        expect(body).not.toHaveProperty('chat_template_kwargs');
      }
    });

    it('sends reasoning_effort=low by default for the international Coding host', async () => {
      const body = await captureInjectedRequestBody(
        'openai',
        'k3.2-flash',
        undefined,
        'https://api.kimi.ai/coding/v1',
        { providerType: 'openai' },
      );
      expect(body).toMatchObject({ reasoning_effort: 'low' });
      expect(body).not.toHaveProperty('chat_template_kwargs');
    });

    it('does not inject a default effort off the Kimi Coding endpoint', async () => {
      const body = await captureInjectedRequestBody(
        'openai',
        'k3.2-flash',
        undefined,
        'https://gateway.example/v1',
        { providerType: 'openai' },
      );
      expect(body).not.toHaveProperty('reasoning_effort');
    });
  });

  it('recovers reasoning_content from a custom OpenAI gateway stream', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => {
      const payload = {
        choices: [{ index: 0, delta: { reasoning_content: 'Inspect the evidence' } }],
      };
      return new Response(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    try {
      globalThis.fetch = fetchMock as typeof fetch;
      getModel({
        providerId: 'openai',
        modelId: 'deepseek-v4-flash-vision-exp',
        apiKey: 'sk-test',
        baseUrl: 'https://gateway.example/v1',
      });
      const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
        | { fetch?: typeof fetch }
        | undefined;
      const response = await options?.fetch?.('https://gateway.example/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ stream: true }),
      });
      const normalized = await response?.text();

      expect(normalized).toContain('<think>Inspect the evidence');
      expect(normalized).not.toContain('reasoning_content');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  describe('reasoning_content pass-back retry on uncatalogued thinking models', () => {
    // The shape a leading skill handle produces: a synthesized assistant
    // tool call (no reasoning) followed by its tool result.
    const skillPreloadMessages = () => [
      { role: 'user', content: '/deep-research topic' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-skill',
            type: 'function',
            function: { name: 'read', arguments: '{"path":"SKILL.md"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call-skill', content: 'skill body' },
      { role: 'assistant', content: 'Earlier plain answer.' },
      { role: 'user', content: 'go on' },
    ];

    const passBackError = () =>
      new Response(
        JSON.stringify({
          error: {
            message: 'The `reasoning_content` in the thinking mode must be passed back to the API.',
            type: 'invalid_request_error',
            code: 'invalid_request_error',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    const success = () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    async function sendThroughCompat(
      target: {
        providerId: ProviderId;
        modelId: string;
        providerType?: 'openai';
        baseUrl?: string;
      },
      responses: Array<() => Response>,
      thinkingConfig?: Record<string, unknown>,
    ) {
      const originalFetch = globalThis.fetch;
      const globalRecord = globalThis as Record<string, unknown>;
      const originalThinkingContext = globalRecord.__thinkingContext;
      const bodies: Array<Record<string, unknown>> = [];
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(init?.body as string));
        const next = responses[bodies.length - 1] ?? responses.at(-1)!;
        return next();
      });
      try {
        globalThis.fetch = fetchMock as typeof fetch;
        globalRecord.__thinkingContext = { getStore: () => thinkingConfig };
        getModel({ ...target, apiKey: 'sk-test' });
        const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
          | { fetch?: typeof fetch }
          | undefined;
        const response = await options!.fetch!('https://example.test/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: target.modelId,
            stream: true,
            messages: skillPreloadMessages(),
          }),
        });
        return { bodies, response };
      } finally {
        globalThis.fetch = originalFetch;
        if (originalThinkingContext === undefined) {
          delete globalRecord.__thinkingContext;
        } else {
          globalRecord.__thinkingContext = originalThinkingContext;
        }
      }
    }

    const customGateway = {
      providerId: 'acme-gateway' as ProviderId,
      providerType: 'openai' as const,
      modelId: 'deepseek-v4-pro',
      baseUrl: 'https://gateway.example/v1',
    };

    function assistants(body: Record<string, unknown>) {
      return (body.messages as Array<Record<string, unknown>>).filter(
        (message) => message.role === 'assistant',
      );
    }

    it('preserves reasoning_content on tool-call turns for Kimi Coding K3 aliases', async () => {
      for (const [providerId, modelId] of [
        ['openai', 'k3.2-flash'],
        ['kimi', 'k3'],
      ] as const) {
        const { bodies, response } = await sendThroughCompat(
          {
            providerId,
            providerType: 'openai',
            modelId,
            baseUrl: 'https://api.kimi.com/coding/v1',
          },
          [success],
        );

        expect(bodies).toHaveLength(1);
        expect(response.status).toBe(200);
        expect(assistants(bodies[0]!).some((m) => m.reasoning_content === '')).toBe(true);
      }
    });

    it('sends the request unchanged when the provider accepts it', async () => {
      const { bodies, response } = await sendThroughCompat(customGateway, [success]);

      expect(bodies).toHaveLength(1);
      expect(response.status).toBe(200);
      for (const message of assistants(bodies[0]!)) {
        expect(message).not.toHaveProperty('reasoning_content');
      }
    });

    it('retries once with an empty reasoning_content on tool-call turns', async () => {
      const { bodies, response } = await sendThroughCompat(customGateway, [passBackError, success]);

      expect(bodies).toHaveLength(2);
      expect(response.status).toBe(200);
      const [toolCallTurn, plainTurn] = assistants(bodies[1]!);
      expect(toolCallTurn).toMatchObject({
        reasoning_content: '',
        tool_calls: [{ id: 'call-skill' }],
      });
      expect(plainTurn).not.toHaveProperty('reasoning_content');
      expect({ ...bodies[1], messages: undefined }).toEqual({ ...bodies[0], messages: undefined });
    });

    it('surfaces the retry error without retrying again', async () => {
      const { bodies, response } = await sendThroughCompat(customGateway, [passBackError]);

      expect(bodies).toHaveLength(2);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('passed back');
    });

    it('does not retry an unrelated 400', async () => {
      const unrelated = () =>
        new Response(
          JSON.stringify({
            error: {
              message: 'Invalid value for messages[1].content',
              type: 'invalid_request_error',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      const { bodies, response } = await sendThroughCompat(customGateway, [unrelated, success]);

      expect(bodies).toHaveLength(1);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('Invalid value');
    });

    it('does not retry when the wire disables thinking', async () => {
      const { bodies, response } = await sendThroughCompat(
        {
          providerId: 'openai',
          modelId: 'deepseek-v4-flash-vision-exp',
          baseUrl: 'https://gateway.example/v1',
        },
        [passBackError, success],
        { enabled: false },
      );

      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ chat_template_kwargs: { thinking: false } });
      expect(response.status).toBe(400);
    });

    it('keeps the catalogued DeepSeek fill and never retries catalogued models', async () => {
      const deepseek = await sendThroughCompat(
        { providerId: 'deepseek', modelId: 'deepseek-v4-pro' },
        [success],
      );
      expect(deepseek.bodies).toHaveLength(1);
      for (const message of assistants(deepseek.bodies[0]!)) {
        expect(message).toMatchObject({ reasoning_content: '' });
      }

      const qwen = await sendThroughCompat({ providerId: 'qwen', modelId: 'qwen3.7-max' }, [
        passBackError,
        success,
      ]);
      expect(qwen.bodies).toHaveLength(1);
      expect(qwen.response.status).toBe(400);
      for (const message of assistants(qwen.bodies[0]!)) {
        expect(message).not.toHaveProperty('reasoning_content');
      }
    });
  });

  it('omits a zero SiliconFlow thinking budget when thinking is disabled', async () => {
    const body = await captureInjectedRequestBody('siliconflow', 'deepseek-ai/DeepSeek-V3.2', {
      mode: 'disabled',
    });

    expect(body).toMatchObject({ enable_thinking: false });
    expect(body).not.toHaveProperty('thinking_budget');
  });

  it('attaches the extended-timeout LLM dispatcher to compat-transport requests', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      globalThis.fetch = fetchMock as typeof fetch;

      getModel({ providerId: 'glm', modelId: 'glm-5.2', apiKey: 'sk-test' });
      const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
        | { fetch?: typeof fetch }
        | undefined;
      expect(options?.fetch).toBeTruthy();

      await options?.fetch?.('https://example.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'glm-5.2',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });

      // A non-streaming completion only receives headers once the whole
      // (possibly 5+ minute thinking) completion exists, so the request must
      // carry a dispatcher whose headers timeout outlives undici's 300 s
      // default — otherwise "Headers Timeout Error" at exactly 5 minutes.
      const init = fetchMock.mock.calls.at(-1)?.[1] as RequestInit & {
        dispatcher?: unknown;
      };
      expect(init?.dispatcher).toBeTruthy();
      expect(LLM_FETCH_TIMEOUT_MS).toBeGreaterThan(300_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('routes native OpenAI requests through the same dispatcher', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      globalThis.fetch = fetchMock as typeof fetch;

      getModel({ providerId: 'openai', modelId: 'gpt-5.3', apiKey: 'sk-test' });
      const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
        | { fetch?: typeof fetch }
        | undefined;
      // The native transport (no custom base URL, no config.fetchImpl) also
      // installs the shared transport so long completions survive.
      expect(options?.fetch).toBeTruthy();

      await options?.fetch?.('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
      });

      const init = fetchMock.mock.calls.at(-1)?.[1] as RequestInit & {
        dispatcher?: unknown;
      };
      expect(init?.dispatcher).toBeTruthy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('keeps a caller-supplied dispatcher instead of replacing it', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      globalThis.fetch = fetchMock as typeof fetch;

      getModel({ providerId: 'openai', modelId: 'gpt-5.3', apiKey: 'sk-test' });
      const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
        | { fetch?: typeof fetch }
        | undefined;

      // A transport that brings its own dispatcher (config.fetchImpl can)
      // must not have it silently swapped for the shared LLM dispatcher.
      const callerDispatcher = { caller: true };
      await options?.fetch?.('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        dispatcher: callerDispatcher,
      } as RequestInit & { dispatcher: unknown });

      const init = fetchMock.mock.calls.at(-1)?.[1] as RequestInit & {
        dispatcher?: unknown;
      };
      expect(init?.dispatcher).toBe(callerDispatcher);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('disables Lemonade thinking by default for recognized local reasoning models', async () => {
    const body = await captureInjectedRequestBody('lemonade', 'Gemma-4-26B-A4B-it-GGUF');

    expect(body).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
    });
  });

  it('recognizes manually added Lemonade reasoning model IDs', async () => {
    const body = await captureInjectedRequestBody('lemonade', 'custom-gpt-oss-20b-q4');

    expect(body).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
    });
  });

  it('disables Lemonade thinking by default for non-catalog local models too', async () => {
    const body = await captureInjectedRequestBody('lemonade', 'Gemma-4-26B-A4B-it-GGUF');

    expect(body).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
    });
  });

  it('strips unsupported Lemonade stream_options while preserving thinking overrides', async () => {
    const originalFetch = globalThis.fetch;
    const globalRecord = globalThis as Record<string, unknown>;
    const originalThinkingContext = globalRecord.__thinkingContext;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      globalThis.fetch = fetchMock as typeof fetch;
      globalRecord.__thinkingContext = {
        getStore: () => ({ mode: 'disabled' }),
      };

      getModel({
        providerId: 'lemonade',
        modelId: 'Gemma-4-26B-A4B-it-GGUF',
        apiKey: '',
      });

      const lastCall = openAiMock.createOpenAI.mock.calls.at(-1);
      const options = lastCall?.[0] as { fetch?: typeof fetch } | undefined;

      await options?.fetch?.('https://example.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'Gemma-4-26B-A4B-it-GGUF',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          stream_options: { include_usage: true },
        }),
      });

      const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
      const body = JSON.parse(init.body as string);

      expect(body.stream_options).toBeUndefined();
      expect(body).toMatchObject({
        chat_template_kwargs: { enable_thinking: false },
      });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalThinkingContext === undefined) {
        delete globalRecord.__thinkingContext;
      } else {
        globalRecord.__thinkingContext = originalThinkingContext;
      }
    }
  });

  it('returns a readable Lemonade stream with reasoning_content rewritten', async () => {
    const originalFetch = globalThis.fetch;
    const sse =
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"plan"}}]}\n\n' +
      'data: {"choices":[{"index":0,"delta":{"content":"answer"}}]}\n\n' +
      'data: [DONE]\n\n';
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    try {
      globalThis.fetch = fetchMock as typeof fetch;

      getModel({
        providerId: 'lemonade',
        modelId: 'Gemma-4-26B-A4B-it-GGUF',
        apiKey: '',
      });

      const lastCall = openAiMock.createOpenAI.mock.calls.at(-1);
      const options = lastCall?.[0] as { fetch?: typeof fetch } | undefined;

      const response = await options?.fetch?.('https://example.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'Gemma-4-26B-A4B-it-GGUF',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
        }),
      });

      expect(response?.bodyUsed).toBe(false);
      const text = await response!.text();
      expect(text).toContain('<think>');
      expect(text).toContain('answer');
      expect(text).not.toContain('reasoning_content');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Grok streaming compatibility (OPENAI_COMPAT_USE_STREAMING_CHAT)', () => {
  beforeEach(() => {
    openAiMock.chat.mockClear();
    openAiMock.responses.mockClear();
    openAiMock.createOpenAI.mockReset();
    openAiMock.createOpenAI.mockReturnValue({
      chat: openAiMock.chat,
      responses: openAiMock.responses,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
   * The body Grok's endpoint is actually sent, for a caller that asked for a
   * plain (non-streaming) completion.
   *
   * The compat path is the only thing that rewrites that request into a stream,
   * so `stream: true` upstream is the observable difference. The dialect cannot
   * stand in for it here: `shouldUseOpenAIResponsesApi` is OpenAI-only, so grok
   * goes through Chat Completions either way.
   */
  async function upstreamRequestBody(baseUrl: string): Promise<Record<string, unknown>> {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ id: 'chatcmpl_test' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    try {
      globalThis.fetch = fetchMock as typeof fetch;
      getModel({ providerId: 'grok', modelId: 'grok-4.6', apiKey: 'sk-test', baseUrl });

      const options = openAiMock.createOpenAI.mock.calls.at(-1)?.[0] as
        | { fetch?: typeof fetch }
        | undefined;
      await options?.fetch?.('https://example.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'grok-4.6',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });

      const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
      return JSON.parse(init.body as string) as Record<string, unknown>;
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it('streams a relay base URL, so the gateway idle timer never fires', async () => {
    vi.stubEnv('OPENAI_COMPAT_USE_STREAMING_CHAT', 'true');

    const body = await upstreamRequestBody('https://relay.example/v1');

    expect(body.stream).toBe(true);
  });

  it.each(['https://api.x.ai/v1', 'https://api.x.ai/v1/', ' https://API.x.ai/v1 '])(
    "leaves Grok's own endpoint on the plain transport: %s",
    async (baseUrl) => {
      vi.stubEnv('OPENAI_COMPAT_USE_STREAMING_CHAT', 'true');

      const body = await upstreamRequestBody(baseUrl);

      expect(body.stream).toBeUndefined();
    },
  );

  it('leaves a relay on the plain transport while the flag is off', async () => {
    vi.stubEnv('OPENAI_COMPAT_USE_STREAMING_CHAT', 'false');

    const body = await upstreamRequestBody('https://relay.example/v1');

    expect(body.stream).toBeUndefined();
  });
});
