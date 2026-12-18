import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ validateUrlForSSRF: vi.fn() }));
vi.mock('@/lib/server/ssrf-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/ssrf-guard')>();
  return { ...actual, validateUrlForSSRF: mocks.validateUrlForSSRF };
});
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

async function postProxy(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/proxy-media/route');
  const req = new Request('http://localhost/api/proxy-media', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return POST(req as unknown as NextRequest);
}

describe('POST /api/proxy-media', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    mocks.validateUrlForSSRF.mockReset();
  });

  it('1. direct 200: returns blob with forwarded content-type', async () => {
    mocks.validateUrlForSSRF.mockResolvedValue(null);
    const bodyBytes = new Uint8Array([1, 2, 3, 4]);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(bodyBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        }),
      ),
    );

    const res = await postProxy({ url: 'https://example.com/image.png' });

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    const buf = await res.arrayBuffer();
    expect(new Uint8Array(buf)).toEqual(bodyBytes);
  });

  it('2. single redirect followed: validates both initial and redirect target', async () => {
    mocks.validateUrlForSSRF.mockResolvedValue(null);
    const finalBytes = new Uint8Array([10, 20]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example.com/final.png' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(finalBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await postProxy({ url: 'https://example.com/redirect' });

    expect(res.status).toBe(200);
    // validateUrlForSSRF called for both initial URL and redirect target
    expect(mocks.validateUrlForSSRF).toHaveBeenCalledTimes(2);
    expect(mocks.validateUrlForSSRF).toHaveBeenNthCalledWith(1, 'https://example.com/redirect');
    expect(mocks.validateUrlForSSRF).toHaveBeenNthCalledWith(
      2,
      'https://cdn.example.com/final.png',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('3. redirect to private/blocked URL is rejected (SSRF guard)', async () => {
    // Initial URL passes; redirect target is blocked
    mocks.validateUrlForSSRF
      .mockResolvedValueOnce(null) // initial URL: ok
      .mockResolvedValueOnce('Local/private network URLs are not allowed'); // redirect target: blocked
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'http://192.168.1.1/secret' },
        }),
      ),
    );

    const res = await postProxy({ url: 'https://example.com/harmless' });
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json).toMatchObject({ errorCode: 'INVALID_URL' });
  });

  it('4. too many redirects returns 502 TOO_MANY_REDIRECTS', async () => {
    mocks.validateUrlForSSRF.mockResolvedValue(null);
    // Every fetch returns 302 → infinite loop hits MAX_REDIRECTS (5)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: 'https://example.com/loop' },
        }),
      ),
    );

    const res = await postProxy({ url: 'https://example.com/loop' });
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json).toMatchObject({ errorCode: 'TOO_MANY_REDIRECTS' });
  });

  it('5. initial URL blocked: 403 returned, no fetch attempted', async () => {
    mocks.validateUrlForSSRF.mockResolvedValue('Local/private network URLs are not allowed');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await postProxy({ url: 'http://169.254.169.254/metadata' });
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json).toMatchObject({ errorCode: 'INVALID_URL' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('6. redirect without Location header returns 502', async () => {
    mocks.validateUrlForSSRF.mockResolvedValue(null);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 302,
          // no location header
        }),
      ),
    );

    const res = await postProxy({ url: 'https://example.com/bad-redirect' });
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json).toMatchObject({ errorCode: 'UPSTREAM_ERROR' });
  });

  it('7. upstream 404 returns 404 UPSTREAM_ERROR (forwarded, not 502)', async () => {
    mocks.validateUrlForSSRF.mockResolvedValue(null);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    const res = await postProxy({ url: 'https://example.com/not-found' });
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json).toMatchObject({ errorCode: 'UPSTREAM_ERROR' });
  });

  it('8. upstream 503 is collapsed to 502', async () => {
    mocks.validateUrlForSSRF.mockResolvedValue(null);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })));

    const res = await postProxy({ url: 'https://example.com/server-error' });
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json).toMatchObject({ errorCode: 'UPSTREAM_ERROR' });
  });

  it('9. upstream Content-Length exceeding cap returns 502', async () => {
    mocks.validateUrlForSSRF.mockResolvedValue(null);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(26 * 1024 * 1024), // 26 MiB > 25 MiB cap
          },
        }),
      ),
    );

    const res = await postProxy({ url: 'https://example.com/huge-asset' });
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json).toMatchObject({ errorCode: 'UPSTREAM_ERROR' });
  });

  it.each([
    ['missing', {}],
    ['understated', { 'Content-Length': '1024' }],
  ])('10. stops reading at the cap when Content-Length is %s', async (_case, lengthHeader) => {
    mocks.validateUrlForSSRF.mockResolvedValue(null);
    const chunk = new Uint8Array(1024 * 1024);
    let emitted = 0;
    const cancelled = vi.fn();
    // Endless body: the handler only settles if it stops reading by itself.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        emitted += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel: cancelled,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', ...lengthHeader },
        }),
      ),
    );

    const res = await postProxy({ url: 'https://example.com/endless' });

    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ errorCode: 'UPSTREAM_ERROR' });
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(emitted).toBeLessThanOrEqual(28 * 1024 * 1024);
  });

  it('11. returns 504 when the body does not finish before the deadline', async () => {
    mocks.validateUrlForSSRF.mockResolvedValue(null);
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1]));
            init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason));
          },
        });
        setTimeout(() => deadline.abort(new DOMException('timed out', 'TimeoutError')), 0);
        return new Response(body, { status: 200 });
      }),
    );

    const res = await postProxy({ url: 'https://example.com/stalled' });

    expect(timeout).toHaveBeenCalledWith(60_000);
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ errorCode: 'UPSTREAM_ERROR' });
  });
});
