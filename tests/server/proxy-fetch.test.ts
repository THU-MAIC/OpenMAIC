import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { proxyFetch, shouldBypassProxy } from '@/lib/server/proxy-fetch';
import { runServiceCall } from '@/lib/server/service-calls/scope';
import { resetServiceCallsForTests } from '@/lib/server/service-calls/registry';
import { ServiceCallHookError, ServiceCallRefusedError } from '@/lib/server/service-calls/refusal';
import { REFUSAL, registerHost } from './service-calls/_service';

const transport = vi.hoisted(() => vi.fn());
vi.mock('undici', () => ({
  fetch: transport,
  ProxyAgent: class {
    close = vi.fn(async () => {});
    constructor(readonly options: unknown) {}
  },
}));
const target = 'https://media.test/a';
const direct = vi.fn();
const scope = { kind: 'tts', purpose: 'speech' } as const;
const send = () => proxyFetch(target);
const lastAgent = () => transport.mock.lastCall![1].dispatcher;
beforeEach(() => {
  for (const key of [
    'https_proxy',
    'HTTPS_PROXY',
    'http_proxy',
    'HTTP_PROXY',
    'no_proxy',
    'NO_PROXY',
  ])
    vi.stubEnv(key, undefined);
  vi.stubGlobal('fetch', direct);
  direct.mockImplementation(async () => new Response('direct'));
  transport.mockImplementation(async () => new Response('agent'));
});
afterEach(() => {
  resetServiceCallsForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it('reads proxy precedence per request and honors an empty override', async () => {
  await send();
  expect(direct).toHaveBeenCalledWith(target, undefined);
  for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
    const uri = 'http://' + key;
    vi.stubEnv(key, uri);
    await send();
    expect(lastAgent().options).toEqual({ uri });
  }
  await proxyFetch(target, undefined, { proxy: '' });
  expect(direct).toHaveBeenCalledTimes(2);
  vi.stubEnv('NO_PROXY', '*');
  await send();
  expect(direct).toHaveBeenCalledTimes(3);
  await proxyFetch('http://127.0.0.1', undefined, { proxy: 'http://operator' });
  expect(lastAgent().options.uri).toBe('http://operator');
});

it.each(['localhost:321', 'x.localhost', '127.0.0.1', '127.44.3.2', '[::1]:443'])(
  'bypasses environment proxies for %s',
  async (host) => {
    vi.stubEnv('HTTPS_PROXY', 'http://outside');
    await proxyFetch('http://' + host);
    expect(direct).toHaveBeenCalledOnce();
    expect(transport).not.toHaveBeenCalled();
  },
);
it('matches whole domain labels and effective ports', () => {
  vi.stubEnv(
    'NO_PROXY',
    ' , ., .:443, .Corp.Test, site.test, tls.test:443, plain.test:80, api.test:9443, [2606::1]',
  );
  for (const url of [
    'https://corp.test',
    'https://a.corp.test',
    'http://site.test',
    'https://sub.site.test',
    'https://tls.test',
    'http://plain.test',
    'http://api.test:9443',
    'https://[2606::1]',
  ])
    expect(shouldBypassProxy(new URL(url)), url).toBe(true);
  for (const url of [
    'https://notcorp.test',
    'http://notsite.test',
    'http://tls.test',
    'https://plain.test',
    'https://api.test',
  ])
    expect(shouldBypassProxy(new URL(url)), url).toBe(false);
  vi.stubEnv('no_proxy', 'a.test');
  expect(shouldBypassProxy(new URL('https://a.test'))).toBe(true);
  expect(shouldBypassProxy(new URL('https://corp.test'))).toBe(false);
});
it('lets the transport report malformed URLs', async () => {
  vi.stubEnv('https_proxy', 'http://proxy');
  const failure = new TypeError('invalid');
  transport.mockRejectedValueOnce(failure);
  await expect(proxyFetch('bad')).rejects.toBe(failure);
});
it('refreshes recently used profiles and closes only the oldest on overflow', async () => {
  const request = async (n: number) => {
    await proxyFetch(target, undefined, {
      proxy: 'http://cache',
      timeouts: { connectTimeout: n, headersTimeout: 11, bodyTimeout: 12 },
    });
    return lastAgent();
  };
  const first = await request(1);
  const second = await request(2);
  expect(first.options).toEqual({
    uri: 'http://cache',
    requestTls: { timeout: 1 },
    proxyTls: { timeout: 1 },
    headersTimeout: 11,
    bodyTimeout: 12,
  });
  for (let n = 3; n <= 8; n++) await request(n);
  expect(await request(1)).toBe(first);
  expect(second.close).not.toHaveBeenCalled();
  second.close.mockRejectedValueOnce(new Error());
  await request(9);
  expect(second.close).toHaveBeenCalledOnce();
  expect(first.close).not.toHaveBeenCalled();
  expect(await request(1)).toBe(first);
});
it.each(['', 'http://proxy'])('forwards cancellation to transport %s', async (proxy) => {
  const controller = new AbortController();
  const { signal } = controller;
  const mock = proxy ? transport : direct;
  mock.mockImplementation(async (_url, { signal: received }) => {
    received.throwIfAborted();
    return new Promise((_, reject) =>
      received.addEventListener('abort', () => reject(received.reason)),
    );
  });
  const request = () => proxyFetch(target, { method: 'POST', body: 'clip', signal }, { proxy });
  const work = request();
  controller.abort();
  await expect(work).rejects.toBe(signal.reason);
  await expect(request()).rejects.toBe(signal.reason);
  expect(mock.mock.calls[0][1]).toMatchObject({ signal, method: 'POST', body: 'clip' });
});
it('sends the headers selected by the host through the proxy', async () => {
  vi.stubEnv('HTTPS_PROXY', 'http://proxy');
  registerHost(async (ctx, req, next) => {
    expect(Object.isFrozen(ctx)).toBe(true);
    req.headers.set('x-trace-id', 'clip');
    return next(req);
  });
  await runServiceCall(scope, send);
  expect(new Headers(transport.mock.calls[0][1].headers).get('x-trace-id')).toBe('clip');
});
it('stops all sends after the first refusal in a scope', async () => {
  const calls = registerHost(async () => ({ ...REFUSAL, status: 403 }));
  const failures: unknown[] = [];
  await expect(
    runServiceCall(scope, async () => {
      for (let attempt = 0; attempt < 2; attempt++)
        await send().catch((error) => failures.push(error));
    }),
  ).rejects.toBeInstanceOf(ServiceCallRefusedError);
  expect(failures).toHaveLength(2);
  expect(failures[1]).toBe(failures[0]);
  expect(calls).toHaveLength(1);
  expect(direct).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});
it.each([401, 500])('rejects a host refusal with status %i', async (status) => {
  registerHost(async () => ({ ...REFUSAL, status }));
  await expect(runServiceCall(scope, send)).rejects.toBeInstanceOf(ServiceCallHookError);
});
it('rejects a consumed host response', async () => {
  registerHost(async (_, req, next) => {
    const res = await next(req);
    await res.text();
    return res;
  });
  await expect(runServiceCall(scope, send)).rejects.toBeInstanceOf(ServiceCallHookError);
});
it('preserves a transport failure across the hook', async () => {
  registerHost();
  vi.stubEnv('HTTPS_PROXY', 'http://proxy');
  const error = new TypeError('fetch failed');
  transport.mockRejectedValueOnce(error);
  await expect(runServiceCall(scope, send)).rejects.toBe(error);
});
