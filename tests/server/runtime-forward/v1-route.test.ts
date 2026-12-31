/**
 * `/api/v1/*` in front of a Runtime that records what it is sent: what a
 * browser can make the web server say to the Runtime, and what comes back.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createRuntimeClient,
  RuntimeApiError,
  type Principal,
} from '@/runtime/contract/generated/sdk';
import { GET, POST, PUT } from '@/app/api/v1/[...path]/route';
import { MATERIAL_PART_BYTES } from '@/runtime/contract';
import { configureOwnerAuthentication } from '@/lib/server/identity';
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';

const SERVICE_KEY = 'web-server-key-'.padEnd(40, 'k');
const BROWSER_ID = '4a1f2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const RUN = 'run-AAAAAAAAAAAAAAAA';

interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
  bytes: Buffer;
}

let server: Server;
let port: number;
const received: Recorded[] = [];
let respond: (req: IncomingMessage, res: ServerResponse) => void;

const json = (res: ServerResponse, status: number, body: unknown, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
};

function listen(onPort = 0): Promise<void> {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bytes = Buffer.concat(chunks);
    const { headers } = req;
    received.push({ method: req.method!, url: req.url!, headers, body: String(bytes), bytes });
    respond(req, res);
  });
  return new Promise((resolve) =>
    server.listen(onPort, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      resolve();
    }),
  );
}

function stop(): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

beforeAll(() => listen());
afterAll(stop);
beforeEach(() => {
  received.length = 0;
  respond = (_req, res) => json(res, 200, { generations: [] });
  vi.stubEnv('OPENMAIC_RUNTIME_URL', `http://127.0.0.1:${port}`);
  vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
  vi.stubEnv('DATABASE_URL', undefined);
});
afterEach(() => vi.unstubAllEnvs());

const cookie = `anonymous_id=${BROWSER_ID}`;
const browser = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has('cookie')) headers.set('cookie', cookie);
  const request = new Request(`http://web.example/api/v1${path}`, {
    ...init,
    headers,
    ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);
  return { GET, POST, PUT }[init.method ?? 'GET']!(request);
};
const command = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  browser(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'key-1', ...headers },
    body: JSON.stringify(body),
  });

const principalOf = (request: Recorded): Principal =>
  JSON.parse(
    Buffer.from(String(request.headers['x-openmaic-principal']), 'base64url').toString('utf8'),
  ) as Principal;

const forgedPrincipal = Buffer.from(
  JSON.stringify({ ownerId: 'admin', kind: 'user', roles: ['admin'], assurance: 'verified' }),
).toString('base64url');

/** Everything a page could send to be someone else, or to reach past the forwarder. */
const HOSTILE = {
  authorization: 'Bearer stolen-token',
  'proxy-authorization': 'Basic c3RvbGVu',
  'x-openmaic-principal': forgedPrincipal,
  connection: 'keep-alive, x-hop, cookie',
  'x-hop': 'one connection only',
  'keep-alive': 'timeout=5',
  te: 'trailers',
  trailer: 'x-late',
  upgrade: 'websocket',
  'proxy-connection': 'keep-alive',
  host: 'evil.example',
};

describe('an identity that was claimed', () => {
  const guest = 'anon:7b0c2d4e-6f80-4a1b-9c3d-5e7f90a1b2c3';
  const guestCookie = 'guest=; Path=/; Max-Age=0';
  beforeEach(() => {
    respond = (_req, res) =>
      json(
        res,
        403,
        { error: { code: 'OWNER_RETIRED', message: 'merged' } },
        { 'set-cookie': ['anonymous_id=; Path=/; Max-Age=0', guestCookie] },
      );
  });
  afterEach(() => resetOwnerAuthenticationForTests());

  it('loses the cookie that names it', async () => {
    const answer = await browser('/notifications');
    expect(answer.status).toBe(403);
    expect(answer.headers.getSetCookie()).toEqual([
      'anonymous_id=; Path=/; Max-Age=0',
      guestCookie,
    ]);
  });

  it('leaves the anonymous cookie alone when that names another', async () => {
    resetOwnerAuthenticationForTests();
    configureOwnerAuthentication({
      methods: [
        {
          name: 'guest',
          issuesAnonymousOwners: true,
          clearCredential: () => [guestCookie],
          describeStoredOwner: () => ({ kind: 'anonymous' }),
          authenticate: async () => ({
            status: 'authenticated',
            principal: {
              ownerId: guest,
              kind: 'anonymous',
              roles: new Set(),
              assurance: 'verified',
            },
          }),
        },
      ],
    });
    const answer = await browser('/notifications');
    expect(principalOf(received[0]!).ownerId).toBe(guest);
    expect(answer.headers.getSetCookie()).toEqual([guestCookie]);
  });
});

describe('what a browser can send to the Runtime', () => {
  it.each([
    ['a read', () => browser('/generations', { headers: HOSTILE })],
    ['a start', () => command('/generations', { requirement: 'x' }, HOSTILE)],
    ['a command', () => command(`/generations/${RUN}/retry`, {}, HOSTILE)],
    ['a stream', () => browser('/notifications', { headers: HOSTILE })],
  ])('never its own credentials, principal or connection headers: %s', async (_name, send) => {
    await (await send()).text();
    const [request] = received;
    expect(received).toHaveLength(1);
    expect(request!.headers.authorization).toBe(`Bearer ${SERVICE_KEY}`);
    expect(principalOf(request!)).toEqual({
      ownerId: `anon:${BROWSER_ID}`,
      kind: 'anonymous',
      roles: expect.any(Array),
      assurance: expect.any(String),
    });
    for (const name of [
      'proxy-authorization',
      'x-hop',
      'te',
      'trailer',
      'upgrade',
      'proxy-connection',
    ]) {
      expect(request!.headers).not.toHaveProperty(name);
    }
    expect(request!.headers.host).toBe(`127.0.0.1:${port}`);
    expect(JSON.stringify(request)).not.toMatch(/stolen|c3RvbGVu|admin|evil/);
  });

  it('gives admitted commands the page’s non-credential headers without cookies, and other calls none', async () => {
    const forwarded = {
      'x-host-tenant': 'school-7',
      'accept-language': 'de',
      'user-agent': 'browser/1',
    };
    const headers = {
      cookie: `${cookie}; host_session=abc`,
      ...forwarded,
    };
    await command('/generations', { requirement: 'x' }, headers);
    await command(`/generations/${RUN}/confirm-outline`, { outlineRevision: 1 }, headers);
    await command(`/generations/${RUN}/retry`, {}, headers);
    await command('/courses/course-1/exports', { format: 'course-package' }, headers);
    await command(`/generations/${RUN}/cancel`, {}, headers);
    await browser('/generations', { headers });
    const [start, confirm, retry, exported, cancel, list] = received;
    for (const asked of [start!, confirm!, retry!, exported!]) {
      expect(asked.headers).toMatchObject(forwarded);
      expect(asked.headers).not.toHaveProperty('cookie');
    }
    for (const other of [cancel!, list!]) {
      expect(other.headers).not.toHaveProperty('cookie');
      expect(other.headers).not.toHaveProperty('x-host-tenant');
    }
    expect(cancel!.headers['idempotency-key']).toBe('key-1');
  });

  it('only operations of the contract, with their own parameters', async () => {
    for (const path of [
      '/admin',
      '/generations/x/y/z',
      '/../health',
      '/generations/%2e%2e%2fx/a',
    ]) {
      const response = await browser(path);
      expect(response.status, path).toBe(404);
    }
    const wrongMethod = await browser('/notifications', { method: 'POST' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('GET');
    expect(received).toHaveLength(0);

    await browser('/notifications?afterSeq=7&token=x');
    expect(received[0]!.url).toBe('/v1/notifications?afterSeq=7');
    // An encoded id cannot become another path.
    const escaped = await browser(`/generations/${encodeURIComponent('a/../../b?c')}/snapshot`);
    expect(escaped.status).toBe(404);
    expect(received).toHaveLength(1);
  });

  it('no change from another site’s page, with or without a key', async () => {
    const form = await browser('/generations', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'idempotency-key': 'k' },
      body: '{"requirement":"x"}',
    });
    expect(form.status).toBe(403);
    for (const site of ['cross-site', 'same-site', 'none']) {
      const response = await command(`/generations/${RUN}/cancel`, {}, { 'sec-fetch-site': site });
      expect(response.status).toBe(403);
      const call = await browser('/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': site },
        body: '{}',
      });
      expect(call.status).toBe(403);
    }
    const textCall = await browser('/speech', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    });
    expect(textCall.status).toBe(403);
    expect(received).toHaveLength(0);
    respond = (_req, res) => json(res, 202, {});
    const own = await command('/generations', {}, { 'sec-fetch-site': 'same-origin' });
    expect(own.status).toBe(202);
    const ownCall = await browser('/speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: '{}',
    });
    expect(ownCall.status).toBe(202);
    expect(received.at(-1)!.headers).not.toHaveProperty('idempotency-key');
  });

  it('the bytes of a part as they are, up to its size, and nothing else of the request', async () => {
    const part = (body: BodyInit) =>
      browser('/materials/m1/parts/2', {
        method: 'PUT',
        headers: { ...HOSTILE, 'content-type': 'text/html' },
        body,
      });
    respond = (_req, res) => json(res, 200, { number: 2 });
    const bytes = new Uint8Array(MATERIAL_PART_BYTES).fill(0xff);
    expect((await part(bytes)).status).toBe(200);
    const [request] = received;
    expect(request).toMatchObject({ method: 'PUT', url: '/v1/materials/m1/parts/2' });
    expect(request!.bytes.equals(bytes)).toBe(true);
    expect(request!.headers['content-type']).toBe('application/octet-stream');
    expect(request!.headers.authorization).toBe(`Bearer ${SERVICE_KEY}`);
    expect(request!.headers).not.toHaveProperty('x-hop');
    expect((await part(new Uint8Array(MATERIAL_PART_BYTES + 1))).status).toBe(413);
    expect(received).toHaveLength(1);
  });

  it('the JSON of a PUT that takes JSON, as JSON', async () => {
    respond = (_req, res) => json(res, 200, { position: null });
    const body = JSON.stringify({ sceneId: 'p1', actionIndex: 0 });
    const response = await browser('/courses/c1/progress', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(response.status).toBe(200);
    expect(received[0]).toMatchObject({ method: 'PUT', url: '/v1/courses/c1/progress' });
    expect(received[0]!.headers['content-type']).toBe('application/json');
    expect(received[0]!.bytes.toString()).toBe(body);
  });

  it('no body beyond the operation’s limit, declared or not', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let pulled = 0;
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(chunk);
        },
      });
    const headers = { 'content-type': 'application/json', 'idempotency-key': 'k' };
    const streamed = await browser('/generations', { method: 'POST', headers, body: endless() });
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(20);
    const declared = await browser('/generations', {
      method: 'POST',
      headers: { ...headers, 'content-length': String(1024 ** 3) },
      body: '{}',
    });
    expect(declared.status).toBe(413);
    expect(await declared.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(received).toHaveLength(0);
  });
});

describe('what comes back', () => {
  it('an anonymous identity, minted or renewed, on every answer', async () => {
    const cookieOf = (response: Response) =>
      response.headers.getSetCookie().find((value) => value.startsWith('anonymous_id='));
    expect(cookieOf(await browser('/generations'))).toContain(BROWSER_ID);
    expect(cookieOf(await browser('/nothing'))).toContain(BROWSER_ID);
    const fresh = await browser('/generations', { headers: { cookie: 'other=1' } });
    const minted = /^anonymous_id=([^;]+)/.exec(cookieOf(fresh)!)![1]!;
    expect(minted).not.toBe(BROWSER_ID);
    expect(principalOf(received.at(-1)!).ownerId).toBe(`anon:${minted}`);
    respond = (_req, res) => json(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'x' } });
    expect(cookieOf(await browser('/generations'))).toContain(BROWSER_ID);
  });

  it('a host’s refusal as it was made, with its headers', async () => {
    respond = (_req, res) =>
      json(
        res,
        402,
        { error: { code: 'HOST_REFUSED', message: 'Out of credit' } },
        { 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'], 'x-topup': '/billing', 'retry-after': '9' },
      );
    const response = await command('/generations', { requirement: 'x' });
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({
      error: { code: 'HOST_REFUSED', message: 'Out of credit' },
    });
    expect(response.headers.get('x-topup')).toBe('/billing');
    expect(response.headers.getSetCookie()).toEqual(
      expect.arrayContaining(['a=1; Path=/', 'b=2; Path=/']),
    );
    // Not the service key, whatever the Runtime says.
    expect(JSON.stringify([...response.headers])).not.toContain(SERVICE_KEY);
  });

  it.each([
    ['a start', '/generations'],
    ['a start of media', '/generations/media'],
    ['a confirmation', `/generations/${RUN}/confirm-outline`],
    ['a Retry', `/generations/${RUN}/retry`],
    ['an export', '/courses/course-1/exports'],
  ])('a host’s 401 for %s, with the cookies that renew the sign-in', async (_name, path) => {
    const error = { code: 'SIGN_IN_AGAIN', message: 'Your session ended' };
    respond = (_req, res) =>
      json(res, 401, { error }, { 'set-cookie': ['host_session=; Path=/; Max-Age=0', 'b=2'] });
    const response = await command(path);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error });
    expect(response.headers.getSetCookie()).toEqual(
      expect.arrayContaining(['host_session=; Path=/; Max-Age=0', 'b=2']),
    );
  });

  it('503 while the Runtime is away or refuses the key, and its answers again after that', async () => {
    const unavailable = { error: { code: 'RUNTIME_UNAVAILABLE', message: expect.any(String) } };
    const previous = port;
    await stop();
    const away = await browser('/generations');
    expect(away.status).toBe(503);
    expect(away.headers.get('retry-after')).toBe('5');
    expect(await away.json()).toEqual(unavailable);

    await listen(previous);
    // The Runtime's own refusal, and that of a proxy in front of it.
    for (const refuse of [
      (res: ServerResponse) =>
        json(
          res,
          401,
          { error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } },
          { 'www-authenticate': 'Bearer' },
        ),
      (res: ServerResponse) => {
        res.writeHead(401, { 'www-authenticate': 'Basic', 'content-type': 'text/html' });
        res.end('<p>Log in</p>');
      },
    ]) {
      respond = (_req, res) => refuse(res);
      for (const send of [
        () => browser('/generations'),
        () => command(`/generations/${RUN}/retry`),
      ]) {
        const refused = await send();
        expect(refused.status).toBe(503);
        expect(refused.headers.get('www-authenticate')).toBeNull();
        expect(await refused.json()).toEqual(unavailable);
      }
    }

    respond = (_req, res) => json(res, 200, { generations: [] });
    expect((await browser('/generations')).status).toBe(200);
  });

  it('a 401 of the operation itself, such as an account that has to sign in', async () => {
    const error = {
      code: 'PROVIDER_ACTION_REQUIRED',
      message: 'Sign in',
      reason: 'not-connected',
      messageKey: 'settings.chatgptPlan.connectInSettings',
    };
    respond = (_req, res) => json(res, 401, { error });
    const response = await browser('/plans/chatgpt-plan/models');
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error });
  });

  it('nothing about a plan to a page of another site', async () => {
    for (const site of ['cross-site', 'same-site', 'none']) {
      const refused = await browser('/providers/mine/shop', {
        headers: { 'sec-fetch-site': site },
      });
      expect(refused.status).toBe(403);
    }
    expect(received).toEqual([]);
    const own = { headers: { 'sec-fetch-site': 'same-origin' } };
    expect((await browser('/providers/mine/shop', own)).status).toBe(200);
    // Only plans are asked for with a credential of the owner.
    const linked = { headers: { 'sec-fetch-site': 'same-site' } };
    expect((await browser('/generations', linked)).status).toBe(200);
  });

  it('nothing from another address the Runtime redirects to', async () => {
    respond = (_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${port}/elsewhere` });
      res.end();
    };
    expect((await browser('/generations')).status).toBe(503);
    expect(received).toHaveLength(1);
  });

  it('a file as it arrives, with the headers it was given', async () => {
    let upstream!: ServerResponse;
    respond = (_req, res) => {
      upstream = res;
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="a.pdf"',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      });
      res.write(new Uint8Array([0, 255]));
    };
    const response = await browser('/materials/m1/content');
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="a.pdf"',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    const reader = response.body!.getReader();
    // Before the Runtime has sent the rest: nothing collects the file on the way.
    expect(Buffer.from((await reader.read()).value!)).toEqual(Buffer.from([0, 255]));
    upstream.end(new Uint8Array([7]));
    expect(Buffer.from((await reader.read()).value!)).toEqual(Buffer.from([7]));
    expect((await reader.read()).done).toBe(true);
  });

  it('a stream frame by frame, until the browser leaves', async () => {
    let upstream!: ServerResponse;
    const closed = new Promise<void>((resolve) => {
      respond = (_req, res) => {
        upstream = res;
        res.once('close', resolve);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
        });
        res.write('id: 1\nevent: a\ndata: {}\n\n');
      };
    });
    const leave = new AbortController();
    const response = await browser(`/generations/${RUN}/events`, {
      headers: { accept: 'text/event-stream', 'last-event-id': '41' },
      signal: leave.signal,
    });
    expect(received[0]!.headers['last-event-id']).toBe('41');
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('cache-control')).toContain('no-transform');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    const reader = response.body!.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    // Each frame arrives while the stream is open, not when it ends.
    expect(await next()).toContain('id: 1');
    upstream.write('id: 2\nevent: b\ndata: {}\n\n');
    expect(await next()).toContain('id: 2');
    leave.abort();
    await closed;
  });
});

it('answers the generated SDK as the Runtime does', async () => {
  const client = createRuntimeClient({
    baseUrl: '/api',
    fetch: (url, init) => {
      const request = new Request(new URL(String(url), 'http://web.example'), init);
      request.headers.set('cookie', cookie);
      return init?.method === 'POST' ? POST(request) : GET(request);
    },
  });
  expect(await client.listGenerations()).toEqual({ generations: [] });
  respond = (_req, res) => json(res, 409, { error: { code: 'RUN_STATE_CONFLICT', message: 'No' } });
  const error = await client.cancelGeneration({ id: RUN, idempotencyKey: 'k' }).catch((e) => e);
  expect(error).toBeInstanceOf(RuntimeApiError);
  expect(error).toMatchObject({ status: 409, code: 'RUN_STATE_CONFLICT', message: 'No' });
});

it('keeps project reads and commands behind the same-origin browser boundary', async () => {
  const path = '/pbl-studies/' + BROWSER_ID + '/file?path=main.py';
  const headers = { 'x-openmaic-sandbox': '1' };
  const refused = await browser(path);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: { code: 'SANDBOX_CSRF' } });
  expect(
    (await browser(path, { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status,
  ).toBe(403);
  expect(
    (
      await command(
        '/pbl-studies',
        { courseId: 'c', sceneId: 's' },
        { ...headers, origin: 'https://other.example' },
      )
    ).status,
  ).toBe(403);
  expect(received).toHaveLength(0);
  expect((await browser(path, { headers })).status).toBe(200);
  expect(received[0]?.url).toBe('/v1' + path);
});

it('forwards caller headers without cookies only for project commands that can start teaching', async () => {
  const path = '/pbl-studies/' + BROWSER_ID;
  const headers = { 'x-openmaic-sandbox': '1', 'x-client-channel': 'browser' };
  for (const action of [
    'launch',
    'message',
    'submit',
    'confirm-task',
    'continue-milestone',
    'enter-scenario',
    'finish-act',
    'resume-step',
  ]) {
    await command(`${path}/${action}`, { revision: 1 }, headers);
    const sent = received.at(-1)!;
    expect(sent.url).toBe(`/v1${path}/${action}`);
    expect(sent.headers['x-client-channel']).toBe('browser');
    expect(sent.headers.cookie).toBeUndefined();
  }
  for (const action of ['restart', 'prepare']) {
    await command(`${path}/${action}`, { revision: 1 }, headers);
    expect(received.at(-1)!.headers['x-client-channel']).toBeUndefined();
  }
});

it('passes the checked page origin to application previews without the browser cookie', async () => {
  const origin = 'http://web.example';
  const response = await command(
    '/pbl-studies/' + BROWSER_ID + '/application/frontend',
    {},
    {
      'x-openmaic-sandbox': '1',
      origin,
    },
  );
  expect(response.status).toBe(200);
  expect(received[0]?.headers.origin).toBe(origin);
  expect(received[0]?.headers.cookie).toBeUndefined();
});

describe('the sandbox settings', () => {
  const change = (headers: Record<string, string>, body = '{"revision":0,"reset":true}') =>
    browser('/sandbox-settings/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openmaic-sandbox': '1', ...headers },
      body,
    });
  const read = (headers: Record<string, string>) => browser('/sandbox-settings', { headers });

  it.each([
    ['a read without the header of the page', () => read({})],
    [
      'a read of another site',
      () => read({ 'x-openmaic-sandbox': '1', 'sec-fetch-site': 'cross-site' }),
    ],
    ['a change without the header', () => change({ 'x-openmaic-sandbox': '' })],
    ['a change of another origin', () => change({ origin: 'https://other.example' })],
    ['a change of another site', () => change({ 'sec-fetch-site': 'cross-site' })],
    ['a change that a form can send', () => change({ 'content-type': 'text/plain' })],
  ])('refuse %s, and send nothing on', async (_, send) => {
    const response = await send();
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe('SANDBOX_CSRF');
    expect(received).toEqual([]);
  });

  it('go through for the page itself', async () => {
    const page = { 'x-openmaic-sandbox': '1', 'sec-fetch-site': 'same-origin' };
    expect((await read(page)).status).toBe(200);
    expect((await change(page)).status).toBe(200);
    expect(received.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'GET /v1/sandbox-settings',
      'POST /v1/sandbox-settings/update',
    ]);
  });

  it('cap what a change may hold', async () => {
    const body = JSON.stringify({ revision: 0, x: 'x'.repeat(70_000) });
    expect((await change({}, body)).status).toBe(413);
    expect(received).toEqual([]);
  });
});
