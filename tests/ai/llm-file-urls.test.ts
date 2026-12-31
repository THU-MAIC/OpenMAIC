import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test';

vi.mock('@/lib/server/usage-storage', () => ({ recordUsage: vi.fn(async () => undefined) }));

import { callLLM, streamLLM } from '@/lib/ai/llm';

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const finishReason = { unified: 'stop' as const, raw: 'stop' };
const IMAGE_URL = 'https://files.example.com/a.png';
const PIXEL = 'iVBORw0KGgo=';

function mockModel(supportedUrls: Record<string, RegExp[]> = {}) {
  return new MockLanguageModelV3({
    supportedUrls,
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'ok' }],
      finishReason,
      usage: USAGE,
      warnings: [],
    }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: '1' },
        { type: 'text-delta', id: '1', delta: 'ok' },
        { type: 'text-end', id: '1' },
        { type: 'finish', finishReason, usage: USAGE },
      ]),
    }),
  });
}

const messages = (image: string) => [
  { role: 'user' as const, content: [{ type: 'image' as const, image }] },
];

/** The two entry points, each failing with the error its caller sees. */
const entries = {
  callLLM: async (model: MockLanguageModelV3, image: string) => {
    await callLLM({ model, messages: messages(image), maxRetries: 0 }, 'test');
    return model.doGenerateCalls[0].prompt;
  },
  streamLLM: async (model: MockLanguageModelV3, image: string) => {
    const result = streamLLM(
      { model, messages: messages(image), maxRetries: 0, onError: () => undefined },
      'test',
    );
    for await (const part of result.fullStream) if (part.type === 'error') throw part.error;
    return model.doStreamCalls[0].prompt;
  },
};

describe.each(Object.entries(entries))('file URLs in %s', (_name, run) => {
  const fetchMock = vi.fn(async () => new Response(new Uint8Array([1])));
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockClear();
  });

  it('refuses a URL the model does not accept, without fetching it', async () => {
    const model = mockModel();
    await expect(run(model, IMAGE_URL)).rejects.toThrow('does not accept file URLs');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(model.doGenerateCalls.length + model.doStreamCalls.length).toBe(0);
  });

  it('hands a URL the model accepts to its provider', async () => {
    const prompt = await run(mockModel({ 'image/*': [/^https:/] }), IMAGE_URL);
    expect(prompt[0].content).toEqual([
      expect.objectContaining({ type: 'file', data: new URL(IMAGE_URL) }),
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([PIXEL, `data:image/png;base64,${PIXEL}`])('sends inline content: %s', async (image) => {
    const prompt = await run(mockModel(), image);
    expect(prompt[0].content).toEqual([expect.objectContaining({ type: 'file', data: PIXEL })]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
