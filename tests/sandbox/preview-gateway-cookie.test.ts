import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

// Real gateway HTTP exchange. Browser enforcement is separately exercised in the
// UI acceptance; fetch alone does not implement SameSite or partitioning rules.
describe.each(['http:', 'https:'])('preview cookie exchange (%s)', (protocol) => {
  let revoked = false;
  let activitySignals = 0;
  let backendStatus = 200;
  let disconnect = false;
  let malformedTarget = false;
  let standalone = false;
  let upstreamRequest: string;
  let tunnelCount = 0;
  let onResolve: ((ticket: string) => Promise<void>) | undefined;
  beforeEach(() => {
    revoked = false;
    activitySignals = 0;
    backendStatus = 200;
    disconnect = false;
    malformedTarget = false;
    standalone = false;
    upstreamRequest = '';
    tunnelCount = 0;
    onResolve = undefined;
  });
  let backend: http.Server;
  let child: ChildProcess;
  let port: number;
  let host: string;
  let origin: string;
  beforeAll(async () => {
    backend = http.createServer(async (req, res) => {
      if (req.url === '/api/sandbox/preview/tunnel') {
        tunnelCount++;
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write(Buffer.from([1]));
        req.on('data', (chunk) => {
          upstreamRequest += String(chunk);
          if (!upstreamRequest.includes('\r\n\r\n')) return;
          res.end(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n' +
              (upstreamRequest.startsWith('HEAD ') ? '' : '{"ok":true}'),
          );
        });
        return;
      }
      let text = '';
      for await (const chunk of req) text += String(chunk);
      await onResolve?.(JSON.parse(text).ticket);
      if (disconnect) {
        req.socket.destroy();
        return;
      }
      if (backendStatus !== 200) {
        res.writeHead(backendStatus);
        res.end('backend-only diagnostic');
        return;
      }
      if (JSON.parse(text).activity === true && !revoked) activitySignals++;
      if (revoked) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (malformedTarget) {
        res.end('{}');
        return;
      }
      const expiresAt = Date.now() + 60000;
      if (standalone && JSON.parse(text).document === true) {
        res.end(
          JSON.stringify({
            transport: 'document',
            ...(JSON.parse(text).bootstrap === true ? {} : { html: '<h1>Standalone</h1>' }),
            expiresAt,
            appOrigin: 'https://app.example.test',
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          ...(standalone
            ? { transport: 'sdk', url: 'http://127.0.0.1:8000' }
            : {
                transport: 'native',
                url: 'https://sandbox.example.test',
                headers: { 'e2b-traffic-access-token': 'test-only-provider-token' },
              }),
          expiresAt,
          appOrigin: 'https://app.example.test',
          ...(JSON.parse(text).activity === true
            ? { authorization: { ticket: 'renewed-input-grant', expiresAt } }
            : {}),
        }),
      );
    });
    backend.listen(0, '127.0.0.1');
    await once(backend, 'listening');
    const backendPort = (backend.address() as { port: number }).port;
    const reservation = http.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    port = (reservation.address() as { port: number }).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const suffix = protocol === 'http:' ? 'localhost' : 'preview.example.test';
    host = `00000000-0000-4000-8000-000000000000.${suffix}:${port}`;
    origin = `${protocol}//${host}`;
    child = spawn(process.execPath, ['scripts/sandbox-preview-gateway.mjs'], {
      env: {
        ...process.env,
        OPENMAIC_SANDBOX_PREVIEW_ORIGIN: `${protocol}//{id}.${suffix}:${port}`,
        OPENMAIC_PREVIEW_BACKEND_ORIGIN: `http://127.0.0.1:${backendPort}`,
        OPENMAIC_PREVIEW_GATEWAY_KEY: 'test-only-gateway-key'.repeat(3),
        OPENMAIC_PREVIEW_LISTEN_HOST: '127.0.0.1',
        OPENMAIC_PREVIEW_LISTEN_PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', (data) => {
        if (String(data).includes('listening')) resolve();
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Gateway exited: ${code}`)));
    });
  });
  afterAll(async () => {
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    if (backend) await new Promise<void>((resolve) => backend.close(() => resolve()));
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
      // Let the gateway handle a subsequent browser request before the delayed reply.
      expect((await request('/__openmaic_preview')).status).toBe(200);
      release.resolve();
      await new Promise((done) => setTimeout(done, 5250));
      expect({ tunnelCount, reads }).toEqual({ tunnelCount: 0, reads: 1 });
    } finally {
      client.destroy();
      release.resolve();
    }
  }, 10000);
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
    revoked = true; // No 3-second delay: the next request must consult the backend.
    expect((await request('/write', { method: 'POST', headers: { cookie } })).status).toBe(403);
    expect(
      (await request('/ws', { headers: { cookie, connection: 'Upgrade', upgrade: 'websocket' } }))
        .status,
    ).toBe(403);
  });
  it('checks the current cookie and its original deadline without issuing another grant', async () => {
    standalone = true;
    const appOrigin = 'https://app.example.test';
    const bootstrap = await request('/__openmaic_authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'initial-ticket' }),
    });
    const cookieOf = (r: { headers: Headers }) => r.headers.getSetCookie().at(-1)!.split(';')[0];
    const input = await request('/__openmaic_activity', {
      method: 'POST',
      headers: {
        cookie: cookieOf(bootstrap),
        'x-openmaic-preview-activity': JSON.parse(bootstrap.body).activityKey,
      },
    });
    const receipt = input.headers.get('x-openmaic-preview-receipt');
    const expiresAt = Number(input.headers.get('x-openmaic-preview-expires-at'));
    expect(receipt).toMatch(/^[\w-]{43}$/);
    const confirm = (cookie: string, deadline = expiresAt, origin = appOrigin, proof = receipt) =>
      request('/__openmaic_confirm', {
        method: 'POST',
        headers: { cookie, origin, 'content-type': 'text/plain' },
        body: JSON.stringify({ expiresAt: deadline, receipt: proof }),
      });
    const resolve = vi.fn(async () => {});
    onResolve = resolve;
    const current = cookieOf(input);
    const valid = await confirm(current);
    expect(valid.status).toBe(204);
    expect(valid.headers.get('access-control-allow-origin')).toBe(appOrigin);
    expect(valid.headers.get('access-control-allow-credentials')).toBe('true');
    expect(valid.headers.get('set-cookie')).toBeNull();
    expect(valid.body).toBe('');
    for (const invalid of [
      await confirm(cookieOf(bootstrap)),
      await confirm(current, expiresAt - 1),
      await confirm(current, expiresAt, 'https://other.example.test'),
      await confirm(''),
    ]) {
      expect(invalid.status).toBe(403);
      expect(invalid.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(activitySignals).toBe(1);
    const renewal = await request('/__openmaic_renew', {
      method: 'POST',
      headers: { cookie: current, origin: appOrigin, 'content-type': 'text/plain' },
      body: 'replacement-ticket',
    });
    const fresh = cookieOf(renewal);
    expect((await confirm(fresh)).status).toBe(403);
    const owner = JSON.parse(renewal.body);
    expect((await confirm(fresh, owner.expiresAt, appOrigin, owner.receipt)).status).toBe(204);
    expect(resolve).toHaveBeenCalledOnce();
    expect(activitySignals).toBe(1);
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
      backendStatus = status;
      expect((await request('/__openmaic_activity', { method: 'POST', headers })).status).toBe(
        status,
      );
      expect(activitySignals).toBe(0);
      expect(
        (await request('/ws', { headers: { cookie, connection: 'Upgrade', upgrade: 'websocket' } }))
          .status,
      ).toBe(status);
      backendStatus = 200;
      expect((await request('/__openmaic_activity', { method: 'POST', headers })).status).toBe(204);
      expect(activitySignals).toBe(1);
    },
  );
  it('fails closed with retryable status for network or invalid backend responses', async () => {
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
});
