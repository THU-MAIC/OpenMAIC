import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { connect } from 'node:net';

import {
  sandboxConflict,
  SandboxError,
  sandboxInvalid,
  sandboxNotFound,
} from '@/lib/sandbox/errors';
import type { PreviewTarget } from '@/lib/sandbox/preview-policy';
import type { PreviewConnection } from '@/lib/server/sandbox/preview-connection';
import { listen, type RuntimeListener } from '@/runtime/server/http';
import { serviceKeyIdentity } from '@/runtime/server/service-key';

// Real HTTP exchange with the Runtime's listener. Browser enforcement is separately exercised
// in the UI acceptance; fetch alone does not implement SameSite or partitioning rules.
describe.each(['http:', 'https:'])('preview cookie exchange (%s)', (protocol) => {
  let revoked = false;
  let activitySignals = 0;
  const resolved: string[] = [];
  let refusal: Error | undefined;
  let serviceStatus = 200;
  let disconnect = false;
  let malformedTarget = false;
  let standalone = false;
  let upstreamRequest: string;
  let connections = 0;
  let onResolve: ((ticket: string) => Promise<void>) | undefined;
  beforeEach(() => {
    revoked = false;
    activitySignals = 0;
    resolved.length = 0;
    refusal = undefined;
    serviceStatus = 200;
    disconnect = false;
    malformedTarget = false;
    standalone = false;
    upstreamRequest = '';
    connections = 0;
    onResolve = undefined;
  });
  let runtime: RuntimeListener;
  let port: number;
  let host: string;
  let origin: string;
  const previewTarget = async (
    ticket: string,
    _host: string,
    activity?: boolean,
    document?: boolean,
    bootstrap?: boolean,
  ): Promise<PreviewTarget> => {
    resolved.push(ticket);
    await onResolve?.(ticket);
    if (refusal) throw refusal;
    if (disconnect) throw new Error('service-only diagnostic');
    if (serviceStatus !== 200)
      throw new SandboxError('SANDBOX_UNAVAILABLE', serviceStatus, 'service-only diagnostic');
    if (activity && !revoked) activitySignals++;
    if (revoked) throw sandboxConflict('Revoked');
    if (malformedTarget) return {} as PreviewTarget;
    const expiresAt = Date.now() + 60000;
    if (standalone && document)
      return {
        transport: 'document',
        appOrigin: 'https://app.example.test',
        ...(bootstrap ? {} : { html: '<h1>Standalone</h1>' }),
        expiresAt,
      };
    return {
      ...(standalone
        ? { transport: 'sdk', url: 'http://127.0.0.1:8000' }
        : {
            transport: 'native',
            url: 'https://sandbox.example.test',
            headers: { 'e2b-traffic-access-token': 'test-only-provider-token' },
          }),
      expiresAt,
      ...(activity ? { authorization: { ticket: 'renewed-input-grant', expiresAt } } : {}),
    };
  };
  const openPreviewConnection = async (): Promise<PreviewConnection> => {
    connections++;
    let output!: ReadableStreamDefaultController<Uint8Array>;
    return {
      output: new ReadableStream({ start: (controller) => void (output = controller) }),
      write: async (data) => {
        upstreamRequest += Buffer.from(data).toString();
        if (!upstreamRequest.includes('\r\n\r\n')) return;
        output.enqueue(
          Buffer.from(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n' +
              (upstreamRequest.startsWith('HEAD ') ? '' : '{"ok":true}'),
          ),
        );
        output.close();
      },
      close: async () => {},
    };
  };
  beforeAll(async () => {
    runtime = await listen(
      {
        authenticator: {
          localToken: 'unused',
          localOwner: () => {
            throw new Error('A preview never reaches the API');
          },
          identity: serviceKeyIdentity(undefined),
        },
        handlers: {},
        previews: { previewTarget, openPreviewConnection },
      },
      '127.0.0.1',
      0,
    );
    port = runtime.address.port;
    const suffix = protocol === 'http:' ? 'localhost' : 'preview.example.test';
    host = `00000000-0000-4000-8000-000000000000.${suffix}:${port}`;
    origin = `${protocol}//${host}`;
    vi.stubEnv('OPENMAIC_SECRET_KEY', 'test-only-secret-'.repeat(3));
    vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://openmaic.example.com');
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', `${protocol}//{id}.${suffix}:${port}`);
  });
  afterAll(async () => {
    await runtime?.close();
    vi.unstubAllEnvs();
  });
  const request = (
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ) =>
    new Promise<{ status: number; headers: Headers; body: string }>((resolve, reject) => {
      // Preserve the configured virtual Host while connecting to the loopback listener.
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: init.method ?? 'GET',
          headers: { host, origin, ...init.headers },
        },
        (res) => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value !== undefined)
              for (const item of Array.isArray(value) ? value : [value]) headers.append(key, item);
          }
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.once('end', () => resolve({ status: res.statusCode!, headers, body }));
        },
      );
      req.once('error', reject);
      req.end(init.body);
    });
  it('does not start an upstream or poll after the browser leaves during resolution', async () => {
    standalone = true;
    const ticket = 'closed-preview-grant';
    const cookieName = protocol === 'http:' ? 'openmaic_preview' : '__Host-openmaic_preview';
    const resolving = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    onResolve = async (value) => {
      if (value === ticket && ++reads === 1) {
        resolving.resolve();
        await release.promise;
      }
    };
    const client = http.get({
      hostname: '127.0.0.1',
      port,
      path: '/app',
      headers: { host, cookie: `${cookieName}=${ticket}` },
    });
    client.on('error', () => {});
    try {
      await resolving.promise;
      const closed = new Promise<void>((done) => client.once('close', done));
      client.destroy();
      await closed;
      // Let the Runtime handle a subsequent browser request before the delayed reply.
      expect((await request('/__openmaic_preview')).status).toBe(200);
      release.resolve();
      await new Promise((done) => setTimeout(done, 5250));
      expect({ connections, reads }).toEqual({ connections: 0, reads: 1 });
    } finally {
      client.destroy();
      release.resolve();
    }
  }, 10000);
  it('survives a WebSocket client that resets its connection during resolution', async () => {
    const resolving = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onResolve = async (value) => {
      if (value !== 'reset-grant') return;
      resolving.resolve();
      await release.promise;
    };
    const cookieName = protocol === 'http:' ? 'openmaic_preview' : '__Host-openmaic_preview';
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(
      `GET /ws HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nCookie: ${cookieName}=reset-grant\r\n` +
        'Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
    );
    await resolving.promise;
    socket.resetAndDestroy();
    await new Promise((done) => setTimeout(done, 100));
    release.resolve();
    expect((await request('/__openmaic_preview')).status).toBe(200);
  });
  it('sets cross-site partitioned credentials without exposing provider credentials', async () => {
    const r = await request('/__openmaic_authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'test-only-signed-ticket' }),
    });
    expect(r.status).toBe(200);
    const c = r.headers.get('set-cookie')!;
    expect(c).toContain('Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=');
    expect(c).not.toContain('Domain=');
    expect(c).not.toContain('SameSite=Lax');
    expect(c).not.toContain('provider-token');
    expect(
      c.startsWith(protocol === 'https:' ? '__Host-openmaic_preview=' : 'openmaic_preview='),
    ).toBe(true);
  });
  it('serves the standalone document without an application upstream and fences revoked access', async () => {
    standalone = true;
    expect((await request('/?__openmaic_document=1')).status).toBe(403);
    const grant = await request('/__openmaic_authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'frontend-grant' }),
    });
    expect(JSON.parse(grant.body).standaloneDocument).toBe(true);
    const cookie = grant.headers.getSetCookie().at(-1)!.split(';')[0];
    const page = await request('/?__openmaic_document=1', { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(page.body).toBe('<h1>Standalone</h1>');
    expect(page.headers.get('content-security-policy')).toContain("connect-src 'self'");
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(
      (await request('/?__openmaic_document=1', { method: 'HEAD', headers: { cookie } })).body,
    ).toBe('');
    for (const method of ['GET', 'HEAD']) {
      upstreamRequest = '';
      // Root fetches and form navigations take the same transport path as every proxied API.
      const root = await request('/?query=app', { method, headers: { cookie } });
      expect(root.status).toBe(200);
      expect(upstreamRequest).toMatch(new RegExp(`^${method} /\\?query=app HTTP/`));
      expect(root.body).toBe(method === 'HEAD' ? '' : '{"ok":true}');
    }
    revoked = true;
    expect((await request('/?__openmaic_document=1', { headers: { cookie } })).status).toBe(403);
  });
  it('rejects new POST and WebSocket upgrade immediately after a warm grant is revoked', async () => {
    const r = await request('/__openmaic_authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'warm-grant' }),
    });
    expect(r.status).toBe(200);
    const cookie = r.headers.getSetCookie().at(-1)!.split(';')[0];
    revoked = true; // No 3-second delay: the next request must ask the service.
    expect((await request('/write', { method: 'POST', headers: { cookie } })).status).toBe(403);
    expect(
      (await request('/ws', { headers: { cookie, connection: 'Upgrade', upgrade: 'websocket' } }))
        .status,
    ).toBe(403);
  });
  it('reports only explicit protected preview input, not passive resolve requests', async () => {
    const authorized = await request('/__openmaic_authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'input-grant' }),
    });
    expect(activitySignals).toBe(0);
    const cookie = authorized.headers.getSetCookie().at(-1)!.split(';')[0];
    const proof = JSON.parse(authorized.body).activityKey;
    const headers = { cookie, 'x-openmaic-preview-activity': proof };
    // A framed app has the cookie but neither the raw bootstrap ticket nor its capability.
    expect(
      (await request('/__openmaic_activity', { method: 'POST', headers: { cookie } })).status,
    ).toBe(403);
    expect(
      (
        await request('/__openmaic_activity', {
          method: 'POST',
          headers: { ...headers, 'x-openmaic-preview-activity': 'x'.repeat(43) },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request('/__openmaic_authorize', {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(403);
    expect(activitySignals).toBe(0);
    const renewed = await request('/__openmaic_activity', { method: 'POST', headers });
    expect(renewed.status).toBe(204);
    expect(renewed.headers.get('set-cookie')).toContain('renewed-input-grant');
    expect(Number(renewed.headers.get('x-openmaic-preview-expires-at'))).toBeGreaterThan(
      Date.now(),
    );
    expect(renewed.body).toBe('');
    expect(activitySignals).toBe(1);
    expect(
      (
        await request('/__openmaic_activity', {
          method: 'POST',
          headers: { ...headers, origin: 'https://foreign.example' },
        })
      ).status,
    ).toBe(403);
    expect((await request('/__openmaic_activity', { headers: { cookie } })).status).toBe(403);
    expect((await request('/__openmaic_activity', { method: 'POST' })).status).toBe(403);
    revoked = true;
    expect((await request('/__openmaic_activity', { method: 'POST', headers })).status).toBe(403);
    expect(activitySignals).toBe(1);
  });
  it('still refuses unauthenticated document requests and foreign-origin exchange', async () => {
    expect((await request('/')).status).toBe(403);
    const r = await request('/__openmaic_authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://foreign.example' },
      body: JSON.stringify({ ticket: 'test-only-signed-ticket' }),
    });
    expect(r.status).toBe(403);
    expect(r.headers.get('set-cookie')).toBeNull();
  });
  it('blocks service-worker script loads before application proxying', async () => {
    for (const headers of [
      { 'service-worker': 'script' },
      { 'sec-fetch-dest': 'serviceworker' },
    ] as Record<string, string>[])
      expect((await request('/worker.js', { headers })).status).toBe(403);
    expect(activitySignals).toBe(0);
  });
  it('records fixed-page input without replacing the cookie renewed by another workbench', async () => {
    standalone = true;
    const first = await request('/__openmaic_authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'first-tab-grant' }),
    });
    const second = await request('/__openmaic_renew', {
      method: 'POST',
      headers: { origin: 'https://app.example.test', 'content-type': 'text/plain' },
      body: 'second-tab-grant',
    });
    expect(second.status).toBe(200);
    const headers = {
      cookie: second.headers.getSetCookie().at(-1)!.split(';')[0],
      'x-openmaic-preview-activity': JSON.parse(first.body).activityKey,
      'x-openmaic-preview-renew': 'owner',
    };
    const signal = () => request('/__openmaic_activity', { method: 'POST', headers });
    const response = await signal();
    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(Number(response.headers.get('x-openmaic-preview-expires-at'))).toBeGreaterThan(
      Date.now(),
    );
    expect(activitySignals).toBe(1);
    revoked = true;
    expect((await signal()).status).toBe(403);
    expect(activitySignals).toBe(1);
  });
  it('preserves an existing shell capability when another tab renews the same preview cookie', async () => {
    const authorize = (ticket: string) =>
      request('/__openmaic_authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket }),
      });
    const first = await authorize('first-tab-grant');
    const renewed = await authorize('second-tab-grant');
    const headers = {
      cookie: renewed.headers.getSetCookie().at(-1)!.split(';')[0],
      'x-openmaic-preview-activity': JSON.parse(first.body).activityKey,
    };
    expect((await request('/__openmaic_activity', { method: 'POST', headers })).status).toBe(204);
    expect(activitySignals).toBe(1);
    const other = host.replace(
      '00000000-0000-4000-8000-000000000000',
      '11111111-1111-4111-8111-111111111111',
    );
    expect(
      (
        await request('/__openmaic_activity', {
          method: 'POST',
          headers: { ...headers, host: other, origin: `${protocol}//${other}` },
        })
      ).status,
    ).toBe(403);
    revoked = true;
    expect((await request('/__openmaic_activity', { method: 'POST', headers })).status).toBe(403);
    expect(activitySignals).toBe(1);
  });
  it.each([429, 500, 502, 503, 504])(
    'preserves HTTP %s so failed input can retry',
    async (status) => {
      const authorized = await request('/__openmaic_authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: 'retry-grant' }),
      });
      const cookie = authorized.headers.getSetCookie().at(-1)!.split(';')[0];
      const headers = {
        cookie,
        'x-openmaic-preview-activity': JSON.parse(authorized.body).activityKey,
      };
      serviceStatus = status;
      expect((await request('/__openmaic_activity', { method: 'POST', headers })).status).toBe(
        status,
      );
      expect(activitySignals).toBe(0);
      expect(
        (await request('/ws', { headers: { cookie, connection: 'Upgrade', upgrade: 'websocket' } }))
          .status,
      ).toBe(status);
      serviceStatus = 200;
      expect((await request('/__openmaic_activity', { method: 'POST', headers })).status).toBe(204);
      expect(activitySignals).toBe(1);
    },
  );
  it('fails closed with retryable status for unexpected errors or invalid targets of the service', async () => {
    const authorized = await request('/__openmaic_authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'network-grant' }),
    });
    const headers = {
      cookie: authorized.headers.getSetCookie().at(-1)!.split(';')[0],
      'x-openmaic-preview-activity': JSON.parse(authorized.body).activityKey,
    };
    disconnect = true;
    expect((await request('/__openmaic_activity', { method: 'POST', headers })).status).toBe(503);
    disconnect = false;
    malformedTarget = true;
    expect((await request('/__openmaic_activity', { method: 'POST', headers })).status).toBe(502);
    expect(activitySignals).toBe(1);
  });
  it('denies malformed exchanges before reaching the service', async () => {
    const json = { 'content-type': 'application/json' };
    for (const init of [
      { headers: json, body: 'bad' },
      { headers: json, body: 'null' },
      { headers: json, body: '{}' },
      { headers: json, body: '{"ticket":1}' },
      { headers: json, body: JSON.stringify({ ticket: 'x'.repeat(4097) }) },
      { headers: json, body: 'x'.repeat(8193) },
      { headers: json, body: '{"ticket":"not a ticket"}' },
      { headers: { 'content-type': 'text/plain' }, body: '{"ticket":"plain"}' },
    ])
      expect((await request('/__openmaic_authorize', { method: 'POST', ...init })).status).toBe(
        403,
      );
    expect(resolved).toEqual([]);
  });
  it.each([
    sandboxInvalid('service-only diagnostic'),
    sandboxNotFound(),
    sandboxConflict('service-only diagnostic'),
    new SandboxError('SANDBOX_PREVIEW_FORBIDDEN', 403, 'service-only diagnostic'),
  ])('keeps invalid or revoked access terminal: $code', async (error) => {
    refusal = error;
    const cookieName = protocol === 'http:' ? 'openmaic_preview' : '__Host-openmaic_preview';
    const response = await request('/', { headers: { cookie: `${cookieName}=some-grant` } });
    expect(response.status).toBe(403);
    expect(response.body).not.toContain('diagnostic');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});
