import { beforeEach, describe, expect, it, vi } from 'vitest';

import { research } from '@/lib/server/generation/steps/research';
import type { WebSearchConfig } from '@/lib/server/web-search-config';
import { ServiceCallRefusedError } from '@/lib/server/service-calls/refusal';
import { SEARCH_QUERY_REWRITE_EXCERPT_LENGTH } from '@/lib/server/search-query-builder';

import { fakeModel, testLogger } from './helpers';

const mocks = vi.hoisted(() => ({
  searchWeb: vi.fn(),
  callLLM: vi.fn(),
}));

vi.mock('@/lib/web-search', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/web-search')>()),
  searchWeb: mocks.searchWeb,
}));
vi.mock('@/lib/ai/llm', () => ({ callLLM: mocks.callLLM }));

const config = { providerId: 'tavily', apiKey: 'search-key' } as WebSearchConfig;
const searchResult = {
  answer: 'Fractions name parts of a whole.',
  sources: [{ title: 'Fractions', url: 'https://example.com/f', content: 'Parts of a whole.' }],
  query: 'fractions',
  responseTime: 0.2,
};

describe('research step', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    mocks.searchWeb.mockReset();
    mocks.searchWeb.mockResolvedValue(searchResult);
    mocks.callLLM.mockReset();
    mocks.callLLM.mockResolvedValue({ text: 'fractions for ten year olds' });
  });

  it('searches the raw requirement without a rewrite model', async () => {
    const result = await research(
      { query: 'Teach fractions', pdfText: 'Chapter 1', config },
      { log: testLogger() },
    );
    expect(mocks.callLLM).not.toHaveBeenCalled();
    expect(mocks.searchWeb).toHaveBeenCalledWith({ ...config, query: 'Teach fractions' });
    expect(result).toMatchObject({ ...searchResult });
    expect(result.context).toContain('Fractions');
  });

  it('rewrites the query from an excerpt of the material with a rewrite model', async () => {
    const model = fakeModel({ serverManaged: true });
    await research(
      {
        query: 'Teach fractions',
        pdfText: 'x'.repeat(SEARCH_QUERY_REWRITE_EXCERPT_LENGTH + 500),
        config,
        rewriteModel: model,
      },
      { log: testLogger() },
    );
    const [params, source, , , fallback] = mocks.callLLM.mock.calls[0]!;
    expect(source).toBe('web-search-query-rewrite');
    expect(fallback).toEqual({ serverManaged: true });
    expect(params).toMatchObject({ model: model.model, maxOutputTokens: 256 });
    // Only an excerpt of the material reaches the rewrite prompt.
    expect(JSON.stringify(params.messages)).not.toContain(
      'x'.repeat(SEARCH_QUERY_REWRITE_EXCERPT_LENGTH + 1),
    );
  });

  it('searches the raw requirement after a failed rewrite, but not after a refused one', async () => {
    const input = {
      query: 'Teach fractions',
      pdfText: 'Chapter 1',
      config,
      rewriteModel: fakeModel({ serverManaged: true }),
    };
    mocks.callLLM.mockRejectedValueOnce(new Error('overloaded'));
    await research(input, { log: testLogger() });
    expect(mocks.searchWeb).toHaveBeenCalledWith({ ...config, query: 'Teach fractions' });

    mocks.searchWeb.mockClear();
    const refusal = new ServiceCallRefusedError(402, 'QUOTA_USED_UP', 'Used up', new Headers());
    mocks.callLLM.mockRejectedValueOnce(new Error('call failed', { cause: refusal }));
    await expect(research(input, { log: testLogger() })).rejects.toMatchObject({ cause: refusal });
    expect(mocks.searchWeb).not.toHaveBeenCalled();
  });
});
