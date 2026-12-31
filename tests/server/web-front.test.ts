/**
 * The web server's front (`lib/server/web-front.ts`) before a Runtime that records what it is
 * sent: which requests go on to Next and which to the Runtime, with what, and what comes back.
 */
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostProxy } from '@/lib/host/types';
import zhCN from '@/lib/i18n/locales/zh-CN.json';
import { getCurrentRequestHeaders } from '@/lib/server/http';

const host = vi.hoisted(() => ({ proxy: vi.fn<HostProxy>() }));
vi.mock('@/host/proxy', () => ({ hostProxy: host.proxy }));

import { webFront } from '@/lib/server/web-front';
import { withWebServerEntry } from '@/runtime/server/web-server-entry';

const SERVICE_KEY = 'k'.repeat(40);
const servers: Server[] = [];

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  port = 0,
): Promise<Server & { port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  servers.push(server);
  return Object.assign(server, { port: (server.address() as AddressInfo).port });
}
const stop = (server: Server) => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
};

interface Answer {
  status: number;
  headers: IncomingMessage['headers'];
  text: string;
}
function send(
  port: number,
  path: string,
  { method = 'GET', headers = {}, body = '' }: http.RequestOptions & { body?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    http
      .request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
        res.on('error', reject);
      })
      .on('error', reject)
      .end(body);
  });
}

const received: Array<{ req: IncomingMessage; body: string }> = [];
let respond: (req: IncomingMessage, res: ServerResponse) => void;
let runtime: Server & { port: number };
let web: Server & { port: number };
let toNext: (req: IncomingMessage, res: ServerResponse) => void;

const record = async (req: IncomingMessage, res: ServerResponse) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  received.push({ req, body });
  respond(req, res);
};

beforeEach(async () => {
  received.length = 0;
  respond = (_req, res) => void res.end('runtime');
  toNext = (_req, res) => void res.end('page');
  host.proxy.mockReset();
  runtime = await listen(record);
  web = await listen((req, res) => void webFront(req, res, () => toNext(req, res)));
  for (const name of ['ACCESS_CODE', 'DATABASE_URL', 'OWNER_SINGLE_USER', 'TRUST_PROXY_HEADERS']) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('OPENMAIC_RUNTIME_URL', `http://127.0.0.1:${runtime.port}`);
  vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map(stop));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('a request to the web server', () => {
  it('goes to the Runtime for the API and the account callbacks, and to Next for the rest', async () => {
    for (const path of [
      '/api/health',
      '/api/v1/courses?limit=1',
      '/auth/callback?state=s',
      '/oauth/minimax/callback',
    ]) {
      expect((await send(web.port, path)).text, path).toBe('runtime');
      expect(received.at(-1)!.req.url).toBe(path);
    }
    for (const path of ['/', '/classroom/a', '/apis', '/oauth/x', '/_next/static/a.js']) {
      expect((await send(web.port, path)).text, path).toBe('page');
    }
    expect(received).toHaveLength(4);
  });

  it('arrives as it was sent, with the service key and the host it named', async () => {
    const answer = await send(web.port, '/api/anything', {
      method: 'POST',
      headers: {
        host: 'site.example',
        'content-type': 'text/plain',
        'x-custom': 'kept',
        'x-openmaic-web-server-key': 'forged',
        'x-openmaic-web-host': 'forged.example',
      },
      body: 'payload',
    });
    expect(answer.status).toBe(200);
    const [{ req, body }] = received as [(typeof received)[0]];
    expect({ method: req.method, body }).toEqual({ method: 'POST', body: 'payload' });
    expect(req.headers).toMatchObject({
      'x-custom': 'kept',
      'content-type': 'text/plain',
      'x-openmaic-web-server-key': SERVICE_KEY,
      'x-openmaic-web-host': 'site.example',
    });
  });

  it('gets the Runtime’s answer whole, redirects and all cookies included', async () => {
    respond = (_req, res) => {
      res.writeHead(307, { location: 'https://files.example/a', 'set-cookie': ['a=1', 'b=2'] });
      res.end();
    };
    const answer = await send(web.port, '/api/file');
    expect(answer.status).toBe(307);
    expect(answer.headers.location).toBe('https://files.example/a');
    expect(answer.headers['set-cookie']).toEqual(expect.arrayContaining(['a=1', 'b=2']));
  });

  it('is through the gate first, for a page and for the API', async () => {
    vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
    expect((await send(web.port, '/api/v1/courses')).status).toBe(401);
    expect(received).toHaveLength(0);
    let seen: string | null | undefined;
    toNext = (req, res) => {
      seen = getCurrentRequestHeaders()?.get('cookie');
      expect(req.headers.cookie).toBe(seen);
      res.end('page');
    };
    const page = await send(web.port, '/', {
      headers: { accept: 'text/html', 'sec-fetch-dest': 'document' },
    });
    expect(page.text).toBe('page');
    const [cookie] = page.headers['set-cookie']!;
    expect(cookie).toMatch(/^anonymous_id=/);
    // The page it is for already has the new owner.
    expect(seen).toBe(cookie!.split(';', 1)[0]);
  });

  it('is changed or ended by the host’s proxy', async () => {
    host.proxy.mockImplementation((request) => {
      if (new URL(request.url).pathname === '/closed') return new Response('No', { status: 451 });
      const requestHeaders = new Headers(request.headers);
      requestHeaders.set('x-tenant', 'school-7');
      return { requestHeaders, setCookies: ['tenant=7'], anonymousOwner: false };
    });
    expect(await send(web.port, '/closed')).toMatchObject({ status: 451, text: 'No' });
    const answer = await send(web.port, '/api/anything');
    expect(answer.headers['set-cookie']).toEqual(['tenant=7']);
    expect(received[0]!.req.headers['x-tenant']).toBe('school-7');
  });
});

describe('without a Runtime that takes its key', () => {
  it('answers 503 in the shape of the route, and works again after that', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { port } = runtime;
    const expectUnavailable = async () => {
      const contract = await send(web.port, '/api/v1/courses');
      expect(contract.status).toBe(503);
      expect(contract.headers['retry-after']).toBe('5');
      expect(contract.headers['www-authenticate']).toBeUndefined();
      expect(JSON.parse(contract.text)).toMatchObject({ error: { code: 'RUNTIME_UNAVAILABLE' } });
      const other = await send(web.port, '/api/generate-classroom/job-1');
      expect(other.status).toBe(503);
      expect(JSON.parse(other.text)).toMatchObject({
        success: false,
        errorCode: 'RUNTIME_UNAVAILABLE',
      });
    };
    await stop(runtime);
    await expectUnavailable();
    expect((await send(web.port, '/')).text).toBe('page');

    runtime = await listen(record, port);
    respond = (_req, res) => void res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
    await expectUnavailable();

    respond = (_req, res) => void res.end('back');
    expect((await send(web.port, '/api/v1/courses')).text).toBe('back');
  });
});

describe('a sign-in that comes back while the Runtime is away', () => {
  it.each(['/auth/callback', '/oauth/olive/callback'])(
    'is told so on a translated page at %s, without blaming the provider',
    async (path) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await stop(runtime);
      const answer = await send(web.port, `${path}?code=private-code&state=private-state`, {
        headers: { 'accept-language': 'zh-CN' },
      });
      expect(answer.status).toBe(503);
      expect(answer.headers['retry-after']).toBe('5');
      expect(answer.headers['content-type']).toContain('text/html');
      expect(answer.headers['referrer-policy']).toBe('no-referrer');
      expect(answer.text).toContain(zhCN.errors.RUNTIME_UNAVAILABLE);
      // It takes the code out of the address bar.
      expect(answer.text).toContain('history.replaceState');
      expect(answer.text).not.toMatch(/private-code|private-state/);
    },
  );
});

describe('a private Runtime', () => {
  const answering = (name: string) => () => (req: IncomingMessage, res: ServerResponse) =>
    void res.end(
      JSON.stringify({ name, host: req.headers.host, raw: req.rawHeaders.join(' ').toLowerCase() }),
    );

  it('takes a browser’s request only with the key of the web server, and shows it to nobody', async () => {
    const entry = withWebServerEntry(
      SERVICE_KEY,
      answering('browser') as never,
      answering('direct') as never,
    );
    const { port } = await listen(entry(new Set(), () => false));
    const ask = async (headers: Record<string, string>) =>
      JSON.parse((await send(port, '/', { headers })).text);
    const own = await ask({
      'x-openmaic-web-server-key': SERVICE_KEY,
      'x-openmaic-web-host': 'site.example',
    });
    expect(own).toMatchObject({ name: 'browser', host: 'site.example' });
    expect(own.raw).not.toContain('x-openmaic-web');
    for (const headers of [
      {},
      { 'x-openmaic-web-server-key': 'wrong', 'x-openmaic-web-host': 'site.example' },
    ]) {
      const other = await ask(headers as Record<string, string>);
      expect(other).toMatchObject({ name: 'direct', host: `127.0.0.1:${port}` });
      expect(other.raw).not.toContain('x-openmaic-web-server-key');
    }
  });
});

// Last: from here on it holds the requests of every server in this process.
describe('the preload of the web server', () => {
  it('holds the requests that come before the front', async () => {
    const early = await listen((_req, res) => void res.end('served'));
    const { setWebFront } = await import('@/launcher/web-front.mjs');
    let answered = false;
    const answer = send(early.port, '/').finally(() => (answered = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(answered).toBe(false);
    setWebFront(async (_req, res, next) => {
      res.setHeader('x-front', 'yes');
      next();
    });
    expect(await answer).toMatchObject({ text: 'served', headers: { 'x-front': 'yes' } });
  });
});
