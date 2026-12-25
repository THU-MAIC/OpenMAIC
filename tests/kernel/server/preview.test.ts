/**
 * Previews and the API on one port, over real sockets: a client that sends any Host it
 * likes, the Runtime's listener, and an application. Only the sandbox between the Runtime
 * and the application is a stand-in; the grants are real.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo, type Socket } from 'node:net';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sandboxConflict, SandboxError } from '@/lib/sandbox/errors';
import { PREVIEW_GRANT_TTL_MS } from '@/lib/sandbox/preview-policy';
import { issuePreviewGrant, verifyPreviewGrant } from '@/lib/server/sandbox/preview';
import { encodePrincipal } from '@/runtime/contract/generated/sdk';
import { getCapabilities } from '@/runtime/handlers/capabilities';
import { listen, type RuntimeListener } from '@/runtime/server/http';
import type { PreviewService } from '@/runtime/server/preview';
import { serviceKeyIdentity } from '@/runtime/server/service-key';

const SERVICE_KEY = 's'.repeat(40);
const API_HEADERS = {
  authorization: `Bearer ${SERVICE_KEY}`,
  'x-openmaic-principal': encodePrincipal({
    ownerId: 'owner',
    kind: 'user',
    roles: [],
    assurance: 'verified',
  }),
};
const LARGE = randomBytes(15 * 1024 * 1024);
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

let runtime: RuntimeListener;
let port: number;
let application: http.Server;
let applicationPort: number;
let ended: boolean;
let transport: 'sdk' | 'native';
let connections: Set<Socket>;
let seen: http.IncomingMessage[];

const target = (expiresAt: number) => ({
  expiresAt,
  appOrigin: 'http://localhost:3000',
  ...(transport === 'sdk'
    ? { transport, url: `http://127.0.0.1:${applicationPort}` }
    : {
        transport,
        url: 'https://sandbox.example.test',
        headers: { 'e2b-traffic-access-token': 'provider-token' },
      }),
});
const previews = {
  previewTarget: vi.fn<PreviewService['previewTarget']>(),
  openPreviewConnection: vi.fn<PreviewService['openPreviewConnection']>(),
};

function answer(req: http.IncomingMessage, res: http.ServerResponse) {
  seen.push(req);
  const { pathname } = new URL(req.url!, 'http://application.invalid');
  switch (pathname) {
    case '/large':
      return void Readable.from([LARGE]).pipe(res);
    case '/slow':
      res.write('first');
      return void setTimeout(() => res.end(' second'), 300);
    case '/stream':
      return void res.write('open');
    case '/cut':
      res.writeHead(200, { 'content-length': '100' });
      return void res.write('part', () => res.destroy());
    case '/echo':
      return void req.pipe(res);
    case '/read':
      return void req.resume().once('end', () => res.end('read'));
    case '/cookies':
      return void res
        .writeHead(200, {
          'set-cookie': [
            'session=1; Domain=localhost; Path=/',
            'openmaic_preview=stolen; Path=/',
            'openmaic_preview =stolen; Path=/',
          ],
          'clear-site-data': '"cookies"',
          'access-control-allow-origin': '*',
          'service-worker-allowed': '/',
          'x-access-token': 'application-secret',
          connection: 'x-hop',
          'x-hop': 'dropped',
          'x-own': 'kept',
        })
        .end('ok');
    case '/redirect':
      return void res.writeHead(302, { location: '/next?a=1#b' }).end();
    case '/leave':
      return void res.writeHead(302, { location: 'https://elsewhere.example/' }).end();
    default:
      return void res.end(`application ${req.method} ${req.url}`);
  }
}

beforeEach(async () => {
  ended = false;
  transport = 'sdk';
  connections = new Set();
  seen = [];
  previews.previewTarget.mockReset().mockImplementation(async (ticket, host) => {
    const grant = verifyPreviewGrant(ticket, host);
    if (ended) throw sandboxConflict('Preview environment is unavailable or access was revoked.');
    return target(grant.expiresAt);
  });
  previews.openPreviewConnection.mockReset().mockImplementation(async (ticket, host, signal) => {
    verifyPreviewGrant(ticket, host);
    const socket = net.connect(applicationPort, '127.0.0.1');
    await once(socket, 'connect');
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    signal.addEventListener('abort', () => socket.destroy(), { once: true });
    return {
      output: Readable.toWeb(socket) as ReadableStream<Uint8Array>,
      write: (data) =>
        new Promise((resolve, reject) =>
          socket.write(data, (error) => (error ? reject(error) : resolve())),
        ),
      close: async () => void socket.destroy(),
    };
  });
  application = http.createServer(answer);
  application.on('upgrade', (_req, socket) => {
    socket.on('error', () => {});
    socket.on('end', () => socket.end());
    // Speaks first, then answers.
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhello;',
    );
    socket.on('data', (data) => socket.write(`echo ${data};`));
  });
  application.listen(0, '127.0.0.1');
  await once(application, 'listening');
  applicationPort = (application.address() as AddressInfo).port;
  runtime = await listen(
    {
      authenticator: {
        localToken: 'local-token-for-tests',
        localOwner: () => ({
          ownerId: 'local',
          kind: 'user',
          roles: new Set(),
          assurance: 'verified',
        }),
        identity: serviceKeyIdentity(SERVICE_KEY),
      },
      handlers: {
        getCapabilities,
        // Shows that the body arrived.
        createFolder: async (request) => ({
          kind: 'error',
          status: 409,
          error: { code: 'CONFLICT', message: JSON.stringify(request.body) },
        }),
      },
      previews,
    },
    '127.0.0.1',
    0,
  );
  port = runtime.address.port;
  vi.stubEnv('OPENMAIC_SECRET_KEY', 'test-only-secret-'.repeat(3));
  vi.stubEnv('OPENMAIC_APP_ORIGIN', 'http://localhost:3000');
  vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', `http://{id}.localhost:${port}`);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await runtime.close();
  application.closeAllConnections();
  await new Promise((done) => application.close(done));
  vi.unstubAllEnvs();
});

const input = {
  ownerId: 'owner',
  environmentId: '12345678-1234-1234-1234-123456789012',
  port: 8000,
};
function open(epoch = 0) {
  const url = new URL(issuePreviewGrant({ ...input, epoch }).url);
  const ticket = url.hash.slice(1);
  return {
    host: url.host,
    origin: url.origin,
    ticket,
    headers: { host: url.host, origin: url.origin, cookie: `openmaic_preview=${ticket}` },
  };
}

function start(
  path: string,
  headers: http.OutgoingHttpHeaders | string[],
  init: http.RequestOptions = {},
) {
  // No agent: every request has a connection of its own.
  return http.request({ host: '127.0.0.1', port, path, headers, agent: false, ...init });
}
async function responseTo(req: http.ClientRequest, body?: string | Buffer) {
  req.end(body);
  const [res] = (await once(req, 'response')) as [http.IncomingMessage];
  return res;
}
async function ask(
  path: string,
  headers: http.OutgoingHttpHeaders | string[],
  init: http.RequestOptions = {},
  body?: string | Buffer,
) {
  const res = await responseTo(start(path, headers, init), body);
  return { status: res.statusCode, headers: res.headers, body: await text(res) };
}

/** The raw bytes of a WebSocket: its frames mean nothing to the Runtime. */
async function connectSocket(headers: http.OutgoingHttpHeaders, path = '/ws') {
  const req = start(path, { ...headers, connection: 'Upgrade', upgrade: 'websocket' });
  req.end();
  const socket = await new Promise<{ socket: Socket; head: Buffer } | number>((resolve, reject) => {
    req.once('upgrade', (_res, socket, head) => resolve({ socket: socket as Socket, head }));
    req.once('response', (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.once('error', reject);
  });
  if (typeof socket === 'number') return { status: socket };
  let received = String(socket.head);
  socket.socket.on('data', (data) => (received += data));
  socket.socket.on('error', () => {});
  const closed = new Promise<void>((resolve) => socket.socket.once('close', () => resolve()));
  return { status: 101, socket: socket.socket, received: () => received, closed };
}

describe('a preview on the port of the Runtime', () => {
  it('exchanges its ticket and shows the page of the application', async () => {
    const { host, origin, ticket } = open();
    expect((await ask('/__openmaic_preview', { host })).body).toContain('Opening preview');
    expect((await ask('/', { host })).status).toBe(403);
    const authorized = await ask(
      '/__openmaic_authorize',
      { host, origin, 'content-type': 'application/json' },
      { method: 'POST' },
      JSON.stringify({ ticket }),
    );
    expect(authorized.status).toBe(200);
    const cookie = authorized.headers['set-cookie']!.at(-1)!.split(';')[0];
    expect(await ask('/page?a=1', { host, cookie })).toMatchObject({
      status: 200,
      body: 'application GET /page?a=1',
      headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
  });

  it('tells the service what each request is for', async () => {
    const { host, origin, ticket, headers } = open();
    const post = { method: 'POST' };
    previews.previewTarget.mockImplementation(async (t, h, _activity, document, bootstrap) => ({
      expiresAt: verifyPreviewGrant(t, h).expiresAt,
      appOrigin: 'http://localhost:3000',
      transport: 'document',
      ...(document && !bootstrap && { html: '<!doctype html>page' }),
    }));
    const shell = { host, origin, 'content-type': 'application/json' };
    const authorized = await ask('/__openmaic_authorize', shell, post, JSON.stringify({ ticket }));
    expect(JSON.parse(authorized.body)).toMatchObject({ standaloneDocument: true });
    expect(authorized.body).not.toContain('<!doctype');
    expect(previews.previewTarget).toHaveBeenLastCalledWith(ticket, host, false, true, true);
    expect((await ask('/?__openmaic_document=1', headers)).body).toBe('<!doctype html>page');
    expect(previews.previewTarget).toHaveBeenLastCalledWith(ticket, host, false, true, false);
    const owner = { host, origin: 'http://localhost:3000', 'content-type': 'text/plain' };
    expect((await ask('/__openmaic_renew', owner, post, ticket)).status).toBe(200);
    expect(previews.previewTarget).toHaveBeenLastCalledWith(ticket, host, false, true, false);
    previews.previewTarget.mockResolvedValue(target(Date.now() + 60_000));
    const { activityKey } = JSON.parse(authorized.body);
    const input = { ...headers, 'x-openmaic-preview-activity': activityKey };
    expect((await ask('/__openmaic_activity', input, post)).status).toBe(204);
    expect(previews.previewTarget).toHaveBeenLastCalledWith(ticket, host, true, false, false);
    await ask('/page', headers);
    expect(previews.previewTarget).toHaveBeenLastCalledWith(ticket, host, false, false, false);
  });

  it.each([429, 500, 502, 503, 504, undefined])(
    'keeps a failure of the service retryable without its diagnostics (%s)',
    async (status) => {
      previews.previewTarget.mockRejectedValue(
        status
          ? new SandboxError('SANDBOX_UNAVAILABLE', status, 'private diagnostic')
          : new Error('private diagnostic'),
      );
      const response = await ask('/', open().headers);
      expect(response.status).toBe(status ?? 503);
      expect(response.body).not.toContain('diagnostic');
      expect(response.headers['cache-control']).toBe('no-store');
      expect((await connectSocket(open().headers)).status).toBe(status ?? 503);
    },
  );

  it('filters what the application and the browser learn about each other', async () => {
    const { headers, origin } = open();
    const response = await ask('/cookies', {
      ...headers,
      cookie: `own=1; ${headers.cookie}`,
      connection: 'x-private',
      'x-private': '1',
      'x-forwarded-for': '10.0.0.1',
      'x-openmaic-principal': 'someone',
      'e2b-traffic-access-token': 'forged',
      'x-access-token': 'forged',
      referer: origin + '/',
      authorization: 'Bearer of-the-application',
    });
    expect(response.headers).toMatchObject({
      'set-cookie': ['session=1; Path=/'],
      'x-own': 'kept',
    });
    for (const name of [
      'clear-site-data',
      'access-control-allow-origin',
      'service-worker-allowed',
      'x-access-token',
      'x-hop',
    ])
      expect(response.headers).not.toHaveProperty(name);
    expect(seen[0].headers).toEqual({
      host: `127.0.0.1:${applicationPort}`,
      origin: `http://127.0.0.1:${applicationPort}`,
      cookie: 'own=1',
      authorization: 'Bearer of-the-application',
      connection: 'keep-alive',
    });
    expect((await ask('/redirect', headers)).headers.location).toBe(origin + '/next?a=1#b');
    expect((await ask('/leave', headers)).status).toBe(502);
  });

  it('adds the token of the provider on the native transport only, for the application only', async () => {
    transport = 'native';
    vi.spyOn(https, 'request').mockImplementation(((url: URL, options: http.RequestOptions) => {
      expect(url.href).toBe('https://sandbox.example.test/cookies');
      return http.request({
        ...options,
        host: '127.0.0.1',
        port: applicationPort,
        path: url.pathname,
        agent: false,
      });
    }) as typeof https.request);
    const response = await ask('/cookies', open().headers);
    expect(response.status).toBe(200);
    expect(seen[0].headers['e2b-traffic-access-token']).toBe('provider-token');
    expect(seen[0].headers.host).toBe('sandbox.example.test');
    expect(JSON.stringify(response)).not.toContain('provider-token');
    expect(previews.openPreviewConnection).not.toHaveBeenCalled();
  });

  it('carries a WebSocket in both directions', async () => {
    const { headers } = open();
    const ws = await connectSocket(headers);
    expect(ws.status).toBe(101);
    ws.socket!.write('one');
    await expect.poll(ws.received!).toBe('hello;echo one;');
    ws.socket!.write('two');
    await expect.poll(ws.received!).toBe('hello;echo one;echo two;');
    ws.socket!.destroy();
    await expect.poll(() => connections.size).toBe(0);
    // Another page cannot open one.
    expect((await connectSocket({ ...headers, origin: 'http://localhost:3000' })).status).toBe(403);
    const { origin: _origin, ...withoutOrigin } = headers;
    expect((await connectSocket(withoutOrigin)).status).toBe(403);
  });

  it('refuses a wrong, an expired and a foreign token', async () => {
    const mine = open();
    const other = open(1);
    const both = async (cookie: string) => {
      const headers = { ...mine.headers, cookie };
      expect((await ask('/', headers)).status).toBe(403);
      expect((await connectSocket(headers)).status).toBe(403);
    };
    const [payload, signature] = mine.ticket.split('.');
    await both(`openmaic_preview=${payload}.${signature.slice(0, -2)}xx`);
    await both(`openmaic_preview=${payload}`);
    await both(`openmaic_preview=${other.ticket}`);
    await both('');
    // Two are ambiguous.
    await both(`${mine.headers.cookie}; openmaic_preview=${other.ticket}`);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + PREVIEW_GRANT_TTL_MS });
    await both(mine.headers.cookie);
    expect(seen).toEqual([]);
    expect(connections.size).toBe(0);
  });

  it('passes a large answer on unchanged, also to a slow reader', async () => {
    const { headers } = open();
    const res = await responseTo(start('/large', headers));
    // The rest waits in the sockets and the Runtime meanwhile.
    await new Promise((done) => setTimeout(done, 300));
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    expect(digest(Buffer.concat(chunks))).toBe(digest(LARGE));
  });

  it('takes a body up to 16 MiB', async () => {
    const { headers } = open();
    const post = { method: 'POST' };
    const res = await responseTo(start('/echo', headers, post), LARGE);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    expect(digest(Buffer.concat(chunks))).toBe(digest(LARGE));
    const announced = { ...headers, 'content-length': 16 * 1024 * 1024 + 1 };
    const refused = start('/echo', announced, post);
    refused.on('error', () => {});
    refused.flushHeaders();
    expect(((await once(refused, 'response')) as [http.IncomingMessage])[0].statusCode).toBe(413);
    refused.destroy();
    // One that does not say how long it is.
    const chunked = start('/read', { ...headers, 'transfer-encoding': 'chunked' }, post);
    chunked.on('error', () => {});
    chunked.write(LARGE);
    chunked.write(Buffer.alloc(2 * 1024 * 1024));
    expect(((await once(chunked, 'response')) as [http.IncomingMessage])[0].statusCode).toBe(413);
    chunked.destroy();
  });

  it('passes a slow answer on as it arrives, and closes one that breaks off', async () => {
    const { headers } = open();
    const res = await responseTo(start('/slow', headers));
    const [first] = await once(res, 'data');
    expect(String(first)).toBe('first');
    expect(await text(res)).toBe(' second');
    await expect(ask('/cut', headers)).rejects.toThrow('aborted');
  });

  it('opens the connection for the grant of the request, and closes it with the request', async () => {
    const { headers, host, ticket } = open();
    const req = start('/stream', headers);
    const res = await responseTo(req);
    await once(res, 'data');
    expect(previews.openPreviewConnection).toHaveBeenCalledExactlyOnceWith(
      ticket,
      host,
      expect.any(AbortSignal),
    );
    expect(connections.size).toBe(1);
    req.destroy();
    await expect.poll(() => connections.size).toBe(0);
  });

  it('reports used-up connections as 429 and any other failure to connect as 502', async () => {
    const { headers } = open();
    previews.openPreviewConnection.mockRejectedValueOnce(
      new SandboxError('SANDBOX_PREVIEW_CAPACITY', 429, 'private diagnostic'),
    );
    const full = await ask('/', headers);
    expect(full.status).toBe(429);
    expect(full.body).toContain('Close unused previews');
    previews.openPreviewConnection.mockRejectedValueOnce(new Error('private diagnostic'));
    const failed = await ask('/', headers);
    expect(failed.status).toBe(502);
    expect(failed.body).not.toContain('diagnostic');
  });

  it('closes the open connections of a preview that ended, and only those', async () => {
    const { headers } = open();
    const ws = await connectSocket(headers);
    await expect.poll(ws.received!).toBe('hello;');
    const res = await responseTo(start('/stream', headers));
    res.on('error', () => {});
    const streamClosed = new Promise((resolve) => res.once('close', resolve));
    res.resume();
    // The first check finds it open.
    await expect.poll(() => previews.previewTarget.mock.calls.length, { timeout: 7000 }).toBe(4);
    expect(ws.socket!.destroyed || res.destroyed).toBe(false);
    ended = true;
    await Promise.all([ws.closed, streamClosed]);
    await expect.poll(() => connections.size).toBe(0);
    expect((await ask('/', headers)).status).toBe(403);
    expect((await ask('/v1/capabilities', API_HEADERS)).status).toBe(200);
  }, 20_000);

  it('ends the open previews when the Runtime stops', async () => {
    const { headers } = open();
    const ws = await connectSocket(headers);
    const res = await responseTo(start('/stream', headers));
    res.on('error', () => {});
    const streamClosed = new Promise((resolve) => res.once('close', resolve));
    res.resume();
    // One whose grant is still being checked, and an upgrade refused to a client that stays.
    const { promise: checking, resolve: checked } = Promise.withResolvers<never>();
    previews.previewTarget.mockReturnValueOnce(checking);
    const waiting = net.connect(port, '127.0.0.1');
    waiting.write(
      `GET /ws HTTP/1.1\r\nHost: ${headers.host}\r\nOrigin: ${headers.origin}\r\nCookie: ${headers.cookie}\r\n` +
        'Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
    );
    waiting.on('error', () => {});
    const waitingClosed = once(waiting, 'close');
    waiting.resume();
    const refused = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    refused.on('error', () => {});
    refused.write(
      `GET / HTTP/1.1\r\nHost: ${headers.host.toUpperCase()}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    );
    await once(refused, 'data');
    await expect.poll(() => previews.previewTarget.mock.calls.length).toBe(3);

    const started = Date.now();
    await runtime.close();
    expect(Date.now() - started).toBeLessThan(5_000);
    await Promise.all([ws.closed, streamClosed, waitingClosed]);
    checked(undefined as never);
    await expect.poll(() => connections.size).toBe(0);
    expect(previews.openPreviewConnection).toHaveBeenCalledTimes(2);
    refused.destroy();
  });
});

describe('which host a request is for', () => {
  it('never lets a preview reach the API, whatever its path and credentials', async () => {
    const { headers, host } = open();
    const refused = await ask('/v1/capabilities', { ...API_HEADERS, host });
    expect(refused.status).toBe(403);
    expect(refused.headers['content-type']).toBe('text/plain');
    // With its cookie the path is the application's own.
    expect((await ask('/v1/capabilities', { ...API_HEADERS, ...headers })).body).toBe(
      'application GET /v1/capabilities',
    );
    expect(seen[0].headers).not.toHaveProperty('x-openmaic-principal');
    // A request target that names another host changes nothing.
    const absolute = await ask(`http://127.0.0.1:${port}/v1/capabilities`, {
      ...API_HEADERS,
      host,
    });
    expect(absolute.status).toBe(403);
  });

  it('never lets another host reach a preview', async () => {
    const { headers, host, origin, ticket } = open();
    const api = { ...headers, host: `127.0.0.1:${port}` };
    for (const path of ['/__openmaic_preview', '/__openmaic_authorize', '/', `${origin}/`]) {
      expect((await ask(path, api)).status).toBe(401);
      expect((await ask(path, { ...api, ...API_HEADERS })).status).toBe(404);
    }
    // Nor does a WebSocket: the API answers what it would answer without the offer.
    expect((await connectSocket(api)).status).toBe(401);
    expect((await connectSocket({ ...api, ...API_HEADERS })).status).toBe(404);
    expect((await connectSocket({ ...api, ...API_HEADERS }, '/v1/capabilities')).status).toBe(200);
    expect(previews.previewTarget).not.toHaveBeenCalled();
    // Nor does a header that a proxy would set.
    const forwarded = { ...api, 'x-forwarded-host': host, forwarded: `host="${host}"` };
    expect((await ask(`/?${ticket}`, forwarded)).status).toBe(401);
  });

  it('ignores an offer to upgrade a request for the API', async () => {
    const offer = {
      connection: 'Upgrade, HTTP2-Settings',
      upgrade: 'h2c',
      'http2-settings': 'AAEAAEAAAAIAAAABAAMAAABkAAQBAAAAAAUAAEAA',
    };
    const same = async (path: string, headers: Record<string, string>, body?: string) => {
      const init = { method: body ? 'POST' : 'GET' };
      const [plain, offered] = [
        await ask(path, headers, init, body),
        await ask(path, { ...headers, ...offer }, init, body),
      ];
      for (const response of [plain, offered]) {
        delete response.headers.date;
        delete response.headers.connection;
        delete response.headers['keep-alive'];
      }
      expect(offered).toEqual(plain);
      return offered;
    };
    expect((await same('/v1/capabilities', API_HEADERS)).status).toBe(200);
    expect((await same('/v1/capabilities', {})).status).toBe(401);
    const command = {
      ...API_HEADERS,
      'content-type': 'application/json',
      'idempotency-key': 'upgrade-offer',
    };
    const body = JSON.stringify({ name: 'x'.repeat(100) });
    const created = await same('/v1/folders', command, body);
    expect(created.status).toBe(409);
    expect(JSON.parse(created.body).error.message).toBe(body);
    // A preview has the connection to itself, and still takes a WebSocket only.
    expect((await ask('/', { ...open().headers, ...offer })).status).toBe(403);
  });

  it('refuses another spelling of the host of a preview, for either', async () => {
    const { headers, host } = open();
    const name = host.split(':')[0];
    for (const spelling of [
      host.toUpperCase(),
      host.replace('localhost', 'LocalHost'),
      `${name}.:${port}`,
      `${name}.`,
      name,
      `${name}:${port + 1}`,
      `${name}:`,
    ]) {
      const variant = { ...API_HEADERS, ...headers, host: spelling };
      expect((await ask('/v1/capabilities', variant)).status, spelling).toBe(403);
      expect((await connectSocket(variant)).status, spelling).toBe(403);
    }
    expect(previews.previewTarget).not.toHaveBeenCalled();
  });

  it('refuses a repeated host', async () => {
    const { headers, host } = open();
    const pairs = Object.entries({ ...API_HEADERS, cookie: headers.cookie }).flat();
    const api = `127.0.0.1:${port}`;
    for (const [first, second] of [
      [host, api],
      [api, host],
      [host, host],
      [api, api],
    ]) {
      const raw = ['Host', first, 'Host', second, ...pairs];
      expect((await ask('/v1/capabilities', raw)).status).toBe(403);
    }
    expect(previews.previewTarget).not.toHaveBeenCalled();
  });

  it('takes a request without a host for the API, which asks for its credentials', async () => {
    const send = async (request: string) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.write(request);
      return text(socket);
    };
    const { cookie } = open().headers;
    expect(await send(`GET / HTTP/1.0\r\nCookie: ${cookie}\r\n\r\n`)).toContain(' 401 ');
    // HTTP/1.1 requires one.
    expect(await send(`GET / HTTP/1.1\r\nCookie: ${cookie}\r\n\r\n`)).toContain(' 400 ');
    expect(previews.previewTarget).not.toHaveBeenCalled();
  });

  it('answers every other host as the API, configured previews or not', async () => {
    const { host } = open();
    const others = ['localhost', `x.localhost:${port}`, 'openmaic.example.com', '[::1]'];
    for (const name of others)
      expect((await ask('/v1/capabilities', { ...API_HEADERS, host: name })).status).toBe(200);
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', '');
    for (const name of [...others, host])
      expect((await ask('/__openmaic_preview', { host: name })).status).toBe(401);
  });

  it('goes by the public address behind the proxy of a deployment', async () => {
    vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://openmaic.example.com');
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'https://{id}.preview.example.net');
    const { headers, host } = open();
    expect(host).toMatch(/^[0-9a-f-]{36}\.preview\.example\.net$/);
    const cookie = `__Host-${headers.cookie}`;
    expect((await ask('/page', { ...headers, cookie })).body).toBe('application GET /page');
    expect((await ask('/page', { ...headers, cookie, host: `${host}:443` })).status).toBe(403);
    expect((await ask('/', { host: 'preview.example.net' })).status).toBe(401);
  });
});
