import { beforeEach, describe, expect, it, vi } from 'vitest';

const proxyFetchMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/server/proxy-fetch', () => ({
  proxyFetch: proxyFetchMock,
}));

import { searchWithTinyFish } from '@/lib/web-search/tinyfish';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('searchWithTinyFish', () => {
  beforeEach(() => {
    proxyFetchMock.mockReset();
  });

  it('sends a GET with the key header and maps ranked snippets', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      jsonResponse({
        query: 'OpenMAIC web search',
        results: [
          {
            position: 1,
            site_name: 'github.com',
            title: ' OpenMAIC ',
            snippet: 'Open multi-agent\n  interactive classroom.',
            url: 'https://github.com/THU-MAIC/OpenMAIC',
            date: '2026-12-01',
          },
          { position: 2, title: '', snippet: 'No title', url: 'https://example.com/a' },
          { position: 3, title: 'Missing URL', snippet: 'Dropped' },
          'not-an-object',
        ],
        total_results: 3,
        page: 0,
      }),
    );

    const result = await searchWithTinyFish({
      query: '  OpenMAIC web search  ',
      apiKey: ' tf-key ',
      maxResults: 5,
    });

    const [url, init] = proxyFetchMock.mock.calls[0];
    expect(url).toBe('https://api.search.tinyfish.ai/?query=OpenMAIC+web+search');
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'X-API-Key': 'tf-key',
        'X-TF-Client-Name': 'openmaic',
      },
    });
    expect(init).not.toHaveProperty('body');
    expect(result.answer).toBe('');
    expect(result.query).toBe('OpenMAIC web search');
    expect(result.sources).toEqual([
      {
        title: 'OpenMAIC',
        url: 'https://github.com/THU-MAIC/OpenMAIC',
        content: 'Open multi-agent interactive classroom.',
        score: 1,
      },
      {
        title: 'https://example.com/a',
        url: 'https://example.com/a',
        content: 'No title',
        score: 0.95,
      },
    ]);
  });

  it('trims results to maxResults because the API has no count parameter', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      jsonResponse({
        results: Array.from({ length: 10 }, (_, i) => ({
          title: `R${i}`,
          url: `https://example.com/${i}`,
          snippet: '',
        })),
      }),
    );

    const result = await searchWithTinyFish({ query: 'q', apiKey: 'k', maxResults: 3 });
    expect(result.sources.map((s) => s.url)).toEqual([
      'https://example.com/0',
      'https://example.com/1',
      'https://example.com/2',
    ]);
  });

  it('keeps a configured gateway path and encodes the query', async () => {
    proxyFetchMock.mockResolvedValue(jsonResponse({ results: [] }));

    await searchWithTinyFish({
      query: 'a&b',
      apiKey: 'k',
      baseUrl: 'https://gateway.example.com/tinyfish/',
    });

    expect(proxyFetchMock.mock.calls[0][0]).toBe(
      'https://gateway.example.com/tinyfish/?query=a%26b',
    );
  });

  it('rejects a base URL with a query, fragment or credentials', async () => {
    for (const baseUrl of [
      'https://gateway.example.com/?key=x',
      'https://gateway.example.com/#x',
      'https://user:pass@gateway.example.com',
      'ftp://gateway.example.com',
    ]) {
      await expect(searchWithTinyFish({ query: 'q', apiKey: 'k', baseUrl })).rejects.toThrow(
        'Invalid TinyFish API base URL',
      );
    }
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });

  it('returns at least one result for maxResults 0 and five for NaN', async () => {
    const many = {
      results: Array.from({ length: 8 }, (_, i) => ({ title: `R${i}`, url: `https://e.com/${i}` })),
    };
    proxyFetchMock.mockResolvedValueOnce(jsonResponse(many));
    expect(
      (await searchWithTinyFish({ query: 'q', apiKey: 'k', maxResults: 0 })).sources,
    ).toHaveLength(1);
    proxyFetchMock.mockResolvedValueOnce(jsonResponse(many));
    expect(
      (await searchWithTinyFish({ query: 'q', apiKey: 'k', maxResults: Number.NaN })).sources,
    ).toHaveLength(5);
  });

  it('rejects a missing key, a key with line breaks and an empty query before any request', async () => {
    await expect(searchWithTinyFish({ query: 'q', apiKey: '  ' })).rejects.toThrow(
      'TinyFish Web Search requires an API key',
    );
    await expect(searchWithTinyFish({ query: 'q', apiKey: 'a\nb' })).rejects.toThrow(
      'Invalid TinyFish API key',
    );
    await expect(searchWithTinyFish({ query: '   ', apiKey: 'k' })).rejects.toThrow(
      'TinyFish Web Search requires a nonempty query',
    );
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });

  it('reports the HTTP status without relaying the vendor body', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response('Unauthorized: key tf-secret is invalid', { status: 401 }),
    );

    const error = await searchWithTinyFish({ query: 'q', apiKey: 'tf-secret' }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('TinyFish API error (HTTP 401)');
    expect(error.message).not.toContain('tf-secret');
  });

  it('rejects malformed JSON and a non-array results field', async () => {
    proxyFetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await expect(searchWithTinyFish({ query: 'q', apiKey: 'k' })).rejects.toThrow(
      'Invalid TinyFish search JSON response',
    );

    proxyFetchMock.mockResolvedValueOnce(jsonResponse({ results: { title: 'x' } }));
    await expect(searchWithTinyFish({ query: 'q', apiKey: 'k' })).rejects.toThrow(
      'Invalid TinyFish search response',
    );
  });
});
