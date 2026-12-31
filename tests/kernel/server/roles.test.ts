/** `startRuntime()` by role and in public mode: what runs, and what it answers. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ registerHost: vi.fn() }));
vi.mock('@/host/server', () => ({ registerHost: host.registerHost }));
vi.mock('@/lib/server/runtime/workers', () => ({ startBackgroundWorkers: vi.fn() }));
vi.mock('@/lib/persistence/schema-boot-check', () => ({
  startSchemaBootCheck: vi.fn(),
  startRuntimeSchemaMonitor: vi.fn(() => ({ stop: vi.fn() })),
}));
vi.mock('@/lib/server/instance-secret-check', () => ({ warnAboutInstanceSecret: vi.fn() }));
vi.mock('@/lib/server/boot-failure', () => ({ exitOnBootFailure: vi.fn() }));
const ready = vi.hoisted(() => ({ now: true }));
vi.mock('@/lib/server/health', () => ({
  healthReport: async () => ({ status: 'ok', version: 'test' }),
  isDatabaseReady: async () => ready.now,
}));

import { startRuntimeSchemaMonitor } from '@/lib/persistence/schema-boot-check';
import { startBackgroundWorkers } from '@/lib/server/runtime/workers';
import { resolveRuntimeConfiguration, startRuntime, type RuntimeHandle } from '@/runtime/start';

const SERVICE_KEY = 's'.repeat(40);
let handle: RuntimeHandle | undefined;
let directory: string;
let connectionFile: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-roles-'));
  connectionFile = path.join(directory, 'connection.json');
  vi.stubEnv('DATABASE_URL', 'postgres://boot/openmaic');
  vi.stubEnv('ACCESS_CODE', undefined);
  vi.stubEnv('OPENMAIC_ENTRY', undefined);
  vi.spyOn(process, 'once').mockReturnValue(process);
  vi.spyOn(process, 'on').mockReturnValue(process);
  ready.now = true;
});
afterEach(async () => {
  await handle?.close();
  handle = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

const start = async (env: Record<string, string>, options = {}) => {
  handle = await startRuntime({
    ...options,
    env: {
      OPENMAIC_RUNTIME_CONNECTION_FILE: connectionFile,
      OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY,
      ...env,
    },
  });
  return (target: string, init?: RequestInit) => fetch(handle!.url + target, init);
};
const local = () => ({
  headers: {
    authorization: `Bearer ${JSON.parse(fs.readFileSync(connectionFile, 'utf8')).token}`,
  },
});

describe('OPENMAIC_RUNTIME_ROLE', () => {
  it('runs everything by default, under the name hosts know', async () => {
    const get = await start({});
    expect(startBackgroundWorkers).toHaveBeenCalledOnce();
    expect(host.registerHost).toHaveBeenCalledExactlyOnceWith('standalone');
    expect((await get('/v1/capabilities', local())).status).toBe(200);
    // Serving browsers is something to ask for.
    expect((await get('/api/v1/capabilities')).status).toBe(401);
  });

  it('api serves the contract and watches the schema, without any worker', async () => {
    const get = await start({ OPENMAIC_RUNTIME_ROLE: 'api' });
    expect(startBackgroundWorkers).not.toHaveBeenCalled();
    expect(startRuntimeSchemaMonitor).toHaveBeenCalledOnce();
    expect(host.registerHost).toHaveBeenCalledExactlyOnceWith('api');
    expect((await get('/v1/capabilities', local())).status).toBe(200);
  });

  it('worker runs the workers and answers only its health', async () => {
    const get = await start({ OPENMAIC_RUNTIME_ROLE: 'worker' }, { staticDir: directory });
    expect(startBackgroundWorkers).toHaveBeenCalledOnce();
    expect(host.registerHost).toHaveBeenCalledExactlyOnceWith('worker');
    expect(fs.existsSync(connectionFile)).toBe(false);
    expect(await (await get('/api/health')).json()).toEqual({ success: true, status: 'ok' });
    expect((await get('/api/health/ready')).status).toBe(200);
    ready.now = false;
    expect((await get('/api/health/ready')).status).toBe(503);
    const headers = { authorization: `Bearer ${SERVICE_KEY}` };
    for (const target of ['/', '/v1/capabilities', '/api/v1/capabilities', '/api/bootstrap']) {
      expect((await get(target, { headers })).status).toBe(404);
    }
    expect((await get('/api/health', { method: 'POST' })).status).toBe(404);
  });

  it('refuses another value', () => {
    const env = { OPENMAIC_RUNTIME_ROLE: 'web' };
    expect(() => resolveRuntimeConfiguration({ env })).toThrow(/all, api or worker/);
  });
});

describe('OPENMAIC_RUNTIME_PUBLIC', () => {
  it('serves browsers, and writes no token anywhere', async () => {
    const get = await start({ OPENMAIC_RUNTIME_PUBLIC: 'true' });
    expect(fs.existsSync(connectionFile)).toBe(false);
    const answer = await get('/api/v1/capabilities');
    expect(answer.status).toBe(200);
    // `pnpm runtime` sets no NODE_ENV; COOKIE_SECURE=0 is for plain HTTP.
    expect(answer.headers.getSetCookie()[0]).toMatch(/^anonymous_id=.*; Secure/);
    vi.stubEnv('COOKIE_SECURE', '0');
    const [plain] = (await get('/api/v1/capabilities')).headers.getSetCookie();
    expect(plain).not.toContain('Secure');
    const headers = { authorization: `Bearer ${SERVICE_KEY}` };
    expect((await get('/v1/capabilities', { headers })).status).toBe(401);
  });

  it('is on wherever browsers are served beyond this machine', () => {
    const at = (OPENMAIC_RUNTIME_HOST: string, options = {}) =>
      resolveRuntimeConfiguration({ ...options, env: { OPENMAIC_RUNTIME_HOST } }).isPublic;
    expect(at('0.0.0.0', { staticDir: 'dist' })).toBe(true);
    expect(at('127.0.0.1', { staticDir: 'dist' })).toBe(false);
    // Without either, a service key is still required there.
    expect(() => at('0.0.0.0')).toThrow(/OPENMAIC_RUNTIME_SERVICE_KEY/);
  });

  it('refuses a value it does not know', () => {
    const env = { OPENMAIC_RUNTIME_PUBLIC: 'yes' };
    expect(() => resolveRuntimeConfiguration({ env })).toThrow(/true or false/);
  });

  it.each<Record<string, string>>([
    { OPENMAIC_RUNTIME_PUBLIC: 'true' },
    { OPENMAIC_RUNTIME_ROLE: 'worker' },
  ])('does not start next to a web server that needs it (%o)', async (env) => {
    vi.stubEnv('OPENMAIC_ENTRY', 'runtime');
    await expect(start(env)).rejects.toThrow(/web server/);
    expect(startBackgroundWorkers).not.toHaveBeenCalled();
  });
});
