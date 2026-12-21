import { afterEach, describe, expect, it, vi } from 'vitest';

import { callLLM } from '@/lib/ai/llm';
import { getModel, getProvider } from '@/lib/ai/providers';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MiniMax provider defaults', () => {
  it('uses the Anthropic-compatible v1 endpoint by default', () => {
    expect(getProvider('minimax')?.defaultBaseUrl).toBe('https://api.minimaxi.com/anthropic/v1');
  });

  it('matches the official Anthropic-compatible MiniMax model list', () => {
    const modelIds = getProvider('minimax')?.models.map((model) => model.id) ?? [];
    expect(modelIds).toEqual([
      'MiniMax-M4',
      'MiniMax-M3.1-Flash',
      'DeepSeek-Flash',
      'MiniMax-M3',
      'MiniMax-M2.7',
      'MiniMax-M2.7-highspeed',
      'MiniMax-M2.5',
      'MiniMax-M2.5-highspeed',
      'MiniMax-M2.1',
      'MiniMax-M2.1-highspeed',
      'MiniMax-M2',
    ]);
  });

  it('sends Token Plan keys with Bearer auth for the Anthropic-compatible endpoint', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);

      expect(headers.get('authorization')).toBe('Bearer sk-cp-test');
      expect(headers.get('x-api-key')).toBeNull();

      return new Response(
        JSON.stringify({
          type: 'message',
          id: 'msg_test',
          model: 'MiniMax-M3',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { model } = getModel({
      providerId: 'minimax',
      modelId: 'MiniMax-M3',
      apiKey: 'sk-cp-test',
      baseUrl: 'https://api.minimax.io/anthropic/v1',
    });

    await callLLM(
      {
        model,
        prompt: 'hi',
        maxOutputTokens: 10,
      } as Parameters<typeof callLLM>[0],
      'minimax-auth-test',
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends MiniMax M3 thinking disablement through the Anthropic-compatible endpoint', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

      expect(body.thinking).toEqual({ type: 'disabled' });

      return new Response(
        JSON.stringify({
          type: 'message',
          id: 'msg_test',
          model: 'MiniMax-M3',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { model } = getModel({
      providerId: 'minimax',
      modelId: 'MiniMax-M3',
      apiKey: 'sk-cp-test',
      baseUrl: 'https://api.minimaxi.com/anthropic/v1',
    });

    await callLLM(
      {
        model,
        prompt: 'hi',
        maxOutputTokens: 10,
      } as Parameters<typeof callLLM>[0],
      'minimax-thinking-test',
      undefined,
      { mode: 'disabled' },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ mode: 'enabled' as const, effort: 'xhigh' as const }, 'xhigh'],
    [{ mode: 'disabled' as const }, 'low'],
  ])('sends valid Flash effort with thinking config %j', async (thinking, effort) => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('MiniMax-M3.1-Flash');
      expect(body.thinking).toEqual({ type: 'adaptive' });
      expect(body.output_config).toEqual({ effort });
      return new Response(
        JSON.stringify({
          type: 'message',
          id: 'msg_flash',
          model: 'MiniMax-M3.1-Flash',
          content: [{ type: 'text', text: '<html>Lesson</html>' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const { model } = getModel({
      providerId: 'minimax',
      modelId: 'MiniMax-M3.1-Flash',
      apiKey: 'test',
    });
    const result = await callLLM(
      { model, prompt: 'Generate a lesson page', maxOutputTokens: 4096 },
      'minimax-flash-page-test',
      undefined,
      thinking,
    );
    expect(result.text).toBe('<html>Lesson</html>');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends DeepSeek-Flash effort with its MiniMax provider identity', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('DeepSeek-Flash');
      expect(body.thinking).toEqual({ type: 'adaptive' });
      expect(body.output_config).toEqual({ effort: 'low' });
      return new Response(
        JSON.stringify({
          type: 'message',
          id: 'msg_dsflash',
          model: 'DeepSeek-Flash',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const { model } = getModel({
      providerId: 'minimax',
      modelId: 'DeepSeek-Flash',
      apiKey: 'test',
    });
    await callLLM({ model, prompt: 'hi', maxOutputTokens: 10 }, 'minimax-dsflash-test', undefined, {
      mode: 'enabled',
      effort: 'low',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['MiniMax-M2.7'])(
    'does not send thinking disablement for fixed-thinking MiniMax models (%s)',
    async (modelId) => {
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

        expect(body.thinking).toBeUndefined();

        return new Response(
          JSON.stringify({
            type: 'message',
            id: 'msg_test',
            model: modelId,
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      });
      vi.stubGlobal('fetch', fetchMock);

      const { model } = getModel({
        providerId: 'minimax',
        modelId,
        apiKey: 'sk-cp-test',
        baseUrl: 'https://api.minimaxi.com/anthropic/v1',
      });

      await callLLM(
        {
          model,
          prompt: 'hi',
          maxOutputTokens: 10,
        } as Parameters<typeof callLLM>[0],
        'minimax-fixed-thinking-test',
        undefined,
        { mode: 'disabled' },
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});
