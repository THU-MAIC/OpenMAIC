import { describe, expect, it, vi } from 'vitest';

import {
  getModel,
  getModelInfo,
  getProvider,
  isProviderKeyRequired,
  MONO_LOGO_PROVIDERS,
} from '@/lib/ai/providers';

describe('Ollama and Xiaomi provider catalog definitions', () => {
  it('configures Ollama with localhost keyless OpenAI-compatible defaults and legacy model IDs', () => {
    const provider = getProvider('ollama');

    expect(provider).toBeDefined();
    expect(provider?.type).toBe('openai');
    expect(provider?.defaultBaseUrl).toBe('http://localhost:11434/v1');
    expect(provider?.requiresApiKey).toBe(false);
    expect(isProviderKeyRequired('ollama')).toBe(false);
    expect(MONO_LOGO_PROVIDERS.has('ollama')).toBe(true);
    expect(provider?.models.map((m) => m.id)).toEqual(['llama3.3', 'gemma3', 'deepseek-r1']);
    expect(getModelInfo('ollama', 'gemma3')).toMatchObject({
      contextWindow: 131072,
      outputWindow: 8192,
      capabilities: { streaming: true, tools: true, vision: true },
    });
  });

  it('creates an Ollama model without an API key and omits empty bearer authorization', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 'chatcmpl-ollama',
        object: 'chat.completion',
        created: 0,
        model: 'llama3.3',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );

    const { model } = getModel({
      providerId: 'ollama',
      modelId: 'llama3.3',
      apiKey: '',
      fetchImpl,
    });

    await (
      model as unknown as {
        doGenerate: (opts: Record<string, unknown>) => Promise<unknown>;
      }
    ).doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('http://localhost:11434/v1/chat/completions');
    expect(new Headers(init?.headers).get('authorization')).toBeNull();
  });

  it('resolves Xiaomi Token Plan model info for plan-only IDs', () => {
    expect(getModelInfo('xiaomi', 'mimo-v2.6-pro-ultraspeed')).toMatchObject({
      id: 'mimo-v2.6-pro-ultraspeed',
      contextWindow: 1048576,
      outputWindow: 131072,
      capabilities: { streaming: true, tools: true, vision: true },
    });
  });
});
