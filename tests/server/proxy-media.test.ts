import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/proxy-media/route';
import { UnsafeNetworkTargetError } from '@/lib/server/ssrf-guard';

const destroy = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server/pinned-dispatcher', () => ({
  createValidatedDispatcher: () => ({ destroy }),
}));
const send = vi.fn();
const source = 'https://8.8.8.8/assets/start';
function post(url: unknown) {
  return POST(
    new NextRequest('http://app.test/api/proxy-media', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  );
}
function redirect(location: string) {
  return new Response(null, { status: 302, headers: { location } });
}
beforeEach(() => {
  vi.stubGlobal('fetch', send);
  vi.stubEnv('ALLOW_LOCAL_NETWORKS', '');
  destroy.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});
it.each([undefined, 4, null, ''])('rejects a missing URL %#', async (value) => {
  const res = await post(value);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ errorCode: 'MISSING_REQUIRED_FIELD' });
  expect(send).not.toHaveBeenCalled();
});
it('rechecks a blocked target at every hop', async () => {
  const blocked = 'http://169.254.170.2/';
  expect((await post(blocked)).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(redirect(blocked));
  const res = await post(source);
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ errorCode: 'INVALID_URL' });
  expect(send).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
});
it.each([5, 6])('shares the dispatcher and deadline for %i relative redirects', async (count) => {
  for (let i = 0; i < count; i++) send.mockResolvedValueOnce(redirect('./next' + i));
  send.mockResolvedValueOnce(
    new Response(new Uint8Array([17, 33]), { headers: { 'content-type': 'image/png' } }),
  );
  const res = await post(source);
  expect(send).toHaveBeenCalledTimes(6);
  const { signal, dispatcher } = send.mock.calls[0][1];
  for (const [, init] of send.mock.calls) {
    expect(init.signal).toBe(signal);
    expect(init.dispatcher).toBe(dispatcher);
    expect(init.redirect).toBe('manual');
  }
  expect(send.mock.calls[5][0]).toBe('https://8.8.8.8/assets/next4');
  expect(destroy).toHaveBeenCalledOnce();
  if (count === 6) {
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ errorCode: 'TOO_MANY_REDIRECTS' });
  } else {
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      'content-type': 'image/png',
      'content-length': '2',
      'cache-control': 'private, max-age=3600',
    });
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([17, 33]));
  }
});
it('returns an empty binary response when the upstream has no body', async () => {
  send.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const res = await post(source);
  expect(res.headers.get('content-length')).toBe('0');
  expect(res.headers.get('content-type')).toBe('application/octet-stream');
});
it.each([
  [302, 502],
  [404, 404],
  [503, 502],
])('maps upstream status %i and destroys the dispatcher', async (status, expected) => {
  send.mockResolvedValueOnce(new Response(null, { status }));
  const res = await post(source);
  expect(res.status).toBe(expected);
  expect(await res.json()).toMatchObject({ errorCode: 'UPSTREAM_ERROR' });
  expect(destroy).toHaveBeenCalledOnce();
});
it('handles malformed locations and nested connection refusals', async () => {
  send.mockResolvedValueOnce(redirect('http://[')).mockRejectedValueOnce(
    new TypeError('fetch failed', {
      cause: new AggregateError([new UnsafeNetworkTargetError('blocked')]),
    }),
  );
  expect((await post(source)).status).toBe(502);
  const res = await post(source);
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ errorCode: 'INVALID_URL', error: 'blocked' });
});
it.each(['26214401', '1', null])(
  'bounds declared and streamed lengths with header %s',
  async (length) => {
    const chunk = new Uint8Array(1024 * 1024);
    const cancel = vi.fn();
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel,
    });
    send.mockResolvedValueOnce(
      new Response(stream, { headers: length ? { 'content-length': length } : undefined }),
    );
    const res = await post(source);
    expect(res.status).toBe(502);
    if (length !== '26214401') expect(cancel).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  },
);
it('maps deadline expiry and ignores teardown failure', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
  send.mockRejectedValueOnce(new Error());
  destroy.mockRejectedValueOnce(new Error());
  expect((await post(source)).status).toBe(504);
  expect(timeout).toHaveBeenCalledWith(60000);
  expect(destroy).toHaveBeenCalledOnce();
});
