import { afterEach, describe, expect, it, vi } from 'vitest';
import { jina, jinaReaderEndpoint } from '@/lib/web-fetch/providers/jina';

const proxyFetch = vi.hoisted(() =>
  vi.fn((input: string | URL, init?: RequestInit, _options?: unknown) => fetch(input, init)),
);
vi.mock('@/lib/server/proxy-fetch', () => ({ proxyFetch }));

const url = 'https://example.com/page';
const readerResponse = (data: Record<string, unknown>, code = 200) =>
  Response.json({ code, status: 20000, data });
afterEach(() => vi.unstubAllGlobals());

describe('Jina Reader web fetch adapter', () => {
  it.each([
    ['https://r.jina.ai', 'https://r.jina.ai/'],
    ['https://r.jina.ai/', 'https://r.jina.ai/'],
    ['https://s.jina.ai', 'https://r.jina.ai/'],
    ['https://jina.internal.example', 'https://jina.internal.example/'],
    ['https://jina.internal.example/reader', 'https://jina.internal.example/reader'],
    ['https://jina.internal.example/reader/', 'https://jina.internal.example/reader/'],
  ])('calls the reader endpoint of %s', async (baseUrl, endpoint) => {
    const fetch = vi.fn().mockResolvedValue(
      readerResponse({
        title: 'Title',
        url,
        finalUrl: 'https://example.com/final',
        content: '# Body',
        httpStatus: 200,
      }),
    );
    vi.stubGlobal('fetch', fetch);
    expect(await jina.extract(url, { credentials: { apiKey: 'test-key', baseUrl } })).toEqual({
      markdown: '# Body',
      title: 'Title',
      finalUrl: 'https://example.com/final',
    });
    expect(fetch).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: 'Bearer test-key',
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Timeout': '30',
        },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ url });
  });

  it('passes the caller deadline via X-Timeout', async () => {
    const fetch = vi.fn().mockResolvedValue(readerResponse({ content: 'Body' }));
    vi.stubGlobal('fetch', fetch);
    await jina.extract(url, { credentials: { apiKey: 'test-key' }, bodyTimeoutMs: 12_000 });
    expect(fetch.mock.calls[0][1].headers).toMatchObject({ 'X-Timeout': '12' });
  });

  it('prefers finalUrl over the requested url, and falls back to url when finalUrl is absent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        readerResponse({
          content: 'Body',
          url: 'http://example.com/page',
          finalUrl: 'https://other.example/landed',
        }),
      ),
    );
    expect(
      await jina.extract('http://example.com/page', { credentials: { apiKey: 'test-key' } }),
    ).toEqual({ markdown: 'Body', finalUrl: 'https://other.example/landed' });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        readerResponse({
          content: 'Body',
          url: 'https://example.com/only-url',
        }),
      ),
    );
    expect(await jina.extract(url, { credentials: { apiKey: 'test-key' } })).toEqual({
      markdown: 'Body',
      finalUrl: 'https://example.com/only-url',
    });
  });

  it('returns Markdown without optional metadata', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(readerResponse({ content: 'Body' })));
    expect(await jina.extract(url, { credentials: { apiKey: 'test-key' } })).toEqual({
      markdown: 'Body',
    });
  });

  it.each([404, 500])('reports an upstream HTTP %i like the builtin reader', async (httpStatus) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(readerResponse({ content: 'Not found', httpStatus })),
    );
    await expect(jina.extract(url, { credentials: { apiKey: 'test-key' } })).rejects.toThrow(
      `Remote server returned HTTP ${httpStatus}`,
    );
  });

  it.each([401, 402, 403, 408, 422, 429, 500, 502])(
    'maps HTTP %i without exposing the error body',
    async (status) => {
      const fetch = vi
        .fn()
        .mockResolvedValue(
          Response.json({ code: status, message: 'secret echoed by upstream' }, { status }),
        );
      vi.stubGlobal('fetch', fetch);
      const result = jina.extract(url, { credentials: { apiKey: 'test-key' } });
      await expect(result).rejects.toThrow(`Web fetch provider returned HTTP ${status}`);
      await expect(result).rejects.not.toThrow(/secret/);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('does not retry a transport failure, since the read may already be billed', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetch);
    await expect(jina.extract(url, { credentials: { apiKey: 'test-key' } })).rejects.toThrow(
      'fetch failed',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    null,
    [],
    {},
    { code: 500, data: { content: 'Body' } },
    { code: 200 },
    { code: 200, data: [] },
    { code: 200, data: { content: 123 } },
    { code: 200, data: { title: 'No body' } },
  ])('refuses invalid responses: %j', async (result) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(result)));
    await expect(jina.extract(url, { credentials: { apiKey: 'test-key' } })).rejects.toThrow(
      /response/i,
    );
  });

  it('requires credentials before calling fetch', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(jina.extract(url, {})).rejects.toThrow(/API key/);
    await expect(jina.extract(url, { credentials: { apiKey: '  \n\t ' } })).rejects.toThrow(
      /API key/,
    );
    const badKeyErr = await jina
      .extract(url, { credentials: { apiKey: 'jina-a\njina-secret-b' } })
      .catch((e) => e);
    expect(badKeyErr).toBeInstanceOf(Error);
    expect(badKeyErr.message).toMatch(/Invalid web fetch API key/i);
    expect(badKeyErr.message).not.toContain('jina-secret-b');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('trims surrounding whitespace and newlines on the API key before sending Authorization', async () => {
    const fetch = vi.fn().mockResolvedValue(readerResponse({ content: 'Body' }));
    vi.stubGlobal('fetch', fetch);
    await jina.extract(url, { credentials: { apiKey: '  test-key\r\n' } });
    expect(fetch).toHaveBeenCalledWith(
      'https://r.jina.ai/',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
      }),
    );
  });

  it('defaults to the Jina Reader cloud API', () => {
    expect(jina.resolveCredentials({ apiKey: 'test-key' })).toEqual({
      apiKey: 'test-key',
      baseUrl: 'https://r.jina.ai',
    });
  });

  it('lets workspaces use only the official API bases', () => {
    expect(jina.acceptsWorkspaceBaseUrl?.('https://r.jina.ai')).toBe(true);
    expect(jina.acceptsWorkspaceBaseUrl?.('https://r.jina.ai/')).toBe(true);
    expect(jina.acceptsWorkspaceBaseUrl?.('https://s.jina.ai')).toBe(true);
    expect(jina.acceptsWorkspaceBaseUrl?.('https://jina.internal.example')).toBe(false);
  });

  it.each([
    'https://r.jina.ai?key=secret',
    'https://user:pass@r.jina.ai',
    'https://r.jina.ai#fragment',
  ])('refuses ambiguous API bases: %s', (base) => {
    expect(() => jinaReaderEndpoint(base)).toThrow(/Invalid/);
    expect(jina.acceptsWorkspaceBaseUrl?.(base)).toBe(false);
  });

  it('does not start an already aborted request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      jina.extract(url, { credentials: { apiKey: 'test-key' }, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('propagates cancellation while a request is pending', async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
          }),
      ),
    );
    const result = jina.extract(url, {
      credentials: { apiKey: 'test-key' },
      signal: controller.signal,
    });
    controller.abort(new Error('Cancelled'));
    await expect(result).rejects.toThrow('Cancelled');
  });

  it('enforces the absolute body deadline on a stalled response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(new ReadableStream({ start() {} }))),
    );
    await expect(
      jina.extract(url, { credentials: { apiKey: 'test-key' }, bodyTimeoutMs: 20 }),
    ).rejects.toThrow(/aborted|Timed out/i);
  });

  it('bounds the JSON transport before parsing an oversized body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(readerResponse({ content: 'x'.repeat(70_000) })),
    );
    await expect(
      jina.extract(url, { credentials: { apiKey: 'test-key' }, maxBytes: 10 }),
    ).rejects.toThrow(/byte limit/);
  });

  it('forwards an operator proxy and gives the reader the whole body deadline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(readerResponse({ content: 'Body' })));
    await jina.extract(url, {
      credentials: { apiKey: 'test-key', proxy: 'http://proxy.example:8080' },
    });
    expect(proxyFetch).toHaveBeenLastCalledWith(expect.any(String), expect.anything(), {
      proxy: 'http://proxy.example:8080',
      timeouts: { connectTimeout: 5000, headersTimeout: 30000, bodyTimeout: 30000 },
    });
  });
});
