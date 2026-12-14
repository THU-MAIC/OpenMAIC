/**
 * `/api/verify-pdf-provider` probes a saved document provider through the
 * strict provider transport.
 *
 * These tests drive the real route, the real saved-provider resolution, the
 * real SSRF guard and the real pinned transport against loopback HTTP servers.
 * Stubbed:
 *
 *  - the deployment and workspace layers (runtime test hooks) and the
 *    request's workspace;
 *  - `node:dns`, so a hostname can answer the URL-layer guard and the
 *    connect-time lookup differently (DNS rebinding) or fail to resolve; and
 *  - the global `fetch`, replaced with a spy that must never be called — the
 *    probes have to go through the pinned undici transport instead.
 *
 * The timeout case also shortens `AbortSignal.timeout` so the 10s probe
 * deadline fires quickly.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

import { POST } from '@/app/api/verify-pdf-provider/route';
import { destroyAudioProviderDispatchersForTests } from '@/lib/server/provider-fetch';
import {
  setDeploymentConfigForTests,
  setWorkspaceLayerLoaderForTests,
} from '@/lib/server/model-config/runtime';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';

const mocks = vi.hoisted(() => ({
  // Used by the URL-layer guard (`node:dns` promises API).
  promisesLookup: vi.fn(),
  // Used by the pinned dispatcher's connect-time lookup (callback API).
  callbackLookup: vi.fn(),
}));

vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: {} }),
}));
vi.mock('@/lib/persistence/owner-merges', () => ({
  isOwnerRetired: async () => false,
  canonicalizeStoredOwner: async (ownerId: string) => ownerId,
}));
vi.mock('@/lib/server/model-config/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/model-config/runtime')>()),
  requestWorkspaceId: async () => 'user:alice',
}));

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  return {
    ...actual,
    lookup: (...args: unknown[]) => mocks.callbackLookup(...args),
    promises: { ...actual.promises, lookup: mocks.promisesLookup },
  };
});

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

type Answer = { address: string; family: number };

const PUBLIC: Answer[] = [{ address: '93.184.216.34', family: 4 }];
const LOOPBACK: Answer[] = [{ address: '127.0.0.1', family: 4 }];

const CONNECTION_FAILED = {
  status: 500,
  json: {
    success: false,
    errorCode: 'INTERNAL_ERROR',
    error: 'Cannot connect to server, please check the Base URL',
  },
};
const AUTH_FAILED = {
  status: 500,
  json: {
    success: false,
    errorCode: 'INTERNAL_ERROR',
    error: 'Authentication failed, please check the API Key',
  },
};
const SUCCESS = { status: 200, json: { success: true, message: 'Connection successful' } };

/** A callback-style `dns.lookup` stand-in that always returns `addresses`. */
function answerWith(addresses: Answer[]) {
  return (
    _hostname: string,
    options: { all?: boolean },
    callback: (...args: unknown[]) => void,
  ): void => {
    if (options?.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0]!.address, addresses[0]!.family);
    }
  };
}

const servers: Server[] = [];

interface LoopbackServer {
  port: number;
  origin: string;
  requests: () => number;
  lastUrl: () => string | undefined;
  lastHeaders: () => IncomingMessage['headers'] | undefined;
}

async function startLoopback(
  handler?: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<LoopbackServer> {
  let count = 0;
  let url: string | undefined;
  let headers: IncomingMessage['headers'] | undefined;
  const server = createServer((req, res) => {
    count += 1;
    url = req.url;
    headers = req.headers;
    if (handler) {
      handler(req, res);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"detail":"Not Found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    requests: () => count,
    lastUrl: () => url,
    lastHeaders: () => headers,
  };
}

/** A loopback port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function postVerifyPdfProvider(body: Record<string, unknown>) {
  const request = new Request('http://localhost/api/verify-pdf-provider', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const res = await POST(request as unknown as NextRequest);
  return { status: res.status, json: await res.json() };
}

type Provider = NonNullable<ModelConfigFile['providers']>[string];

/** Verify the deployment's saved provider `pdf`, declared as `provider`. */
function verifyDeployment(provider: Provider) {
  setDeploymentConfigForTests({
    layer: { source: 'deployment', config: { providers: { pdf: provider } } },
    legacy: false,
    notices: [],
  });
  return postVerifyPdfProvider({ provider: 'pdf' });
}

const originalAllowLocal = process.env.ALLOW_LOCAL_NETWORKS;
const globalFetch = vi.fn();

describe('POST /api/verify-pdf-provider for a saved provider', () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    destroyAudioProviderDispatchersForTests();
    setDeploymentConfigForTests({ layer: null, legacy: false, notices: [] });
    setWorkspaceLayerLoaderForTests(async () => null);
    // No opt-in: a deployment endpoint is operator configuration and may point
    // at a local network.
    delete process.env.ALLOW_LOCAL_NETWORKS;
    mocks.promisesLookup.mockResolvedValue(PUBLIC);
    mocks.callbackLookup.mockImplementation(answerWith(LOOPBACK));

    globalFetch.mockReset();
    globalFetch.mockRejectedValue(new Error('global fetch must not be used'));
    vi.stubGlobal('fetch', globalFetch);
  });

  afterEach(async () => {
    setDeploymentConfigForTests();
    setWorkspaceLayerLoaderForTests();
    // Every probe must have gone through the pinned undici transport.
    expect(globalFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    destroyAudioProviderDispatchersForTests();
    if (originalAllowLocal === undefined) delete process.env.ALLOW_LOCAL_NETWORKS;
    else process.env.ALLOW_LOCAL_NETWORKS = originalAllowLocal;
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });

  it('verifies a MinerU Cloud endpoint through the transport without echoing its status', async () => {
    const cloud = await startLoopback();

    const res = await verifyDeployment({
      preset: 'mineru-cloud',
      apiKey: 'stored-key',
      baseUrl: `${cloud.origin}/api/v4/`,
    });

    expect(res).toEqual(SUCCESS);
    expect(cloud.requests()).toBe(1);
    expect(cloud.lastUrl()).toBe('/api/v4/extract-results/batch/test-connection');
    expect(cloud.lastHeaders()!.authorization).toBe('Bearer stored-key');
  });

  it('verifies a DeepSeek OCR key with a file-less request that recognizes nothing', async () => {
    const deepseek = await startLoopback((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"\'file\' is a required property"}}');
    });

    const res = await verifyDeployment({
      preset: 'deepseek-ocr',
      apiKey: 'sk-stored',
      baseUrl: `${deepseek.origin}/v1`,
    });

    expect(res).toEqual(SUCCESS);
    expect(deepseek.requests()).toBe(1);
    expect(deepseek.lastUrl()).toBe('/v1/tools/ocr');
    expect(deepseek.lastHeaders()!.authorization).toBe('Bearer sk-stored');
  });

  it('answers a rejected DeepSeek OCR key with the fixed auth message', async () => {
    const deepseek = await startLoopback((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"Authentication Fails"}}');
    });

    const res = await verifyDeployment({
      preset: 'deepseek-ocr',
      apiKey: 'sk-wrong',
      baseUrl: `${deepseek.origin}/v1`,
    });

    expect(res).toEqual(AUTH_FAILED);
  });

  it('fails DeepSeek OCR verification when the base URL path answers 404', async () => {
    const deepseek = await startLoopback((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    });

    const res = await verifyDeployment({
      preset: 'deepseek-ocr',
      apiKey: 'sk-stored',
      baseUrl: `${deepseek.origin}/wrong-prefix`,
    });

    expect(res).toEqual(CONNECTION_FAILED);
  });

  it('verifies a self-hosted MinerU on a local network', async () => {
    const selfHosted = await startLoopback();

    const res = await verifyDeployment({ preset: 'mineru', baseUrl: selfHosted.origin });

    expect(res).toEqual(SUCCESS);
    expect(selfHosted.requests()).toBe(1);
  });

  it('verifies MiniCPM-OCR with its key against the models endpoint', async () => {
    const service = await startLoopback();

    const res = await verifyDeployment({
      preset: 'minicpm-ocr',
      apiKey: 'stored-key',
      baseUrl: service.origin,
    });

    expect(res).toEqual(SUCCESS);
    expect(service.requests()).toBe(1);
    expect(service.lastUrl()).toBe('/models');
    expect(service.lastHeaders()!.authorization).toBe('Bearer stored-key');
  });

  it('verifies a keyless self-hosted MiniCPM-OCR web demo', async () => {
    const service = await startLoopback();

    const res = await verifyDeployment({ preset: 'minicpm-ocr', baseUrl: `${service.origin}/api` });

    expect(res).toEqual(SUCCESS);
    expect(service.lastUrl()).toBe('/api/models');
    expect(service.lastHeaders()!.authorization).toBeUndefined();
  });

  it.each([401, 403])(
    'answers a MiniCPM-OCR %i with a fixed authentication message',
    async (status) => {
      const service = await startLoopback((_req, res) => {
        res.writeHead(status, { 'Content-Type': 'text/plain' });
        res.end('internal-secret-body');
      });

      const res = await verifyDeployment({
        preset: 'minicpm-ocr',
        apiKey: 'bad-key',
        baseUrl: service.origin,
      });

      expect(res).toEqual(AUTH_FAILED);
      expect(JSON.stringify(res.json)).not.toContain('internal-secret-body');
    },
  );

  it('requires a key when MiniCPM-OCR has no configured endpoint', async () => {
    const res = await verifyDeployment({ preset: 'minicpm-ocr' });

    expect(res).toEqual({
      status: 400,
      json: {
        success: false,
        errorCode: 'MISSING_REQUIRED_FIELD',
        error: 'API Key is required for MiniCPM-OCR',
      },
    });
  });

  it.each([401, 403])(
    'answers a MinerU Cloud %i with a fixed message and never echoes the body',
    async (status) => {
      const cloud = await startLoopback((_req, res) => {
        res.writeHead(status, { 'Content-Type': 'text/plain' });
        res.end('internal-secret-body');
      });

      const res = await verifyDeployment({
        preset: 'mineru-cloud',
        apiKey: 'bad-key',
        baseUrl: cloud.origin,
      });

      expect(res).toEqual(AUTH_FAILED);
      expect(JSON.stringify(res.json)).not.toContain('internal-secret-body');
      expect(cloud.requests()).toBe(1);
    },
  );

  it.each([
    ['mineru-cloud', 302],
    ['mineru', 308],
  ])('refuses a %s redirect (%i) and never follows it', async (preset, status) => {
    const target = await startLoopback();
    const origin = await startLoopback((_req, res) => {
      res.writeHead(status, { Location: `${target.origin}/sink` });
      res.end('redirect response body');
    });

    const res = await verifyDeployment({ preset, apiKey: 'stored-key', baseUrl: origin.origin });

    expect(res).toEqual({
      status: 403,
      json: {
        success: false,
        errorCode: 'REDIRECT_NOT_ALLOWED',
        error: 'Redirects are not allowed',
      },
    });
    expect(origin.requests()).toBe(1);
    expect(target.requests()).toBe(0);
  });

  it('answers connection refused, unresolvable host and timeout identically', async () => {
    const refused = await verifyDeployment({
      preset: 'mineru',
      baseUrl: `http://127.0.0.1:${await closedPort()}`,
    });

    mocks.callbackLookup.mockImplementation(
      (_hostname: string, _options: unknown, callback: (...args: unknown[]) => void) => {
        const error = Object.assign(new Error('getaddrinfo ENOTFOUND missing.test'), {
          code: 'ENOTFOUND',
        });
        callback(error);
      },
    );
    const notFound = await verifyDeployment({
      preset: 'mineru',
      baseUrl: 'http://missing.test:8000',
    });
    mocks.callbackLookup.mockImplementation(answerWith(LOOPBACK));

    const hanging = await startLoopback(() => {
      // Never answer; the probe deadline must fire.
    });
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(50));
    const timedOut = await verifyDeployment({
      preset: 'mineru-cloud',
      apiKey: 'stored-key',
      baseUrl: hanging.origin,
    });

    expect(refused).toEqual(CONNECTION_FAILED);
    expect(notFound).toEqual(CONNECTION_FAILED);
    expect(timedOut).toEqual(CONNECTION_FAILED);
    expect(hanging.requests()).toBe(1);
  });

  it('still refuses cloud metadata as a deployment base URL', async () => {
    const res = await verifyDeployment({
      preset: 'mineru-cloud',
      apiKey: 'stored-key',
      baseUrl: 'http://169.254.169.254/latest',
    });

    expect(res).toEqual(CONNECTION_FAILED);
  });
});
