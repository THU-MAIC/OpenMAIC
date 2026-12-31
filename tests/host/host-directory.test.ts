/** What core does with what the files of `host/` export. */
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExtendNextConfig, HostProxy, RegisterHost } from '@/lib/host/types';
import { exitOnBootFailure } from '@/lib/server/boot-failure';
import { startBackgroundWorkers } from '@/lib/server/runtime/workers';
import type { GateAnswer } from '../helpers/web-server';

const host = vi.hoisted(() => ({
  registerHost: vi.fn<RegisterHost>(),
  hostProxy: vi.fn<HostProxy>(),
  extendNextConfig: vi.fn<ExtendNextConfig>(),
}));
vi.mock('@/host/server', () => ({ registerHost: host.registerHost }));
vi.mock('@/host/proxy', () => ({ hostProxy: host.hostProxy }));
vi.mock('@/host/next', () => ({ extendNextConfig: host.extendNextConfig }));

vi.mock('@/lib/server/runtime/workers', () => ({ startBackgroundWorkers: vi.fn() }));
vi.mock('@/lib/persistence/schema-boot-check', () => ({
  startSchemaBootCheck: vi.fn(),
  startRuntimeSchemaMonitor: vi.fn(),
}));
vi.mock('@/lib/server/instance-secret-check', () => ({ warnAboutInstanceSecret: vi.fn() }));
vi.mock('@/lib/server/boot-failure', () => ({ exitOnBootFailure: vi.fn() }));

beforeEach(() => {
  host.registerHost.mockReset();
  host.hostProxy.mockReset();
  host.extendNextConfig.mockReset().mockImplementation((config) => config);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('host/server.ts', () => {
  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', 'postgres://boot/openmaic');
    vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
    vi.stubEnv('OPENMAIC_RUNTIME_URL', 'http://127.0.0.1:4000');
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', 'k'.repeat(40));
    vi.spyOn(process, 'once').mockReturnValue(process);
    vi.spyOn(process, 'on').mockReturnValue(process);
  });

  it.each(['next', 'standalone'] as const)(
    'registers before the registrations are checked (%s)',
    async (role) => {
      const identity = await import('@/lib/server/identity/registry');
      const validate = vi.spyOn(identity, 'validateOwnerIdentityConfiguration');
      const { registerNode } = await import('@/lib/server/instrumentation-node');
      let registered = false;
      host.registerHost.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(validate).not.toHaveBeenCalled();
        registered = true;
      });
      await registerNode(role);
      expect(registered).toBe(true);
      expect(host.registerHost.mock.calls).toEqual([[role]]);
      expect(validate).toHaveBeenCalledOnce();
    },
  );

  it.each(['next', 'standalone'] as const)('stops the start when it throws (%s)', async (role) => {
    const { registerNode } = await import('@/lib/server/instrumentation-node');
    const failure = new Error('no account service');
    host.registerHost.mockRejectedValue(failure);
    await expect(registerNode(role)).rejects.toBe(failure);
    expect(exitOnBootFailure).toHaveBeenCalledExactlyOnceWith(failure);
    expect(startBackgroundWorkers).not.toHaveBeenCalled();
  });
});

describe('host/proxy.ts', () => {
  const DOCUMENT = { accept: 'text/html', 'sec-fetch-dest': 'document' };
  const page = (path = '/', headers: Record<string, string> = {}) =>
    new Request(`http://localhost${path}`, {
      headers: { ...DOCUMENT, ...headers },
    });
  const forwardedCookie = (response: GateAnswer) => response.forwarded.get('cookie');

  it('answers before the access code and the anonymous owner', async () => {
    const { throughGate } = await import('../helpers/web-server');
    vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
    host.hostProxy.mockReturnValue(new Response('Unknown school', { status: 403 }));
    for (const path of ['/', '/api/stages']) {
      const response = await throughGate(page(path));
      expect(response.status).toBe(403);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
  });

  it('changes the cookies of this same request, and issues its own visitor', async () => {
    const { throughGate } = await import('../helpers/web-server');
    const setCookie = 'my_visitor=v-7; Path=/; HttpOnly';
    host.hostProxy.mockImplementation((request) => {
      const requestHeaders = new Headers(request.headers);
      requestHeaders.set('cookie', 'theme=dark; my_visitor=v-7');
      return { requestHeaders, setCookies: [setCookie], anonymousOwner: false };
    });
    for (const path of ['/', '/api/stages']) {
      const response = await throughGate(page(path, { cookie: 'theme=dark', 'x-kept': 'yes' }));
      expect(forwardedCookie(response)).toBe('theme=dark; my_visitor=v-7');
      expect(response.forwarded.get('x-kept')).toBe('yes');
      expect(response.headers.getSetCookie()).toEqual([setCookie]);
    }
  });

  it('keeps its changes beside an anonymous owner', async () => {
    const { throughGate } = await import('../helpers/web-server');
    host.hostProxy.mockReturnValue({ requestHeaders: new Headers({ ...DOCUMENT, cookie: 'a=1' }) });
    const response = await throughGate(page('/', { cookie: 'old=1' }));
    expect(forwardedCookie(response)).toMatch(/^a=1; anonymous_id=/);
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });

  it('decides which cookies the access code check sees', async () => {
    const { throughGate } = await import('../helpers/web-server');
    const { createAccessToken } = await import('@/lib/server/access-token');
    vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
    const cookie = `openmaic_access=${createAccessToken('demo-code-that-is-long-enough')}`;
    expect((await throughGate(page('/api/stages', { cookie }))).status).toBe(200);
    host.hostProxy.mockReturnValue({ requestHeaders: new Headers(), setCookies: ['a=1', 'b=2'] });
    const refused = await throughGate(page('/api/stages', { cookie }));
    expect(refused.status).toBe(401);
    expect(refused.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  });

  it('creates no anonymous owner for a request the host recognizes', async () => {
    const { throughGate } = await import('../helpers/web-server');
    expect((await throughGate(page())).headers.getSetCookie()).toHaveLength(1);
    host.hostProxy.mockReturnValue({ anonymousOwner: false });
    const response = await throughGate(page());
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(forwardedCookie(response)).toBeNull();
  });

  it('is not asked about the sandbox gateway', async () => {
    const { throughGate } = await import('../helpers/web-server');
    await throughGate(page('/api/sandbox/preview/resolve'));
    expect(host.hostProxy).not.toHaveBeenCalled();
  });

  it('rejects pass-through responses so core security checks cannot be skipped', async () => {
    const { throughGate } = await import('../helpers/web-server');
    host.hostProxy.mockReturnValue(new Response(null, { headers: { 'x-middleware-next': '1' } }));
    await expect(throughGate(page('/api/stages'))).rejects.toThrow(/HostProxyContinue/);
    host.hostProxy.mockReturnValue(
      new Response(null, { headers: { 'x-middleware-rewrite': 'http://localhost/other' } }),
    );
    await expect(throughGate(page('/api/stages'))).rejects.toThrow(/HostProxyContinue/);
  });

  it('can skip ACCESS_CODE while keeping write-origin, host-name and deprecated-header checks', async () => {
    const { throughGate } = await import('../helpers/web-server');
    vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
    host.hostProxy.mockReturnValue({ skipAccessCode: true, anonymousOwner: false });

    const ready = await throughGate(page('/api/health/ready'));
    expect(ready.status).toBe(200);
    expect(ready.passed).toBe(true);
    expect(ready.headers.getSetCookie()).toEqual([]);

    // Cross-site writes are still refused even when skipAccessCode is set.
    const crossSite = new Request('http://localhost/api/health/ready', {
      method: 'POST',
      headers: { host: 'localhost', 'sec-fetch-site': 'cross-site' },
    });
    expect((await throughGate(crossSite)).status).toBe(403);

    // Stripping request headers in hostProxy cannot bypass write-origin or host-name checks.
    host.hostProxy.mockReturnValue({ requestHeaders: new Headers(), skipAccessCode: true });
    expect((await throughGate(crossSite)).status).toBe(403);

    vi.stubEnv('ACCESS_CODE', undefined);
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    const unknownHost = new Request('http://openmaic.example.com/api/stages', {
      headers: { host: 'openmaic.example.com' },
    });
    expect((await throughGate(unknownHost)).status).toBe(403);

    // Deprecated provider headers are still refused on skipped routes.
    vi.stubEnv('OWNER_SINGLE_USER', 'false');
    host.hostProxy.mockReturnValue({ skipAccessCode: true });
    const deprecated = await throughGate(page('/api/stages', { 'x-api-key': 'legacy-key' }));
    expect(deprecated.status).toBe(400);
  });

  it('applies responseHeaders while ignoring x-middleware-* headers and keeping cookies', async () => {
    const { throughGate } = await import('../helpers/web-server');
    host.hostProxy.mockReturnValue({
      responseHeaders: {
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
        'x-middleware-rewrite': 'http://evil.example/',
        'x-middleware-request-cookie': 'forged=1',
      },
      setCookies: ['host_id=1; Path=/'],
    });
    const response = await throughGate(page('/'));
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
    expect(response.forwarded.get('cookie')).toMatch(/^anonymous_id=/);
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^anonymous_id=/),
      'host_id=1; Path=/',
    ]);
  });
});

it('host/next.ts has the last word on the configuration', async () => {
  host.extendNextConfig.mockImplementation((config) => ({ ...config, poweredByHeader: false }));
  const { default: nextConfig } = await import('@/next.config');
  expect(nextConfig(PHASE_PRODUCTION_BUILD)).toMatchObject({
    output: 'standalone',
    poweredByHeader: false,
  });
});
