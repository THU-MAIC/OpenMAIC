/**
 * The listener that serves browsers itself, over real connections: its gate,
 * the contract at `/api/v1/*`, a host's routes and the web app's files.
 */
import fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const check = vi.hoisted(() => ({ ms: 40 }));
vi.mock('@/lib/server/runtime-forward/stream-owner', async (original) => {
  const { whileOwnedBy, ...rest } =
    await original<typeof import('@/lib/server/runtime-forward/stream-owner')>();
  return {
    ...rest,
    // The real watch, asking more often than every 30 seconds.
    whileOwnedBy: (...[principal, req, body]: Parameters<typeof whileOwnedBy>) =>
      whileOwnedBy(principal, req, body, check.ms),
  };
});

import { AUDIO_BODY_BYTES } from '@/runtime/contract';
import { encodePrincipal } from '@/runtime/contract/generated/sdk';
import type { RuntimeIdentity, RuntimeWebExtensions } from '@/runtime/extensions';
import { getCapabilities } from '@/runtime/handlers/capabilities';
import { takeStreamSlot } from '@/runtime/handlers/stream-slot';
import { openRunStreamsOf } from '@/lib/server/generation/run/sse';
import { sseBody } from '@/runtime/server/sse';
import { createInProcessRuntime } from '@/runtime/server/in-process';
import { createGateway } from '@/runtime/server/gateway';
import { json, type HandlerTable } from '@/runtime/server/handler';
import { listenWith, type RuntimeListener } from '@/runtime/server/http';
import { serviceKeyIdentity } from '@/runtime/server/service-key';
import { createAccessToken } from '@/lib/server/access-token';
import { getCurrentRequestHeaders } from '@/lib/server/http';
import { configureOwnerAuthentication } from '@/lib/server/identity';
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';
import { callerScope } from '@/lib/server/service-calls/scope';

const SERVICE_KEY = 's'.repeat(40);
const LOCAL_TOKEN = 'local-token-for-tests';
const ACCESS_CODE = 'demo-code-that-is-long-enough';
const RUN = 'run-AAAAAAAAAAAAAAAA';
const forged = encodePrincipal({
  ownerId: 'admin',
  kind: 'user',
  roles: ['course:publish'],
  assurance: 'verified',
});
const noIdentity: RuntimeIdentity = {
  name: 'none',
  authenticatesRemoteCallers: false,
  authenticate: async () => ({ status: 'not-applicable' }),
};

let listener: RuntimeListener | undefined;
let base = '';
let directory: string;

interface Setup extends RuntimeWebExtensions {
  recordingReadMs?: number;
  uploadIdleMs?: number;
  handlers?: HandlerTable;
  isPublic?: boolean;
  identity?: RuntimeIdentity;
}

async function serve({
  uploadIdleMs,
  recordingReadMs,
  handlers = {},
  isPublic = true,
  identity,
  ...extensions
}: Setup = {}) {
  const factory = createGateway({
    recordingReadMs,
    uploadIdleMs,
    authenticator: {
      localToken: isPublic ? undefined : LOCAL_TOKEN,
      localOwner: () => ({
        ownerId: 'local',
        kind: 'user',
        roles: new Set(),
        assurance: 'verified',
      }),
      identity: identity ?? (isPublic ? noIdentity : serviceKeyIdentity(SERVICE_KEY)),
    },
    handlers: { getCapabilities, ...handlers },
    extensions,
    publicMode: isPublic ? { serviceKey: SERVICE_KEY } : undefined,
  });
  listener = await listenWith(factory, '127.0.0.1', 0);
  base = `http://127.0.0.1:${listener.address.port}`;
}

/** A request with exactly these headers, also those `fetch` keeps for itself. */
function send(
  target: string,
  { method = 'GET', headers = {}, body = '' } = {} as {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; headers: Headers; text: string }> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(base);
    const request = httpRequest({ hostname, port, path: target, method, headers }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => {
        const all = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          for (const one of [value ?? []].flat()) all.append(name, one);
        }
        resolve({ status: response.statusCode!, headers: all, text });
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

const signIn = (session: { ownerId?: string }) =>
  configureOwnerAuthentication({
    methods: [
      {
        name: 'session',
        authenticate: async () =>
          session.ownerId
            ? {
                status: 'authenticated',
                principal: {
                  ownerId: session.ownerId,
                  kind: 'user',
                  roles: new Set(),
                  assurance: 'verified',
                },
              }
            : { status: 'invalid' },
      },
    ],
  });

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-gateway-'));
  for (const name of [
    'ACCESS_CODE',
    'DATABASE_URL',
    'OWNER_SINGLE_USER',
    'PERSISTENCE_SHARED_OWNER_ID',
    'OWNER_ANONYMOUS_PREMINT',
    'OPENMAIC_APP_ORIGIN',
    'TRUST_PROXY_HEADERS',
    'ALLOWED_FRAME_ANCESTORS',
  ]) {
    vi.stubEnv(name, undefined);
  }
  resetOwnerAuthenticationForTests();
});
afterEach(async () => {
  await listener?.close(0);
  listener = undefined;
  resetOwnerAuthenticationForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

it('rejects oversized direct bodies with and without an announced length', async () => {
  await serve();
  vi.stubEnv('ACCESS_CODE', ACCESS_CODE);
  for (const chunked of [true, false]) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (chunked) headers['transfer-encoding'] = 'chunked';
    expect(
      (
        await send('/api/access-code/verify', {
          method: 'POST',
          headers,
          body: JSON.stringify({ code: 'x'.repeat(16 * 1024) }),
        })
      ).status,
    ).toBe(413);
  }
  vi.stubEnv('ACCESS_CODE', undefined);
  const pdf = await send('/api/parse-pdf', {
    method: 'POST',
    headers: {
      'content-length': String(52 * 1024 * 1024),
      'content-type': 'multipart/form-data; boundary=test',
    },
  });
  expect(pdf.status).toBe(413);
});

it('defaults dynamic responses to private, preserving explicit media policies', async () => {
  const policy = 'private, max-age=300, must-revalidate';
  await serve({
    httpRoutes: [
      {
        method: 'GET',
        pattern: '/api/classroom-media/*',
        handler: () => new Response('media', { headers: { 'cache-control': policy } }),
      },
    ],
  });
  for (const target of [
    '/api/access-code/status',
    '/api/stage-meta/demo',
    '/api/generate-classroom/demo',
  ]) {
    expect((await send(target)).headers.get('cache-control'), target).toBe('private, no-store');
  }
  expect((await send('/api/classroom-media/demo/file')).headers.get('cache-control')).toBe(policy);
});

it('releases admission once when the frame producer fails', async () => {
  const abort = new AbortController();
  const release = vi.fn(() => abort.abort());
  const frames = (async function* () {
    yield { frame: { type: 'ready' } };
    throw new Error('producer failed');
  })();
  const reader = sseBody(frames, abort.signal, release).getReader();
  await reader.read();
  await expect(reader.read()).rejects.toThrow('producer failed');
  expect(release).toHaveBeenCalledOnce();
});

it('cleans up an iterator admitted after the caller disconnected', async () => {
  const streams = new Set<AbortController>();
  const lookup = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  const cleanup = vi.fn(async () => ({ done: true as const, value: undefined }));
  const runtime = createInProcessRuntime(
    {
      authenticator: {
        localToken: LOCAL_TOKEN,
        identity: noIdentity,
        localOwner: () => ({
          ownerId: 'local',
          kind: 'user',
          roles: new Set(),
          assurance: 'verified',
        }),
      },
      handlers: {
        streamGenerationEvents: async () => {
          admitted.resolve();
          await lookup.promise;
          return {
            kind: 'stream',
            frames: { [Symbol.asyncIterator]: () => ({ next: cleanup, return: cleanup }) },
          };
        },
      },
    },
    streams,
    () => false,
  );
  const abort = new AbortController();
  const response = runtime.answer(
    new Request('http://localhost/v1/generations/' + RUN + '/events', {
      signal: abort.signal,
      headers: { authorization: 'Bearer ' + LOCAL_TOKEN },
    }),
  );
  await admitted.promise;
  abort.abort();
  lookup.resolve();
  await response;
  expect(streams.size).toBe(0);
  expect(cleanup).toHaveBeenCalledOnce();
});

describe('a public listener', () => {
  it('refuses the service key everywhere, whatever principal comes with it', async () => {
    await serve();
    const headers = {
      authorization: `Bearer ${SERVICE_KEY}`,
      'x-openmaic-principal': forged,
    };
    for (const target of ['/v1/capabilities', '/api/v1/capabilities', '/']) {
      expect((await send(target, { headers })).status).toBe(401);
    }
  });

  it('refuses the service key even where a host identity would take it', async () => {
    await serve({ identity: serviceKeyIdentity(SERVICE_KEY) });
    const headers = { authorization: `Bearer ${SERVICE_KEY}`, 'x-openmaic-principal': forged };
    expect((await send('/v1/capabilities', { headers })).status).toBe(401);
  });

  it('has no local token', async () => {
    await serve();
    for (const token of [LOCAL_TOKEN, 'undefined', '']) {
      const headers = { authorization: `Bearer ${token}` };
      expect((await send('/v1/capabilities', { headers })).status).toBe(401);
    }
  });

  it('drops a forged principal before anybody sees it', async () => {
    const seen: (string | null)[] = [];
    let raw: string[] = [];
    await serve({
      requestGate: (request) => void seen.push(request.headers.get('x-openmaic-principal')),
      httpRoutes: [
        {
          method: 'GET',
          pattern: '/raw',
          rawHandler: (req, res) => {
            raw = [...req.rawHeaders, String(req.headers['x-openmaic-principal'])];
            res.end();
          },
        },
      ],
    });
    signIn({ ownerId: 'user:ada' });
    const headers = { 'X-OpenMAIC-Principal': forged };
    const answer = await send('/api/v1/capabilities', { headers });
    expect(JSON.parse(answer.text).principal.ownerId).toBe('user:ada');
    await send('/raw', { headers });
    expect(seen).toEqual([null, null]);
    expect(raw).not.toContain(forged);
    expect(raw.at(-1)).toBe('undefined');
  });

  it('refuses a request that names no site it can have', async () => {
    await serve();
    expect((await send('http://other.example/api/health')).status).toBe(400);
    expect((await send('/', { headers: { host: 'a@b' } })).status).toBe(400);
  });
});

it('keeps the local token and the service key on a private listener', async () => {
  await serve({ isPublic: false });
  const local = await send('/v1/capabilities', {
    headers: { authorization: `Bearer ${LOCAL_TOKEN}` },
  });
  expect(JSON.parse(local.text).principal).toMatchObject({ ownerId: 'local', channel: 'local' });
  const service = await send('/v1/capabilities', {
    headers: { authorization: `Bearer ${SERVICE_KEY}`, 'x-openmaic-principal': forged },
  });
  expect(JSON.parse(service.text).principal).toMatchObject({ ownerId: 'admin' });
});

describe('the gate', () => {
  const post = (headers: Record<string, string>) => ({ method: 'POST', headers });

  it('refuses a write from another site, whatever the host changes', async () => {
    const handler = vi.fn(async () => new Response('written'));
    await serve({
      requestGate: () => ({ requestHeaders: new Headers(), skipAccessCode: true }),
      httpRoutes: [{ method: 'POST', pattern: '/api/write', handler }],
    });
    const refused: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { origin: 'https://evil.example' },
    ];
    for (const headers of refused) {
      expect((await send('/api/write', post(headers))).status).toBe(403);
    }
    expect(handler).not.toHaveBeenCalled();
    const accepted: Record<string, string>[] = [
      {},
      { 'sec-fetch-site': 'same-origin' },
      { 'sec-fetch-site': 'none' },
      { origin: base },
    ];
    for (const headers of accepted) {
      expect((await send('/api/write', post(headers))).status).toBe(200);
    }
  });

  it('answers a personal installation without a code only at its own address', async () => {
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    await serve();
    const headers = { host: 'rebound.example' };
    expect((await send('/api/v1/capabilities', { headers })).status).toBe(403);
    expect((await send('/api/health/ready', { headers })).status).toBe(503);
    expect((await send('/api/v1/capabilities')).status).toBe(200);
    vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://rebound.example');
    expect((await send('/api/v1/capabilities', { headers })).status).toBe(200);
  });

  it('asks for the access code on every API route but the exempt ones', async () => {
    vi.stubEnv('ACCESS_CODE', ACCESS_CODE);
    let skipAccessCode = false;
    await serve({
      requestGate: () => ({ skipAccessCode }),
      httpRoutes: [
        { method: 'GET', pattern: '/api/access-code/*', handler: () => new Response('status') },
      ],
    });
    const refused = await send('/api/v1/capabilities');
    expect(refused.status).toBe(401);
    expect(JSON.parse(refused.text).error.code).toBe('UNAUTHENTICATED');
    expect((await send('/api/access-code/status')).status).toBe(200);
    expect((await send('/api/health/ready')).status).toBe(503);
    // What a page starts with, before it can ask for the code. Nothing but reading it.
    expect((await send('/api/bootstrap')).status).toBe(200);
    expect((await send('/api/bootstrap', { method: 'POST' })).status).toBe(401);
    expect((await send('/api/bootstrap/x')).status).toBe(401);
    const cookie = `openmaic_access=${createAccessToken(ACCESS_CODE)}`;
    expect((await send('/api/v1/capabilities', { headers: { cookie } })).status).toBe(200);
    const other = `openmaic_access=${createAccessToken('another-code')}`;
    expect((await send('/api/v1/capabilities', { headers: { cookie: other } })).status).toBe(401);
    skipAccessCode = true;
    expect((await send('/api/v1/capabilities')).status).toBe(200);
  });

  it('refuses the deprecated provider headers', async () => {
    await serve();
    const answer = await send('/api/v1/capabilities', { headers: { 'x-api-key': 'k' } });
    expect(answer.status).toBe(400);
    expect(answer.text).toContain('x-api-key');
  });

  it('hides the workbench while it is off', async () => {
    fs.writeFileSync(path.join(directory, 'index.html'), 'app');
    const gate = await import('@/lib/workbench/entry-gate');
    const enabled = vi.spyOn(gate, 'isWorkbenchEntryEnabled').mockReturnValue(false);
    await serve({ staticDir: directory });
    expect((await send('/workbench/a')).status).toBe(404);
    enabled.mockReturnValue(true);
    expect((await send('/workbench/a')).status).toBe(200);
  });

  it('gives a page visit one anonymous owner, unless that is off', async () => {
    fs.writeFileSync(path.join(directory, 'index.html'), 'app');
    let current: string | null | undefined;
    await serve({
      staticDir: directory,
      renderHtmlHead: () => {
        current = getCurrentRequestHeaders()?.get('cookie');
        return '';
      },
    });
    const headers = { 'sec-fetch-dest': 'document' };
    const [cookie] = (await send('/', { headers })).headers.getSetCookie();
    expect(cookie).toMatch(/^anonymous_id=/);
    expect(cookie).toContain(current!);
    vi.stubEnv('OWNER_ANONYMOUS_PREMINT', 'false');
    expect((await send('/', { headers })).headers.getSetCookie()).toEqual([]);
  });

  it('puts what the host adds on every answer, and ends a request with its response', async () => {
    let end = false;
    await serve({
      requestGate: () =>
        end
          ? new Response(null, { status: 302, headers: { location: '/sign-in' } })
          : { responseHeaders: { 'referrer-policy': 'no-referrer' }, setCookies: ['a=1', 'b=2'] },
    });
    const answer = await send('/nothing');
    expect(answer.status).toBe(404);
    expect(answer.headers.get('referrer-policy')).toBe('no-referrer');
    expect(answer.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    end = true;
    expect((await send('/api/v1/capabilities')).headers.get('location')).toBe('/sign-in');
  });

  it('leaves the sandbox gateway routes alone, with a body still on its way', async () => {
    vi.stubEnv('ACCESS_CODE', ACCESS_CODE);
    const requestGate = vi.fn();
    await serve({
      requestGate,
      httpRoutes: [
        {
          method: 'POST',
          pattern: '/api/sandbox/preview/tunnel',
          rawHandler: (req, res) => void req.pipe(res),
        },
      ],
    });
    const { hostname, port } = new URL(base);
    const request = httpRequest({
      hostname,
      port,
      path: '/api/sandbox/preview/tunnel',
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    const echoed = new Promise<string>((resolve, reject) => {
      request.on('error', reject);
      request.on('response', (response) => {
        response.once('data', (chunk) => {
          request.end();
          response.resume();
          resolve(String(chunk));
        });
      });
    });
    // Answered while the request is still open.
    request.write('ping');
    expect(await echoed).toBe('ping');
    expect(requestGate).not.toHaveBeenCalled();
  });
});

it('knows the address the client asked for, and a proxy only when it is trusted', async () => {
  const seen: string[] = [];
  await serve({ requestGate: (request) => void seen.push(request.url) });
  const headers = {
    host: 'a.example',
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'b.example',
  };
  await send('/x?y=1', { headers });
  vi.stubEnv('TRUST_PROXY_HEADERS', 'true');
  await send('/x?y=1', { headers });
  expect(seen).toEqual(['http://a.example/x?y=1', 'https://b.example/x?y=1']);
});

describe('/api/v1', () => {
  const command = {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'key-1' },
  };

  it('runs an operation for the owner of the browser, in the scope of the caller', async () => {
    let scope: unknown;
    await serve({
      handlers: {
        createFolder: async ({ caller, body }) => {
          scope = callerScope()?.caller;
          return json<'createFolder'>(201, {
            id: 'f',
            name: `${caller.principal.ownerId} ${body.name}`,
          } as never);
        },
      },
    });
    signIn({ ownerId: 'user:ada' });
    const answer = await send('/api/v1/folders', { ...command, body: '{"name":"Plants"}' });
    expect(answer.text).toContain('user:ada Plants');
    expect(answer.status).toBe(201);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(scope).toEqual({ ownerId: 'user:ada' });
  });

  it('gives a new visitor the cookie of the owner it answered for', async () => {
    await serve();
    const answer = await send('/api/v1/capabilities');
    const [cookie] = answer.headers.getSetCookie();
    const { ownerId } = JSON.parse(answer.text).principal;
    expect(cookie).toContain(ownerId.replace(/^anon:/, ''));
  });

  it('takes JSON only, up to the limit of the operation', async () => {
    const createFolder = vi.fn(async () => json<'createFolder'>(201, {} as never));
    await serve({ handlers: { createFolder } });
    const form = { ...command, headers: { ...command.headers, 'content-type': 'text/plain' } };
    expect((await send('/api/v1/folders', { ...form, body: '{}' })).status).toBe(403);
    const large = await send('/api/v1/folders', {
      method: 'POST',
      headers: { ...command.headers, 'transfer-encoding': 'chunked' },
      body: JSON.stringify({ name: 'x'.repeat(8 * 1024 * 1024) }),
    }).catch((error: NodeJS.ErrnoException) => error);
    // Cut while it is still being sent: the client may see that before the answer.
    if (large instanceof Error) expect(large).toHaveProperty('code');
    else expect(large.status).toBe(413);
    expect(createFolder).not.toHaveBeenCalled();
  });

  it.each(['disconnect', 'timeout', 'trickle'])(
    'frees the recording budget on %s',
    async (cause) => {
      const transcribe = vi.fn(async () => json<'transcribe'>(200, { text: 'heard' }));
      await serve({
        uploadIdleMs: cause === 'timeout' ? 600 : undefined,
        recordingReadMs: cause === 'trickle' ? 600 : undefined,
        handlers: { transcribe },
      });
      // A body is read through this, from its first byte.
      const read = vi.spyOn(Readable.prototype, 'iterator');
      const target = '/api/v1/transcriptions';
      const headers = { 'content-type': 'application/json' };
      // Announced, and never sent whole.
      const open = Array.from({ length: 4 }, () => {
        const request = httpRequest(`${base}${target}`, {
          method: 'POST',
          headers: { ...headers, 'content-length': AUDIO_BODY_BYTES },
        });
        request.on('error', () => {});
        request.flushHeaders();
        return request;
      });
      const trickle =
        cause === 'trickle'
          ? setInterval(() => {
              for (const request of open) if (!request.destroyed) request.write(' ');
            }, 50)
          : undefined;
      try {
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
        const body = JSON.stringify({ audio: 'AAAA', mimeType: 'audio/webm' });
        const waiting = send(target, {
          method: 'POST',
          headers: { ...headers, 'content-length': String(body.length) },
          body,
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(read).toHaveBeenCalledTimes(4);
        if (cause === 'disconnect') open.pop()!.destroy();
        expect(JSON.parse((await waiting).text)).toEqual({ text: 'heard' });
        expect(read).toHaveBeenCalledTimes(5);
        expect(transcribe).toHaveBeenCalledOnce();
      } finally {
        clearInterval(trickle);
        for (const request of open) request.destroy();
      }
    },
  );

  it('asks for the page’s own header on sandbox operations, and reads plans for this site only', async () => {
    await serve();
    const read = (target: string, headers: Record<string, string>) => send(target, { headers });
    const own = { 'x-openmaic-sandbox': '1', 'sec-fetch-site': 'same-origin' };
    const refused = await read('/api/v1/sandbox-settings', { 'sec-fetch-site': 'same-origin' });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.text).error.code).toBe('SANDBOX_CSRF');
    expect(
      (await read('/api/v1/sandbox-settings', { ...own, 'sec-fetch-site': 'cross-site' })).status,
    ).toBe(403);
    expect((await read('/api/v1/sandbox-settings', own)).status).toBe(501);
  });

  it.each(['/v1', '/api/v1'])(
    'releases server-ended streams for one owner on %s',
    async (prefix) => {
      const owners = new Set<string>();
      await serve({
        isPublic: false,
        handlers: {
          streamGenerationEvents: async (context) => {
            owners.add(context.caller.principal.ownerId);
            return (
              takeStreamSlot(context) ?? {
                kind: 'stream',
                frames: (async function* () {
                  yield { frame: { type: 'caught_up' } as never };
                })(),
              }
            );
          },
        },
      });
      const headers: Record<string, string> = {};
      if (prefix === '/v1') headers.authorization = 'Bearer ' + LOCAL_TOKEN;
      else
        headers.cookie = (await send('/api/v1/capabilities')).headers
          .getSetCookie()[0]!
          .split(';')[0]!;
      for (let i = 0; i < 34; i++) {
        const response = await send(prefix + '/generations/' + RUN + '/events', { headers });
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-cache');
      }
      expect(owners.size).toBe(1);
      for (const owner of owners) expect(openRunStreamsOf(owner)).toBe(0);
    },
  );

  it('allows progress for longer than the idle deadline', async () => {
    await serve({
      uploadIdleMs: 400,
      handlers: { transcribe: async () => json<'transcribe'>(200, { text: 'heard' }) },
    });
    const response = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        base + '/api/v1/transcriptions',
        { method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      req.on('error', reject);
      req.write('{"audio":"AAAA",');
      let count = 0;
      const timer = setInterval(() => {
        if (++count < 6) req.write(' ');
        else {
          clearInterval(timer);
          req.end('"mimeType":"audio/webm"}');
        }
      }, 100);
    });
    expect(response).toBe(200);
  });

  const events = (onEnd: () => void): HandlerTable => ({
    streamGenerationEvents: async ({ signal }) => ({
      kind: 'stream',
      frames: (async function* () {
        try {
          yield { frame: { type: 'caught_up' } as never, cursor: 1 };
          await new Promise((resolve) => signal.addEventListener('abort', resolve));
        } finally {
          onEnd();
        }
      })(),
    }),
  });

  it.each([
    ['signs out', undefined],
    ['signs in as somebody else', 'user:bo'],
  ])('ends an open stream once the browser %s', async (_label, next) => {
    const session: { ownerId?: string } = { ownerId: 'user:ada' };
    signIn(session);
    const ended = vi.fn();
    await serve({ handlers: events(ended) });
    const response = await fetch(`${base}/api/v1/generations/${RUN}/events`);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toContain('event: caught_up');
    await new Promise((resolve) => setTimeout(resolve, 3 * check.ms));
    expect(ended).not.toHaveBeenCalled();
    session.ownerId = next;
    while (!(await reader.read()).done);
    await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
  });

  it('lets go of a stream when the browser leaves or the listener closes', async () => {
    const ended = vi.fn();
    await serve({ handlers: events(ended) });
    const abort = new AbortController();
    const target = `${base}/api/v1/generations/${RUN}/events`;
    await fetch(target, { signal: abort.signal });
    abort.abort();
    await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
    const open = await fetch(target);
    await listener!.close();
    expect(await open.text()).toContain('caught_up');
    await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(2));
  });
});

describe('host routes', () => {
  it('come before core, raw ones first, and can go on to what they shadow', async () => {
    const order: string[] = [];
    await serve({
      httpRoutes: [
        {
          method: 'GET',
          pattern: '/api/v1/capabilities',
          handler: async (_request, _params, next) => {
            order.push('first');
            const answer = await next();
            const body = await answer.json();
            return Response.json({ ...body, host: true }, answer);
          },
        },
        {
          method: 'GET',
          pattern: '/api/v1/{name}',
          handler: (_request, { name }, next) => {
            order.push(`second ${name}`);
            return next();
          },
        },
        { method: 'GET', pattern: '/both', handler: () => new Response('handler') },
        { method: 'GET', pattern: '/both', rawHandler: (_req, res) => void res.end('raw') },
        { method: 'GET', pattern: '/files/*', handler: (_r, params) => new Response(params['*']) },
      ],
    });
    const answer = JSON.parse((await send('/api/v1/capabilities')).text);
    expect(answer).toMatchObject({ host: true, contractVersion: expect.any(String) });
    expect(order).toEqual(['first', 'second capabilities']);
    expect((await send('/both')).text).toBe('raw');
    expect((await send('/files/a/b%20c')).text).toBe('a/b c');
    expect((await send('/files/a', { method: 'POST' })).status).toBe(404);
  });

  it('reads an upload as it arrives', async () => {
    let first: (size: number) => void;
    const started = new Promise<number>((resolve) => (first = resolve));
    await serve({
      httpRoutes: [
        {
          method: 'PUT',
          pattern: '/api/upload',
          handler: async (request) => {
            let size = 0;
            const reader = request.body!.getReader();
            for (let part = await reader.read(); !part.done; part = await reader.read()) {
              size += part.value.byteLength;
              first(size);
            }
            return new Response(String(size));
          },
        },
      ],
    });
    const { hostname, port } = new URL(base);
    const request = httpRequest({ hostname, port, path: '/api/upload', method: 'PUT' });
    const answered = new Promise<string>((resolve, reject) => {
      request.on('error', reject);
      request.on('response', (response) => {
        let text = '';
        response.on('data', (chunk) => (text += chunk)).on('end', () => resolve(text));
      });
    });
    request.write(Buffer.alloc(1000));
    // The route has the first piece while the rest was not sent yet.
    expect(await started).toBe(1000);
    request.end(Buffer.alloc(500));
    expect(await answered).toBe('1500');
  });

  it('answers a failure without its reason', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await serve({
      httpRoutes: [
        {
          method: 'GET',
          pattern: '/api/fails',
          handler: () => {
            throw new Error('secret');
          },
        },
      ],
    });
    const answer = await send('/api/fails');
    expect(answer.status).toBe(500);
    expect(answer.text).not.toContain('secret');
    error.mockRestore();
  });
});

describe('the web app', () => {
  const write = (name: string, contents: string) => {
    const file = path.join(directory, 'site', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  const hostile = '</script><script>alert(1)</script><!--OPENMAIC_HEAD-->$&\u2028&';

  beforeEach(async () => {
    write('index.html', '<head><!--OPENMAIC_HEAD--><!--OPENMAIC_BOOTSTRAP--></head>');
    write('assets/index-B4x9_kQz.js', 'let a');
    write('logo.svg', '<svg/>');
    write('.env', 'secret');
    fs.writeFileSync(path.join(directory, 'outside.txt'), 'secret');
    await serve({
      staticDir: path.join(directory, 'site'),
      renderBootstrap: () => ({ name: hostile }),
      renderHtmlHead: async () => '<title>$& School</title>',
    });
  });

  it('answers page addresses with the page, its data escaped', async () => {
    for (const target of ['/', '/index.html', '/classroom/a']) {
      const page = await send(target);
      expect(page.status).toBe(200);
      expect(page.headers.get('cache-control')).toBe('private, no-store');
      expect(page.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(page.text).toContain('<head><title>$& School</title><script>window.__OPENMAIC_BOO');
      expect(page.text.match(/<\/?script/g)).toHaveLength(2);
      expect(page.text).not.toContain('\u2028');
      const script = /<script>([\s\S]*)<\/script>/.exec(page.text)![1];
      const window: { __OPENMAIC_BOOTSTRAP__?: unknown } = {};
      new Function('window', script!)(window);
      expect(window.__OPENMAIC_BOOTSTRAP__).toEqual({ name: hostile });
    }
  });

  it('answers the same data to a page served elsewhere', async () => {
    const answer = await send('/api/bootstrap');
    expect(JSON.parse(answer.text)).toEqual({ name: hostile });
    expect(answer.headers.get('cache-control')).toBe('no-store');
  });

  it('serves files with their type, for long when their name has their hash', async () => {
    const script = await send('/assets/index-B4x9_kQz.js');
    expect(script.text).toBe('let a');
    expect(script.headers.get('content-type')).toContain('text/javascript');
    expect(script.headers.get('cache-control')).toContain('immutable');
    const logo = await send('/logo.svg');
    expect(logo.headers.get('cache-control')).toBe('no-cache');
    const headers = { 'if-none-match': logo.headers.get('etag')! };
    expect((await send('/logo.svg', { headers })).status).toBe(304);
    const part = await send('/logo.svg', { headers: { range: 'bytes=1-3' } });
    expect([part.status, part.text]).toEqual([206, 'svg']);
    const head = await send('/logo.svg', { method: 'HEAD' });
    expect([head.headers.get('content-length'), head.text]).toEqual(['6', '']);
  });

  it('gives a page from elsewhere the owner its next requests go on with', async () => {
    const answer = await send('/api/bootstrap');
    expect(answer.headers.get('set-cookie')).toMatch(/^anonymous_id=/);
    const headers = { 'sec-fetch-site': 'cross-site' };
    expect((await send('/api/bootstrap', { headers })).headers.get('set-cookie')).toBeNull();
  });

  it('compresses what is worth it, for those who take it', async () => {
    const script = 'let a;'.repeat(1000);
    write('assets/large-B4x9_kQz.js', script);
    const ask = async (encoding: string, init: RequestInit = {}) => {
      const answer = await fetch(`${base}/assets/large-B4x9_kQz.js`, {
        ...init,
        headers: { ...init.headers, 'accept-encoding': encoding },
      });
      return { answer, text: await answer.text() };
    };
    for (const encoding of ['gzip', 'br, gzip;q=0.5', '*']) {
      const { answer, text } = await ask(encoding);
      expect(answer.headers.get('content-encoding'), encoding).toBe('gzip');
      expect(answer.headers.get('vary')).toBe('accept-encoding');
      expect(text).toBe(script);
    }
    for (const encoding of ['identity', 'gzip;q=0']) {
      const { answer, text } = await ask(encoding);
      expect(answer.headers.get('content-encoding'), encoding).toBeNull();
      expect(answer.headers.get('content-length')).toBe(String(script.length));
      expect(text).toBe(script);
    }
    const part = await ask('gzip', { headers: { range: 'bytes=0-4' } });
    expect([part.answer.status, part.text]).toEqual([206, 'let a']);
  });

  it('serves nothing outside of its directory, and no page for a missing file or route', async () => {
    for (const target of [
      '/../outside.txt',
      '/%2e%2e/outside.txt',
      '/..%2foutside.txt',
      '/..%5coutside.txt',
      '/logo.svg::$DATA',
      '//outside.txt',
      '/assets/missing.js',
      '/api/missing',
    ]) {
      const answer = await send(target);
      expect([target, answer.status]).toEqual([target, 404]);
      expect(answer.text).not.toContain('secret');
    }
    expect((await send('/.env')).text).not.toContain('secret');
  });

  it('lets the configured sites embed it', async () => {
    vi.stubEnv('ALLOWED_FRAME_ANCESTORS', 'https://partner.example');
    const page = await send('/');
    expect(page.headers.get('x-frame-options')).toBeNull();
    expect(page.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'self' https://partner.example",
    );
  });
});
