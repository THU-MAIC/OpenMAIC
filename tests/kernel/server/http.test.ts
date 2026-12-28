import type { Server } from 'node:http';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { encodePrincipal } from '@/runtime/contract/generated/sdk';
import { getCapabilities } from '@/runtime/handlers/capabilities';
import { isLoopbackAddress, readListenConfig } from '@/runtime/server/config';
import {
  credentialMatches,
  decodeForwardedPrincipal,
  readBearer,
} from '@/runtime/server/credentials';
import { listen } from '@/runtime/server/http';
import { readServiceKey, serviceKeyIdentity } from '@/runtime/server/service-key';
import { resolveLocalOwner } from '@/runtime/server/local-owner';
import { resolveRuntimeConfiguration } from '@/runtime/start';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

const LOCAL_TOKEN = 'local-token-for-tests';
const SERVICE_KEY = 's'.repeat(40);
const localOwner: OwnerPrincipal = {
  ownerId: 'local',
  kind: 'user',
  roles: new Set(['course:publish']),
  assurance: 'verified',
};
const forwarded = {
  ownerId: 'user-7',
  kind: 'user' as const,
  roles: ['course:publish'],
  assurance: 'verified' as const,
};

let server: Server;
let base: string;

beforeAll(async () => {
  const bound = await listen(
    {
      authenticator: {
        localToken: LOCAL_TOKEN,
        localOwner: () => localOwner,
        identity: serviceKeyIdentity(SERVICE_KEY),
      },
      handlers: { getCapabilities },
    },
    '127.0.0.1',
    0,
  );
  server = bound.server;
  base = `http://127.0.0.1:${bound.address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function get(path: string, headers: Record<string, string> = {}, method = 'GET') {
  return fetch(base + path, { method, headers });
}

const UNAUTHENTICATED = { error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } };

describe('runtime HTTP entry', () => {
  it.each([
    ['GET', '?courseId=course'],
    ['POST', ''],
    ['POST', '/chat/ask'],
    ['POST', '/chat/progress'],
    ['POST', '/chat/whiteboard/publications'],
    ['GET', '/chat/whiteboard/frames/2'],
    ['POST', '/chat/stop'],
    ['POST', '/chat/resume'],
    ['GET', '/chat/snapshot'],
    ['GET', '/chat/events?afterSeq=0'],
  ])('keeps %s /v1/classroom-chats%s unavailable', async (method, suffix) => {
    const path = '/v1/classroom-chats' + suffix;
    expect((await get(path, {}, method)).status).toBe(401);
    const response = await get(path, { authorization: `Bearer ${LOCAL_TOKEN}` }, method);
    expect(response.status).toBe(501);
    expect((await response.json()).error.code).toBe('NOT_IMPLEMENTED');
  });

  it('rejects malformed whiteboard frame paths before dispatch', async () => {
    const auth = { authorization: `Bearer ${LOCAL_TOKEN}` };
    for (const seq of ['0', '02', '1e2']) {
      const path = '/v1/classroom-chats/chat/whiteboard/frames/' + seq;
      expect((await get(path, auth)).status).toBe(404);
    }
  });

  it('answers capabilities for the local token as the installation owner', async () => {
    const response = await get('/v1/capabilities', { authorization: `Bearer ${LOCAL_TOKEN}` });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body.features).not.toContain('classroom-chats');
    expect(body).toMatchObject({
      contractVersion: expect.any(String),
      runtimeVersion: expect.any(String),
      features: expect.any(Array),
      principal: {
        ownerId: 'local',
        kind: 'user',
        roles: ['course:publish'],
        assurance: 'verified',
        channel: 'local',
      },
    });
  });

  it('acts for the owner a service names with the service key', async () => {
    const response = await get('/v1/capabilities', {
      authorization: `Bearer ${SERVICE_KEY}`,
      'x-openmaic-principal': encodePrincipal(forwarded),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).principal).toEqual({ ...forwarded, channel: 'service' });
  });

  it.each([
    ['no credential', {}],
    ['a wrong token', { authorization: 'Bearer nope' }],
    ['another scheme', { authorization: `Basic ${LOCAL_TOKEN}` }],
    ['the service key without a principal', { authorization: `Bearer ${SERVICE_KEY}` }],
    [
      'the service key with a malformed principal',
      { authorization: `Bearer ${SERVICE_KEY}`, 'x-openmaic-principal': 'e30' },
    ],
    [
      'the local token with a principal',
      {
        authorization: `Bearer ${LOCAL_TOKEN}`,
        'x-openmaic-principal': encodePrincipal(forwarded),
      },
    ],
  ])('answers 401 with no details for %s', async (_, headers) => {
    const response = await get('/v1/capabilities', headers);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toEqual(UNAUTHENTICATED);
  });

  it('authenticates before routing', async () => {
    const response = await get('/v1/nothing-here');
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(UNAUTHENTICATED);
  });

  it('routes by the contract once authenticated', async () => {
    const auth = { authorization: `Bearer ${LOCAL_TOKEN}` };
    expect((await get('/v1/nothing-here', auth)).status).toBe(404);
    expect((await get('/v1/capabilities', auth, 'POST')).status).toBe(405);
    expect((await get('/v1/generations/not-a-run-id/snapshot', auth)).status).toBe(404);
    const unimplemented = await get('/v1/generations/run-AAAAAAAAAAAAAAAA/snapshot', auth);
    expect(unimplemented.status).toBe(501);
    expect((await unimplemented.json()).error.code).toBe('NOT_IMPLEMENTED');
  });
});

describe('runtime credentials', () => {
  it('reads only a single bearer token', () => {
    expect(readBearer('Bearer abc')).toBe('abc');
    expect(readBearer('bearer abc')).toBe('abc');
    expect(readBearer('Bearer abc def')).toBeUndefined();
    expect(readBearer(undefined)).toBeUndefined();
  });

  it('compares credentials exactly', () => {
    expect(credentialMatches('abc', 'abc')).toBe(true);
    expect(credentialMatches('abd', 'abc')).toBe(false);
    expect(credentialMatches('ab', 'abc')).toBe(false);
    expect(credentialMatches(undefined, 'abc')).toBe(false);
  });

  it('accepts only a well-formed forwarded principal', () => {
    expect(decodeForwardedPrincipal(encodePrincipal(forwarded))).toMatchObject({
      ownerId: 'user-7',
      roles: new Set(['course:publish']),
    });
    const bad = (value: unknown) =>
      Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    expect(decodeForwardedPrincipal(bad({ ...forwarded, ownerId: 'has space' }))).toBeUndefined();
    expect(decodeForwardedPrincipal(bad({ ...forwarded, kind: 'admin' }))).toBeUndefined();
    expect(decodeForwardedPrincipal('not base64url!')).toBeUndefined();
  });

  it('refuses a short service key', () => {
    expect(readServiceKey({})).toBeUndefined();
    expect(() => readServiceKey({ OPENMAIC_RUNTIME_SERVICE_KEY: 'short' })).toThrow(/at least 32/);
    expect(readServiceKey({ OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY })).toBe(SERVICE_KEY);
  });
});

describe('runtime listen configuration', () => {
  it('listens on loopback by default', () => {
    expect(readListenConfig({})).toMatchObject({ host: '127.0.0.1', port: 0 });
    expect(() => readListenConfig({ OPENMAIC_RUNTIME_PORT: '70000' })).toThrow();
    expect(() => readListenConfig({ OPENMAIC_RUNTIME_PORT: 'x' })).toThrow();
    expect(readListenConfig({ OPENMAIC_RUNTIME_PORT: ' ' }).port).toBe(0);
    expect(readListenConfig({ OPENMAIC_RUNTIME_PORT: '4000' }).port).toBe(4000);
  });

  it('tells loopback addresses from others', () => {
    for (const host of [
      '127.0.0.1',
      '127.1.2.3',
      'localhost',
      '::1',
      '[::1]',
      '::ffff:127.0.0.1',
    ]) {
      expect(isLoopbackAddress(host)).toBe(true);
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.2', 'example.com', '::ffff:10.0.0.1']) {
      expect(isLoopbackAddress(host)).toBe(false);
    }
  });

  it('refuses a non-loopback listener unless remote callers must authenticate', () => {
    expect(() =>
      resolveRuntimeConfiguration({ env: { OPENMAIC_RUNTIME_HOST: '0.0.0.0' } }),
    ).toThrow(/OPENMAIC_RUNTIME_SERVICE_KEY/);
    expect(
      resolveRuntimeConfiguration({
        env: { OPENMAIC_RUNTIME_HOST: '0.0.0.0', OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY },
      }).listen.host,
    ).toBe('0.0.0.0');
    expect(
      resolveRuntimeConfiguration({
        env: { OPENMAIC_RUNTIME_HOST: '0.0.0.0' },
        identity: {
          name: 'host',
          authenticatesRemoteCallers: true,
          authenticate: async () => ({ status: 'not-applicable' }),
        },
      }).listen.host,
    ).toBe('0.0.0.0');
  });
});

describe('runtime local owner', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is the single-user owner in single-user mode', () => {
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    vi.stubEnv('OWNER_SINGLE_USER_ID', 'me');
    expect(resolveLocalOwner()).toMatchObject({
      ownerId: 'me',
      kind: 'user',
      roles: new Set(['course:publish']),
      assurance: 'verified',
    });
  });

  it('is the single-user default id otherwise', () => {
    vi.stubEnv('OWNER_SINGLE_USER', '');
    vi.stubEnv('OWNER_SINGLE_USER_ID', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    expect(resolveLocalOwner()).toMatchObject({ ownerId: 'local', kind: 'user' });
  });
});
