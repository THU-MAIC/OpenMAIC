import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCallLlmStreamFn } from '@/lib/agent/runtime/stream-fn';
import { callLLM } from '@/lib/ai/llm';
import {
  ANTHROPIC_UNKNOWN_MODEL_MAX_OUTPUT_TOKENS,
  getModel,
  getModelInfo,
} from '@/lib/ai/providers';
import { resolveAgentDriverModel } from '@/lib/server/agent-runtime/agent-driver-model';
import { createGenerationAiCall } from '@/lib/server/generation/ai-call';
import { languageModelFor } from '@/lib/server/model-config/llm';
import type { ModelConfigLayer } from '@/lib/server/model-config/resolve-slot';
import { resolveSlot } from '@/lib/server/model-config/resolve-slot';
import {
  setDeploymentConfigForTests,
  setWorkspaceLayerLoaderForTests,
} from '@/lib/server/model-config/runtime';

function anthropicJsonResponse(model: string) {
  return new Response(
    JSON.stringify({
      type: 'message',
      id: 'msg_test',
      model,
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function anthropicSseResponse(model: string) {
  const events = [
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        id: 'msg_stream',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    })}`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'ok' },
    })}`,
    `event: content_block_stop\ndata: ${JSON.stringify({
      type: 'content_block_stop',
      index: 0,
    })}`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
  ];
  return new Response(`${events.join('\n\n')}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

afterEach(() => {
  setDeploymentConfigForTests();
  setWorkspaceLayerLoaderForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('custom and aliased model catalog outputWindow lookup', () => {
  it.each([
    ['custom-model-service-1', 'MiniMax-M4', 131072],
    ['custom-model-service-1', 'minimax-m4', 131072],
    ['custom-model-service-1', 'deepseek-v4-pro', 393216],
    ['custom-model-service-1', 'claude-sonnet-5', 128000],
    ['custom-model-service-1', 'doubao-seed-2.1-pro', 262144],
    ['custom-relay', 'anthropic/claude-sonnet-5', 128000],
    ['custom-relay', 'anthropic/claude-sonnet-5-20260901', 128000],
    ['custom-relay', 'claude-sonnet-4-5-20250929', 64000],
    ['custom-relay', 'gpt-5.6-2026-08-01', 128000],
    ['custom-relay', 'gpt-5.6-sol', 128000],
  ] as const)(
    'resolves catalog outputWindow for custom provider %s and model %s',
    (providerId, modelId, expectedOutputWindow) => {
      const info = getModelInfo(providerId, modelId);
      expect(info?.outputWindow).toBe(expectedOutputWindow);
    },
  );

  it('matches dated snapshot aliases on built-in providers without leaking across built-in providers', () => {
    expect(getModelInfo('anthropic', 'claude-sonnet-5-20260901')?.outputWindow).toBe(128000);
    expect(getModelInfo('anthropic', 'claude-sonnet-4-5-20250929')?.outputWindow).toBe(64000);
    expect(getModelInfo('openai', 'gpt-5.6-2026-08-01')?.outputWindow).toBe(128000);
    // Built-in providers still do not borrow arbitrary models from other built-in catalogs.
    expect(getModelInfo('doubao', 'gpt-5.6')).toBeUndefined();
    expect(getModelInfo('custom-model-service-1', 'totally-unknown-model')).toBeUndefined();
  });

  it('resolves catalog outputWindow for openai-compatible and custom-baseUrl endpoints while respecting declared overrides', async () => {
    const customOpenAI = getModel({
      providerId: 'openai',
      modelId: 'MiniMax-M4',
      apiKey: 'sk-test',
      baseUrl: 'https://gateway.example.test/v1',
    });
    expect(customOpenAI.modelInfo?.outputWindow).toBe(131072);

    const customAnthropic = getModel({
      providerId: 'anthropic',
      modelId: 'MiniMax-M4',
      apiKey: 'sk-test',
      baseUrl: 'https://gateway.example.test/anthropic/v1',
    });
    expect(customAnthropic.modelInfo?.outputWindow).toBe(131072);

    const layers: ModelConfigLayer[] = [
      {
        source: 'deployment',
        config: {
          providers: {
            ark: {
              preset: 'openai-compatible',
              apiKey: 'sk-test',
              baseUrl: 'https://ark.example.test/v3',
              modelContextWindows: { 'MiniMax-M4': 200_000 },
            },
          },
          slots: { agent: 'ark:MiniMax-M4' },
        },
      },
    ];
    const resolution = resolveSlot('agent', layers);
    if (resolution.status !== 'assigned') throw new Error('Expected assigned slot');
    const resolved = await languageModelFor(resolution);
    expect(resolved.modelInfo).toMatchObject({
      contextWindow: 200_000,
      outputWindow: 131072,
    });
  });

  it('clamps catalog fallback outputWindow when an openai-compatible provider declares a smaller contextWindow', async () => {
    const layers: ModelConfigLayer[] = [
      {
        source: 'deployment',
        config: {
          providers: {
            ark: {
              preset: 'openai-compatible',
              apiKey: 'sk-test',
              baseUrl: 'https://ark.example.test/v3',
              modelContextWindows: { 'MiniMax-M4': 64_000 },
            },
          },
          slots: { 'course.content': 'ark:MiniMax-M4' },
        },
      },
    ];
    const resolution = resolveSlot('course.content', layers);
    if (resolution.status !== 'assigned') throw new Error('Expected assigned slot');
    const resolved = await languageModelFor(resolution);
    expect(resolved.modelInfo).toMatchObject({
      contextWindow: 64_000,
      outputWindow: 32_000,
    });

    // Generation ai-call forwards the clamped outputWindow instead of 131072.
    let capturedBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-clamped',
          object: 'chat.completion',
          created: 1,
          model: 'MiniMax-M4',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const customModel = getModel({
      providerId: 'openai',
      modelId: 'MiniMax-M4',
      apiKey: 'sk-test',
      baseUrl: 'https://ark.example.test/v3',
      fetchImpl: fetchMock,
    });
    const aiCall = createGenerationAiCall(
      { model: customModel.model, modelInfo: resolved.modelInfo, serverManaged: false },
      'scene-content:slide',
    );
    await aiCall('system', 'Write a slide');
    expect(capturedBody?.max_tokens ?? capturedBody?.max_completion_tokens).toBe(32_000);
  });

  it('clamps catalog fallback outputWindow when a custom provider declares a smaller contextWindow without outputWindow', () => {
    const stored = JSON.stringify({
      'custom-model-service-small-ctx': {
        name: 'Small Context Relay',
        type: 'openai',
        requiresApiKey: true,
        models: [
          {
            id: 'MiniMax-M4',
            name: 'MiniMax M4 Small',
            contextWindow: 64_000,
          },
        ],
      },
    });
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === 'providersConfig' ? stored : null),
    });

    const info = getModelInfo('custom-model-service-small-ctx', 'MiniMax-M4');
    expect(info?.contextWindow).toBe(64_000);
    expect(info?.outputWindow).toBe(32_000);
  });

  it('lets an explicit custom-provider outputWindow override the catalog fallback', () => {
    const stored = JSON.stringify({
      'custom-model-service-override': {
        name: 'Custom Relay',
        type: 'openai',
        requiresApiKey: true,
        models: [
          {
            id: 'MiniMax-M4',
            name: 'MiniMax M4 Custom',
            contextWindow: 256000,
            outputWindow: 32768,
          },
        ],
      },
    });
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === 'providersConfig' ? stored : null),
    });

    const info = getModelInfo('custom-model-service-override', 'MiniMax-M4');
    expect(info?.outputWindow).toBe(32768);
    expect(info?.contextWindow).toBe(256000);
  });
});

describe('Anthropic-protocol unknown model output limit', () => {
  it('does not fall back to 4096 when maxOutputTokens is omitted for an unknown Anthropic model', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return anthropicJsonResponse('my-custom-claude');
    });

    const { model, modelInfo } = getModel({
      providerId: 'custom-model-service-anth',
      providerType: 'anthropic',
      modelId: 'my-custom-claude',
      apiKey: 'sk-test',
      baseUrl: 'https://proxy.example.test/anthropic/v1',
      fetchImpl: fetchMock,
    });
    expect(modelInfo).toBeNull();

    await callLLM({ model, prompt: 'Write a detailed lesson' }, 'test-anthropic-unknown');
    expect(capturedBody?.max_tokens).toBe(ANTHROPIC_UNKNOWN_MODEL_MAX_OUTPUT_TOKENS);
    expect(capturedBody?.max_tokens).toBeGreaterThan(4096);
  });

  it('applies the Anthropic fallback through stream-fn omitMaxOutputTokens and generation ai-call', async () => {
    const capturedMaxTokens: Array<unknown> = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedMaxTokens.push(body.max_tokens);
      return body.stream
        ? anthropicSseResponse('my-custom-claude')
        : anthropicJsonResponse('my-custom-claude');
    });

    const resolved = getModel({
      providerId: 'anthropic',
      modelId: 'my-custom-claude',
      apiKey: 'sk-test',
      baseUrl: 'https://proxy.example.test/anthropic/v1',
      fetchImpl: fetchMock,
    });

    // Agent runtime stream-fn path with omitMaxOutputTokens: true
    const streamFn = createCallLlmStreamFn({
      languageModel: resolved.model,
      maxOutputTokens: undefined,
      omitMaxOutputTokens: true,
    });
    const stream = await streamFn(
      {} as never,
      { systemPrompt: 'system', messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
      { maxTokens: 8192 },
    );
    for await (const _event of stream) {
      // drain
    }

    // Generation ai-call path with modelInfo: null
    const aiCall = createGenerationAiCall(
      { model: resolved.model, modelInfo: resolved.modelInfo, serverManaged: false },
      'scene-content:slide',
    );
    await aiCall('system', 'Write a slide');

    expect(capturedMaxTokens).toEqual([
      ANTHROPIC_UNKNOWN_MODEL_MAX_OUTPUT_TOKENS,
      ANTHROPIC_UNKNOWN_MODEL_MAX_OUTPUT_TOKENS,
    ]);
  });

  it('preserves explicit maxOutputTokens and catalog outputWindow on Anthropic endpoints', async () => {
    const capturedMaxTokens: Array<unknown> = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedMaxTokens.push(body.max_tokens);
      return anthropicJsonResponse(String(body.model));
    });

    const unknown = getModel({
      providerId: 'anthropic',
      modelId: 'my-custom-claude',
      apiKey: 'sk-test',
      fetchImpl: fetchMock,
    });
    await callLLM({ model: unknown.model, prompt: 'hi', maxOutputTokens: 2560 }, 'test-explicit');

    const known = getModel({
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      apiKey: 'sk-test',
      fetchImpl: fetchMock,
    });
    await callLLM({ model: known.model, prompt: 'hi' }, 'test-catalog-default');

    expect(capturedMaxTokens).toEqual([2560, 131072]);
  });

  it('still omits max_tokens on the wire for completely unknown OpenAI-compatible models', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1,
          model: 'my-small-local-model',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const { model, modelInfo } = getModel({
      providerId: 'custom-model-service-openai',
      providerType: 'openai',
      modelId: 'my-small-local-model',
      apiKey: 'sk-test',
      baseUrl: 'https://local.example.test/v1',
      fetchImpl: fetchMock,
    });
    expect(modelInfo).toBeNull();

    await callLLM({ model, prompt: 'hi' }, 'test-openai-unknown');
    expect(capturedBody?.max_tokens).toBeUndefined();
    expect(capturedBody?.max_completion_tokens).toBeUndefined();
  });
});

describe('agent driver resolution with custom openai-compatible endpoints', () => {
  it('propagates catalog outputWindow and preserves contextWindow clamping', async () => {
    setWorkspaceLayerLoaderForTests(async () => null);
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            ark: {
              preset: 'openai-compatible',
              apiKey: 'sk-test',
              baseUrl: 'https://ark.example.test/v3',
            },
          },
          slots: { agent: 'ark:MiniMax-M4' },
        },
      },
      legacy: false,
      notices: [],
    });

    const normal = await resolveAgentDriverModel();
    expect(normal.wireMaxOutputTokens).toBe(131072);
    expect(normal.reservedOutputTokens).toBe(131072);
    expect(normal.piModel.maxTokens).toBe(131072);

    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            ark: {
              preset: 'openai-compatible',
              apiKey: 'sk-test',
              baseUrl: 'https://ark.example.test/v3',
            },
          },
          slots: { agent: { model: 'ark:MiniMax-M4', contextWindow: 64_000 } },
        },
      },
      legacy: false,
      notices: [],
    });

    const clamped = await resolveAgentDriverModel();
    expect(clamped.piModel.contextWindow).toBe(64_000);
    expect(clamped.wireMaxOutputTokens).toBe(32_000);
    expect(clamped.reservedOutputTokens).toBe(32_000);
    expect(clamped.piModel.maxTokens).toBe(32_000);
  });
});
