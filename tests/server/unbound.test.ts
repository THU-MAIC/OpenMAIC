import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateText, tool } from 'ai';
import { z } from 'zod';
import { getModel, PROVIDERS } from '@/lib/ai/providers';
import { callLLM } from '@/lib/ai/llm';
import { attachModelFallback } from '@/lib/ai/model-fallbacks';
import { generateOutlines, type OutlineInput } from '@/lib/server/generation/steps/outline';
import { isUpstreamQuotaExhausted } from '@/lib/server/llm-error-response';
import { testLogger } from './generation-steps/helpers';

vi.mock('@/lib/server/generation-capabilities', () => ({
  resolveServerGenerationCapabilities: async () => ({
    webSearch: false,
    imageGeneration: false,
    videoGeneration: false,
    tts: false,
  }),
}));

const id = 'openai-gpt-4o-mini-2024-07-18';
const endpoint = 'https://api.useunbound.ai/v1/chat/completions';

function chat(fetchImpl: typeof fetch, modelId = id) {
  return getModel({ providerId: 'unbound', modelId, apiKey: 'test-key', fetchImpl });
}

function answer(content: string) {
  return Response.json({
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  });
}

afterEach(() => vi.restoreAllMocks());

describe('Unbound AI chat completions', () => {
  it('keeps a long lesson intact without an implicit token cap, including on an authorized fallback', async () => {
    const prompt = 'Explain this fraction. '.repeat(6000) + 'End of lesson.';
    const second = vi.fn<typeof fetch>(async () => answer('A half.'));
    const first = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    const { model } = chat(first);
    attachModelFallback(model, async () => ({
      model: getModel({
        providerId: 'openai',
        modelId: 'gpt-4o',
        apiKey: 'fallback-key',
        fetchImpl: second,
      }).model,
      modelString: 'openai:gpt-4o',
    }));
    const result = await callLLM({ model, prompt, maxRetries: 0 }, 'lesson');
    expect(result.text).toBe('A half.');
    expect(first.mock.calls[0][0].toString()).toBe(endpoint);
    for (const [send, key] of [
      [first, 'test-key'],
      [second, 'fallback-key'],
    ] as const) {
      expect(send).toHaveBeenCalledTimes(1);
      const init = send.mock.calls[0][1]!;
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + key);
      const body = JSON.parse(String(init.body));
      expect(body.messages[0].content).toBe(prompt);
      expect(body.max_tokens ?? body.max_completion_tokens).toBeUndefined();
    }
  });

  it('sends image input, explicit limits and a typed quiz tool and decodes its arguments', async () => {
    const send = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'q1',
                  type: 'function',
                  function: { name: 'quiz', arguments: '{"answer":2}' },
                },
              ],
            },
          },
        ],
      }),
    );
    const { model, modelInfo } = chat(send, 'gemini-3-5-flash-lite');
    expect(modelInfo?.capabilities?.vision).toBe(true);
    const result = await generateText({
      model,
      maxOutputTokens: 1234,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Count the circles.' },
            { type: 'image', image: 'data:image/png;base64,iVBORw0KGgo=' },
          ],
        },
      ],
      tools: { quiz: tool({ inputSchema: z.object({ answer: z.number() }) }) },
      toolChoice: 'required',
    });
    const body = JSON.parse(String(send.mock.calls[0][1]?.body));
    expect(body).toMatchObject({
      model: 'gemini-3-5-flash-lite',
      max_tokens: 1234,
      tools: [{ type: 'function', function: { name: 'quiz' } }],
      tool_choice: 'required',
    });
    expect(body.messages[0].content[1].image_url.url).toMatch(/^data:image\/png/);
    expect(result.toolCalls[0]).toMatchObject({ toolName: 'quiz', input: { answer: 2 } });
  });

  it('streams structured course content into the real outline step', async () => {
    const plan = JSON.stringify({
      languageDirective: 'Teach in English.',
      courseTitle: 'Fractions',
      outlines: [
        {
          id: 's1',
          type: 'slide',
          title: 'Halves',
          description: 'Divide a pizza.',
          keyPoints: ['Equal parts'],
        },
        {
          id: 'q1',
          type: 'quiz',
          title: 'Check',
          description: 'Choose one half.',
          keyPoints: ['1/2'],
        },
      ],
    });
    const send = vi.fn<typeof fetch>(async () => {
      const chunks = [plan.slice(0, 95), plan.slice(95), ''].map((content, i) => ({
        choices: [{ index: 0, delta: { content }, finish_reason: i === 2 ? 'stop' : null }],
      }));
      return new Response(
        chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') +
          'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const emit = vi.fn();
    const result = await generateOutlines(
      {
        model: {
          ...chat(send),
          modelString: 'unbound:' + id,
          serverManaged: true,
          thinkingConfig: undefined,
        },
        requirements: { requirement: 'Teach fractions' } as OutlineInput['requirements'],
        pdfText: '',
        pdfImages: [],
        imageMapping: {},
        researchContext: '',
      },
      {
        log: testLogger(),
        workspaceId: null,
        emit,
        resolveVisionImages: async (images) => [...images],
      },
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toMatchObject({
      stream: true,
      model: id,
    });
    expect(result).toMatchObject({
      courseTitle: 'Fractions',
      outlines: [
        { id: 's1', order: 1, type: 'slide', title: 'Halves' },
        { id: 'q1', order: 2, type: 'quiz', title: 'Check' },
      ],
    });
    expect(emit.mock.calls.map(([event]) => event.type)).toEqual([
      'languageDirective',
      'courseTitle',
      'outline',
      'outline',
    ]);
  });

  it('surfaces a key spending refusal without retrying it', async () => {
    const send = vi.fn<typeof fetch>(async () =>
      Response.json(
        {
          error: {
            message: 'Key spend limit reached',
            type: 'insufficient_quota',
            code: 'spend_limit_exceeded',
          },
        },
        { status: 402 },
      ),
    );
    const error = await callLLM({ model: chat(send).model, prompt: 'Lesson' }, 'lesson', {
      retries: 2,
    }).catch((e: unknown) => e);
    expect(isUpstreamQuotaExhausted(error)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rejects missing keys, unsupported ids and endpoint overrides before transport', () => {
    const config = {
      providerId: PROVIDERS.unbound.id,
      modelId: id,
      apiKey: 'test-key',
      fetchImpl: vi.fn(),
    };
    expect(() => getModel({ ...config, apiKey: '' })).toThrow(/key/i);
    expect(() => getModel({ ...config, modelId: id + '-spicy' })).toThrow(/catalogue/);
    expect(() => getModel({ ...config, baseUrl: 'https://example.com/v1' })).toThrow(/endpoint/);
    expect(config.fetchImpl).not.toHaveBeenCalled();
  });
});
