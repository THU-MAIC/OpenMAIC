/**
 * Core's own HTTP routes on the Runtime's listener, over real connections: with no web server in
 * front of it, and through the web server that serves the pages.
 */
import { createHmac } from 'node:crypto';
import http, { type ClientRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const preview = vi.hoisted(() => ({ open: vi.fn(), target: vi.fn() }));
vi.mock('@/lib/server/sandbox/service', () => ({
  SandboxService: { openPreviewConnection: preview.open, previewTarget: preview.target },
}));

import en from '@/lib/i18n/locales/en-US.json';
import { webFront } from '@/lib/server/web-front';
import type { RuntimeHttpRoute } from '@/runtime/extensions';
import { coreRoutes } from '@/runtime/routes';
import { json, type HandlerTable } from '@/runtime/server/handler';

import { startTestRuntime } from '../../helpers/web-runtime';
import { startPublicGateway } from '../../helpers/web-server';

const ACCESS_CODE = 'demo-code-that-is-long-enough';
const GATEWAY_KEY = 'g'.repeat(40);

let closing: Array<() => Promise<unknown>> = [];
async function serve(httpRoutes: RuntimeHttpRoute[] = [], handlers: HandlerTable = {}) {
  const gateway = await startPublicGateway({ httpRoutes }, handlers);
  closing.push(gateway.close);
  return gateway;
}

/** A Runtime of its own, and a web server whose requests go through its front. */
async function serveBehindWebServer() {
  const runtime = await startTestRuntime();
  const server = http.createServer((req, res) => {
    void webFront(req, res, () => res.end('page'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closing.push(
    () => runtime.close(),
    () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  );
  return { port: (server.address() as AddressInfo).port };
}

const at = (path: string, init?: RequestInit) => new Request(`http://localhost${path}`, init);
const post = (path: string, body: unknown, headers = {}) =>
  at(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  for (const name of [
    'ACCESS_CODE',
    'DATABASE_URL',
    'OWNER_SINGLE_USER',
    'OPENMAIC_APP_ORIGIN',
    'TRUST_PROXY_HEADERS',
  ]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('OPENMAIC_PREVIEW_GATEWAY_KEY', GATEWAY_KEY);
  preview.open.mockReset();
  preview.target.mockReset();
});
afterEach(async () => {
  for (const close of closing.reverse()) await close();
  closing = [];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the access code', () => {
  it('unlocks the API with the cookie its verification sets', async () => {
    vi.stubEnv('ACCESS_CODE', ACCESS_CODE);
    const { send } = await serve();
    const status = async (cookie = '') =>
      (await send(at('/api/access-code/status', { headers: { cookie } }))).json();
    expect(await status()).toMatchObject({ enabled: true, authenticated: false });
    expect((await send(at('/api/agent/runtime'))).status).toBe(401);

    const refused = await send(post('/api/access-code/verify', { code: 'wrong' }));
    expect(refused.status).toBe(401);
    expect(refused.headers.get('set-cookie') ?? '').not.toContain('openmaic_access');

    const verified = await send(post('/api/access-code/verify', { code: ACCESS_CODE }));
    expect(verified.status).toBe(200);
    const set = verified.headers.getSetCookie().find((one) => one.startsWith('openmaic_access='))!;
    expect(set).toMatch(/; HttpOnly/);
    const cookie = set.split(';', 1)[0]!;
    const [issued, signature] = decodeURIComponent(cookie.split('=')[1]!).split('.');
    expect(signature).toBe(createHmac('sha256', ACCESS_CODE).update(issued!).digest('hex'));

    expect(await status(cookie)).toMatchObject({ enabled: true, authenticated: true });
    expect((await send(at('/api/agent/runtime', { headers: { cookie } }))).status).not.toBe(401);
    expect(
      (await send(at('/api/agent/runtime', { headers: { cookie: `${cookie}0` } }))).status,
    ).toBe(401);
  });

  it('is off without one', async () => {
    const { send } = await serve();
    expect(await (await send(at('/api/access-code/status'))).json()).toMatchObject({
      enabled: false,
      authenticated: false,
    });
  });
});

describe('core routes', () => {
  it('answer 405 with what they take, and 404 for those that are gone', async () => {
    const { send } = await serve();
    const wrong = await send(at('/api/access-code/verify'));
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('POST');
    for (const path of ['/api/pbl/v3', '/api/pbl/v3/events', '/api/nothing']) {
      expect((await send(at(path))).status, path).toBe(404);
    }
  });

  it('load, each with a handler for its method', async () => {
    const { readdirSync } = await import('node:fs');
    const modules = readdirSync('runtime/routes').filter((name) => name !== 'index.ts');
    for (const name of modules) {
      const route = await import(`../../../runtime/routes/${name.slice(0, -3)}.ts`);
      const methods = Object.keys(route).filter((key) => /^[A-Z]+$/.test(key));
      expect(methods.length, name).toBeGreaterThan(0);
    }
    expect(new Set(coreRoutes.map(({ method, pattern }) => `${method} ${pattern}`)).size).toBe(
      coreRoutes.length,
    );
  });

  it('are shadowed by a host, which can go on to them', async () => {
    const { send } = await serve([
      {
        method: 'POST',
        pattern: '/api/access-code/verify',
        handler: () => Response.json({ host: true }),
      },
      {
        method: 'GET',
        pattern: '/api/access-code/status',
        handler: async (_request, _params, next) => {
          const core = await next();
          return Response.json({ ...(await core.json()), host: true });
        },
      },
      {
        method: 'GET',
        pattern: '/api/persistence/assets/{assetId}/content',
        handler: (_request, { assetId }) => new Response(`host ${assetId}`),
      },
      {
        method: 'POST',
        pattern: '/api/sandbox/preview/resolve',
        handler: () => new Response('host resolver'),
      },
      {
        method: 'POST',
        pattern: '/api/sandbox/preview/tunnel',
        rawHandler: (_req, res) => void res.end('host tunnel'),
      },
    ]);
    expect(await (await send(post('/api/access-code/verify', {}))).json()).toEqual({ host: true });
    expect(await (await send(at('/api/access-code/status'))).json()).toMatchObject({
      enabled: false,
      host: true,
    });
    const asset = await send(at('/api/persistence/assets/a1/content'));
    expect(await asset.text()).toBe('host a1');
    const resolved = await send(post('/api/sandbox/preview/resolve', {}));
    expect(await resolved.text()).toBe('host resolver');
    const tunnel = await send(post('/api/sandbox/preview/tunnel', {}));
    expect(await tunnel.text()).toBe('host tunnel');
  });
});

describe.each([
  ['the Runtime itself', () => serve()],
  ['the web server in front of it', () => serveBehindWebServer()],
])('the sandbox gateway, over %s', (_name, start) => {
  const signed = (text: string) => {
    const at = String(Date.now());
    return `${at}.${createHmac('sha256', GATEWAY_KEY).update(`${at}.${text}`).digest('hex')}`;
  };

  /** A request whose body stays open until the test ends it. */
  function open(port: number, path: string, headers: Record<string, string>) {
    let asked!: ClientRequest;
    const answer = new Promise<IncomingMessage>((resolve, reject) => {
      asked = http
        .request({ host: '127.0.0.1', port, path, method: 'POST', headers }, resolve)
        .on('error', reject);
      asked.flushHeaders();
    });
    return { asked, answer };
  }

  it('tunnels in both directions at once, whatever the access code', async () => {
    vi.stubEnv('ACCESS_CODE', ACCESS_CODE);
    const { port } = await start();
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const close = vi.fn(async () => {});
    preview.open.mockResolvedValue({
      output: new ReadableStream<Uint8Array>({ start: (controller) => void (output = controller) }),
      write: async (bytes: Uint8Array) => output.enqueue(Buffer.from(`echo ${Buffer.from(bytes)}`)),
      close,
    });
    const descriptor = JSON.stringify({ ticket: 'ticket', host: 'a.localhost' });
    const { asked, answer } = open(port, '/api/sandbox/preview/tunnel', {
      'x-openmaic-preview-request': descriptor,
      'x-openmaic-preview-gateway': signed(descriptor),
    });
    // The answer is here before any of the body is.
    const response = await answer;
    expect(response.statusCode).toBe(200);
    expect(response.headers['set-cookie']).toBeUndefined();
    const pieces = response.iterator({ destroyOnReturn: false });
    const next = async () => (await pieces.next()).value as Buffer;
    expect([...(await next())]).toEqual([1]);
    for (const text of ['one', 'two']) {
      asked.write(text);
      expect(String(await next())).toBe(`echo ${text}`);
    }
    expect(preview.open).toHaveBeenCalledWith('ticket', 'a.localhost', expect.any(AbortSignal));
    // The gateway goes away: so does the connection to the sandbox.
    asked.destroy();
    response.on('error', () => {});
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
  });

  it('resolves a signed request only, whatever the access code', async () => {
    vi.stubEnv('ACCESS_CODE', ACCESS_CODE);
    const { port } = await start();
    preview.target.mockResolvedValue({ url: 'https://sandbox.example' });
    const body = JSON.stringify({ ticket: 'ticket', host: 'a.localhost' });
    const ask = async (signature: string) => {
      const { asked, answer } = open(port, '/api/sandbox/preview/resolve', {
        'x-openmaic-preview-gateway': signature,
      });
      asked.end(body);
      const response = await answer;
      let text = '';
      for await (const chunk of response) text += chunk;
      return { status: response.statusCode, text };
    };
    expect(await ask(signed(body))).toEqual({
      status: 200,
      text: JSON.stringify({ url: 'https://sandbox.example' }),
    });
    expect((await ask(signed('something else'))).status).toBe(403);
    expect(preview.target).toHaveBeenCalledOnce();
  });
});

describe('where a plan’s provider sends the browser back to', () => {
  it.each([
    ['/auth/callback', 'chatgpt-plan'],
    ['/oauth/olive/callback', 'olive'],
  ])('%s finishes the sign-in with the address it was opened with', async (path, plan) => {
    vi.stubEnv('DATABASE_URL', 'postgres://callback.invalid/openmaic');
    vi.stubEnv('ACCESS_CODE', ACCESS_CODE);
    const asked = vi.fn();
    const { send } = await serve([], {
      completePlanSignIn: async ({ params, body }) => {
        asked(params.plan, body);
        return json<'completePlanSignIn'>(200, { outcome: 'connected', locale: 'en-US' });
      },
    });
    const response = await send(at(`${path}?code=c&state=s`));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toContain(en.settings.chatgptPlan.callbackComplete);
    expect(asked).toHaveBeenCalledWith(plan, {
      address: expect.stringMatching(
        new RegExp(`^http://localhost(:\\d+)?${path}\\?code=c&state=s$`),
      ),
    });
  });

  it('is no page for an unknown plan', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://callback.invalid/openmaic');
    const { send } = await serve();
    expect((await send(at('/oauth/nobody/callback?state=s'))).status).toBe(404);
  });
});
