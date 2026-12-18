import { beforeEach, describe, expect, it, vi } from 'vitest';

const proxyFetchMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/server/proxy-fetch', () => ({
  proxyFetch: proxyFetchMock,
}));

import { searchWithJina } from '@/lib/web-search/jina';

describe('searchWithJina', () => {
  beforeEach(() => {
    proxyFetchMock.mockReset();
  });

  it('requests snippet-only search results and maps sources to single-line excerpts', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          status: 20000,
          data: [
            {
              title: 'OpenMAIC',
              url: 'https://github.com/THU-MAIC/OpenMAIC',
              description: '  Open multi-agent\n\ninteractive   classroom.  ',
              content: '',
            },
            {
              title: '',
              url: 'https://example.com/fallback',
              description: '',
              content: 'Fallback content snippet',
            },
            {
              title: 'Missing URL',
              description: 'This result is not auditable.',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const result = await searchWithJina({
      query: '  OpenMAIC web search  ',
      apiKey: 'jina-key',
      maxResults: 5,
    });

    expect(proxyFetchMock).toHaveBeenCalledWith(
      'https://s.jina.ai/',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: 'Bearer jina-key',
          'X-Respond-With': 'no-content',
        },
        body: JSON.stringify({
          q: 'OpenMAIC web search',
          num: 5,
        }),
      }),
    );
    expect(result).toMatchObject({
      answer: '',
      query: 'OpenMAIC web search',
      sources: [
        {
          title: 'OpenMAIC',
          url: 'https://github.com/THU-MAIC/OpenMAIC',
          content: 'Open multi-agent interactive classroom.',
          score: 1,
        },
        {
          title: 'https://example.com/fallback',
          url: 'https://example.com/fallback',
          content: 'Fallback content snippet',
          score: 0.95,
        },
      ],
    });
  });

  it('returns no sources when data is empty or absent', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 200, status: 20000, data: [] }), { status: 200 }),
    );

    const result = await searchWithJina({ query: 'q', apiKey: 'key' });

    expect(result.sources).toEqual([]);
    expect(result.answer).toBe('');
  });

  it('rejects an empty query without sending a request', async () => {
    await expect(searchWithJina({ query: '   ', apiKey: 'key' })).rejects.toThrow(/nonempty/i);
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });

  it('trims surrounding whitespace on the API key and rejects blank or multiline keys without leaking them', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 200, status: 20000, data: [] }), { status: 200 }),
    );
    await searchWithJina({ query: 'q', apiKey: '  jina-trimmed-key\r\n' });
    expect(proxyFetchMock).toHaveBeenCalledWith(
      'https://s.jina.ai/',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer jina-trimmed-key' }),
      }),
    );

    proxyFetchMock.mockReset();
    await expect(searchWithJina({ query: 'q', apiKey: '   \n\t  ' })).rejects.toThrow(/API key/i);
    const badKeyErr = await searchWithJina({
      query: 'q',
      apiKey: 'jina-part1\njina-secret-part2',
    }).catch((e) => e);
    expect(badKeyErr).toBeInstanceOf(Error);
    expect(badKeyErr.message).toMatch(/Invalid Jina AI API key/i);
    expect(badKeyErr.message).not.toContain('jina-secret-part2');
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });

  it('normalizes endpoint URLs and bounds request inputs', async () => {
    proxyFetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ code: 200, status: 20000, data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const longQuery = `  ${'x'.repeat(500)}  `;
    await searchWithJina({
      query: longQuery,
      apiKey: 'key',
      maxResults: 999,
      baseUrl: 'https://r.jina.ai/',
    });
    await searchWithJina({
      query: 'q',
      apiKey: 'key',
      maxResults: 0,
      baseUrl: 'https://s.jina.ai',
    });
    await searchWithJina({
      query: 'q',
      apiKey: 'key',
      baseUrl: 'https://jina.internal/search',
    });
    await searchWithJina({
      query: 'q',
      apiKey: 'key',
      baseUrl: 'https://jina.internal/search/',
    });

    expect(proxyFetchMock.mock.calls.map((call) => call[0])).toEqual([
      'https://s.jina.ai/',
      'https://s.jina.ai/',
      'https://jina.internal/search',
      'https://jina.internal/search/',
    ]);
    const firstBody = JSON.parse(proxyFetchMock.mock.calls[0][1].body as string);
    expect(firstBody.q).toHaveLength(400);
    expect(firstBody.num).toBe(20);
    const secondBody = JSON.parse(proxyFetchMock.mock.calls[1][1].body as string);
    expect(secondBody.num).toBe(1);
  });

  it('threads AbortSignal to the request', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 200, status: 20000, data: [] }), { status: 200 }),
    );
    const signal = new AbortController().signal;

    await searchWithJina({ query: 'q', apiKey: 'key', signal });

    expect(proxyFetchMock).toHaveBeenCalledWith(
      'https://s.jina.ai/',
      expect.objectContaining({ signal }),
    );
  });

  it('throws on a non-OK response without relaying the vendor message', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response('Invalid token: jina-secret-echo', { status: 401, statusText: 'Unauthorized' }),
    );

    const error = await searchWithJina({ query: 'q', apiKey: 'key' }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Jina AI API error (HTTP 401)');
    expect(error.message).not.toContain('jina-secret-echo');
  });

  it('throws on an error envelope code or malformed JSON', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 429, message: 'secret rate detail' }), { status: 200 }),
    );
    const rateError = await searchWithJina({ query: 'q', apiKey: 'key' }).catch((e) => e);
    expect(rateError).toBeInstanceOf(Error);
    expect(rateError.message).toBe('Jina AI API error (HTTP 429)');
    expect(rateError.message).not.toContain('secret');

    proxyFetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await expect(searchWithJina({ query: 'q', apiKey: 'key' })).rejects.toThrow(/JSON/i);
  });

  it.each([
    null,
    'ok',
    123,
    [],
    { code: 0, data: [] },
    { code: 'err', data: [] },
    { code: 200, data: {} },
  ])('rejects malformed HTTP 200 search payloads: %j', async (payload) => {
    proxyFetchMock.mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }));
    await expect(searchWithJina({ query: 'q', apiKey: 'key' })).rejects.toThrow(/response/i);
  });

  it('ignores non-object items and non-string fields inside search results', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          data: [
            null,
            'bad-entry',
            { url: 123, title: 'bad url' },
            {
              url: 'https://example.com/ok',
              title: 42,
              description: { nested: true },
              content: '  Valid   content  ',
            },
            {
              url: 'https://example.com/empty-fields',
              title: 'Valid Title',
              description: 99,
              content: ['not', 'a', 'string'],
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const result = await searchWithJina({ query: 'q', apiKey: 'key' });
    expect(result.sources).toEqual([
      {
        title: 'https://example.com/ok',
        url: 'https://example.com/ok',
        content: 'Valid content',
        score: 0.85,
      },
      {
        title: 'Valid Title',
        url: 'https://example.com/empty-fields',
        content: '',
        score: 0.8,
      },
    ]);
  });

  it('falls back to the default limit for a non-finite maxResults', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 200, status: 20000, data: [] }), { status: 200 }),
    );
    await searchWithJina({ query: 'q', apiKey: 'key', maxResults: Number.NaN });
    expect(JSON.parse(proxyFetchMock.mock.calls[0][1].body as string).num).toBe(5);
  });
});
