import { beforeEach, describe, expect, it, vi } from 'vitest';

const proxyFetchMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/server/proxy-fetch', () => ({
  proxyFetch: proxyFetchMock,
}));

import { searchWithMiniMax } from '@/lib/web-search/minimax';
import { runFailureCode } from '@/lib/server/generation/run/failure-code';
import { ProviderQuotaExhaustedError } from '@/lib/server/provider-quota';

describe('searchWithMiniMax', () => {
  beforeEach(() => {
    proxyFetchMock.mockReset();
  });

  it.each([
    [200, 1008],
    [200, 2056],
    [200, '2056'],
    [429, 2056],
  ])('translates quota code %s/%s into the provider quota error', async (status, status_code) => {
    proxyFetchMock.mockResolvedValueOnce(
      Response.json(
        { base_resp: { status_code, status_msg: 'Request refused' } },
        { status: status as number },
      ),
    );
    const failure = await searchWithMiniMax({ query: 'q', apiKey: 'key' }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ProviderQuotaExhaustedError);
    expect(failure).toMatchObject({
      provider: 'MiniMax',
      message: `MiniMax Web Search API error (${status_code}): Request refused`,
    });
    expect(runFailureCode(failure)).toEqual({ errorCode: 'PROVIDER_QUOTA_EXHAUSTED' });
  });

  it('keeps an ordinary provider 429 distinct from exhausted plan quota', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      Response.json({ base_resp: { status_code: 1002, status_msg: 'Slow down' } }, { status: 429 }),
    );
    const failure = await searchWithMiniMax({ query: 'q', apiKey: 'key' }).catch(
      (error: unknown) => error,
    );
    expect(failure).not.toBeInstanceOf(ProviderQuotaExhaustedError);
    expect(runFailureCode(failure)).toEqual({ errorCode: 'RATE_LIMITED', statusCode: 429 });
  });

  it('calls MiniMax Web Search API and maps organic results', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          organic: [
            {
              title: 'OpenMAIC',
              link: 'https://github.com/THU-MAIC/OpenMAIC',
              snippet: 'OpenMAIC project repository.',
              date: '2026-05-31',
            },
            {
              title: '',
              link: 'https://example.com/fallback',
              snippet: '',
              date: '2026-05-30',
            },
            {
              title: 'No link',
              snippet: 'Skipped because MiniMax did not return a URL.',
            },
          ],
          base_resp: { status_code: 0, status_msg: 'success' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const result = await searchWithMiniMax({
      query: 'MiniMax Token Plan',
      apiKey: 'minimax-key',
      maxResults: 10,
    });

    expect(proxyFetchMock).toHaveBeenCalledWith(
      'https://api.minimaxi.com/v1/coding_plan/search',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer minimax-key',
          'MM-API-Source': 'OpenMAIC',
        },
        body: JSON.stringify({ q: 'MiniMax Token Plan' }),
      }),
    );
    expect(result.query).toBe('MiniMax Token Plan');
    expect(result.answer).toBe('');
    expect(result.sources).toEqual([
      {
        title: 'OpenMAIC',
        url: 'https://github.com/THU-MAIC/OpenMAIC',
        content: 'OpenMAIC project repository.',
        score: 0,
      },
      {
        title: 'https://example.com/fallback',
        url: 'https://example.com/fallback',
        content: '2026-05-30',
        score: 0,
      },
    ]);
  });

  it('supports custom base URLs ending at host, /v1, /v1/coding_plan, or full endpoint', async () => {
    proxyFetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ organic: [], base_resp: { status_code: 0 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    await searchWithMiniMax({ query: 'q1', apiKey: 'key', baseUrl: 'https://proxy.example.com' });
    await searchWithMiniMax({
      query: 'q2',
      apiKey: 'key',
      baseUrl: 'https://proxy.example.com/v1',
    });
    await searchWithMiniMax({
      query: 'q3',
      apiKey: 'key',
      baseUrl: 'https://proxy.example.com/v1/coding_plan',
    });
    await searchWithMiniMax({
      query: 'q4',
      apiKey: 'key',
      baseUrl: 'https://proxy.example.com/v1/coding_plan/search',
    });

    expect(proxyFetchMock.mock.calls.map((call) => call[0])).toEqual([
      'https://proxy.example.com/v1/coding_plan/search',
      'https://proxy.example.com/v1/coding_plan/search',
      'https://proxy.example.com/v1/coding_plan/search',
      'https://proxy.example.com/v1/coding_plan/search',
    ]);
  });

  it('includes MiniMax error details when requests fail', async () => {
    proxyFetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          base_resp: {
            status_code: 1001,
            status_msg: 'invalid api key',
          },
        }),
        {
          status: 401,
          statusText: 'Unauthorized',
          headers: { 'content-type': 'application/json' },
        },
      ),
    );

    await expect(searchWithMiniMax({ query: 'q', apiKey: 'key' })).rejects.toThrow(
      'MiniMax Web Search API error (1001): invalid api key',
    );
  });
});
