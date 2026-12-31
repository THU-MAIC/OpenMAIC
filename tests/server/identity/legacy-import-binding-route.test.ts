import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import {
  BINDING_ENDPOINT,
  connectImportServer,
  FENCED_ENDPOINTS,
  LEGACY_IMPORT_HEADER as CLIENT_HEADER,
} from '@/lib/legacy-browser-import/server';
import { LEGACY_IMPORT_HEADER } from '@/lib/persistence/legacy-import-bindings';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';

import { PGlitePool } from '../../persistence/_pglite-pool';
import type { OwnerAuthMethod } from '@/lib/server/identity/types';
import { answerBrowserRequest } from '@/lib/server/runtime-forward/browser-request';

/**
 * The server side of the one-way legacy browser import, on the real routes
 * and an in-memory PostgreSQL: `POST /api/identity/legacy-import-binding`
 * binds a browser to the first owner (atomically), a claim carries the binding
 * to the account, and owner resolution refuses every importer request
 * (`X-OpenMAIC-Legacy-Import`) of an owner that does not hold the binding --
 * on every route the importer's clients reach.
 */

const ANON_UUID = '9b1c9a8e-2b3f-4c4d-9e5f-6a7b8c9d0e1f';
const ANON = `anon:${ANON_UUID}`;
const ANON_COOKIE = `anonymous_id=${ANON_UUID}`;
const BROWSER = '0123456789abcdef0123456789abcdef';
const OTHER_BROWSER = 'fedcba9876543210fedcba9876543210';
const SAME_ORIGIN_JSON = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };

const sessionMethod: OwnerAuthMethod = {
  name: 'test-session',
  authenticate: async (req) => {
    const user = req.headers.get('x-test-session');
    if (!user) return { status: 'not-applicable' };
    if (user === 'bad') return { status: 'invalid', reason: 'unknown session' };
    return {
      status: 'authenticated',
      principal: {
        ownerId: `user:${user}`,
        kind: 'user',
        roles: new Set(['course:publish']),
        assurance: 'verified',
      },
    };
  },
};

const as = (user: string) => ({ 'x-test-session': user });

describe('the legacy import binding and its fence', () => {
  let pool: PGlitePool;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', `postgres://legacy-binding-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('ACCESS_CODE', '');
    vi.stubEnv('OWNER_CLAIM_TRIGGER', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    configureOwnerAuthentication({ methods: [sessionMethod] });
  });

  afterEach(async () => {
    const { resetOwnerAuthenticationForTests } = await import('@/lib/server/identity/registry');
    resetOwnerAuthenticationForTests();
    await pool.db.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function bind(headers: Record<string, string>, browserId: unknown = BROWSER) {
    const { POST } = await import('@/runtime/routes/legacy-import-binding');
    return POST(
      new Request(`http://localhost${BINDING_ENDPOINT}`, {
        method: 'POST',
        headers: { ...SAME_ORIGIN_JSON, ...headers },
        body: JSON.stringify({ browserId }),
      }),
    );
  }

  async function bound(headers: Record<string, string>, browserId: unknown = BROWSER) {
    const response = await bind(headers, browserId);
    expect(response.status).toBe(200);
    return ((await response.json()) as { bound: boolean }).bound;
  }

  it('binds the browser to the first owner and tells every other owner no', async () => {
    expect(await bound(as('alice'))).toBe(true);
    expect(await bound(as('bob'))).toBe(false);
    expect(await bound(as('alice'))).toBe(true);
    expect(await bound(as('bob'), OTHER_BROWSER)).toBe(true);
    const rows = await pool.query(
      'SELECT browser_id, owner_id FROM legacy_import_bindings ORDER BY 1',
    );
    expect(rows.rows).toEqual([
      { browser_id: BROWSER, owner_id: 'user:alice' },
      { browser_id: OTHER_BROWSER, owner_id: 'user:bob' },
    ]);
  });

  it('binds only an owner the browser already presented, never one the bind minted', async () => {
    // No credential and no anonymous cookie: the request mints an owner.
    const minted = await bind({});
    expect(minted.status).toBe(409);
    await expect(minted.json()).resolves.toMatchObject({
      error: { code: 'OWNER_NOT_ESTABLISHED' },
    });
    // The minted cookie still rides the answer, so the next request presents it.
    const setCookie = minted.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^anonymous_id=[0-9a-f-]{36};/);
    expect((await pool.query('SELECT browser_id FROM legacy_import_bindings')).rows).toEqual([]);

    const presented = await bind({ cookie: setCookie.split(';')[0]! });
    expect(presented.status).toBe(200);
    await expect(presented.json()).resolves.toEqual({ bound: true });
    // Only the renewal of the same value, never a different owner.
    expect(presented.headers.getSetCookie()).toEqual([
      setCookie.replace(/Max-Age=\d+/, 'Max-Age=34560000'),
    ]);
  });

  it('decides a race of two owners with one winner', async () => {
    const answers = await Promise.all(
      ['alice', 'bob', 'carol', 'dave'].map((user) => bound(as(user))),
    );
    expect(answers.filter(Boolean)).toHaveLength(1);
  });

  it('refuses a malformed browser id, a cross-site request and an invalid credential', async () => {
    for (const id of ['', 'ABCDEF0123456789ABCDEF0123456789', '0123', 42, `${BROWSER}0`]) {
      expect((await bind(as('alice'), id)).status).toBe(400);
    }
    const { POST } = await import('@/runtime/routes/legacy-import-binding');
    const crossSite = await POST(
      new Request(`http://localhost${BINDING_ENDPOINT}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
        body: JSON.stringify({ browserId: BROWSER }),
      }),
    );
    expect(crossSite.status).toBe(403);
    expect((await bind(as('bad'))).status).toBe(401);
  });

  it('carries the binding to the account when an anonymous owner is claimed', async () => {
    await createOwnerBoundDocumentStore({
      pool,
      ownerId: ANON,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
    }).saveDocument({
      stage: { id: 'anon-course', name: 'x', createdAt: 1, updatedAt: 1 },
      scenes: [],
    } as never);
    expect(await bound({ cookie: ANON_COOKIE })).toBe(true);

    const { POST } = await import('@/runtime/routes/identity-claim');
    const claimed = await POST(
      new Request('http://localhost/api/identity/claim', {
        method: 'POST',
        headers: { ...as('alice'), cookie: ANON_COOKIE, ...SAME_ORIGIN_JSON },
        body: '{}',
      }),
    );
    expect(claimed.status).toBe(200);
    await expect(claimed.json()).resolves.toMatchObject({
      moved: { 'legacy-import-bindings': 1 },
    });

    expect(await bound(as('alice'))).toBe(true);
    expect(await bound(as('bob'))).toBe(false);
  });

  it('refuses a bind by an owner a claim retired, and binds nothing', async () => {
    await createOwnerBoundDocumentStore({
      pool,
      ownerId: ANON,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
    }).saveDocument({
      stage: { id: 'anon-course', name: 'x', createdAt: 1, updatedAt: 1 },
      scenes: [],
    } as never);
    const { POST } = await import('@/runtime/routes/identity-claim');
    const claimed = await POST(
      new Request('http://localhost/api/identity/claim', {
        method: 'POST',
        headers: { ...as('alice'), cookie: ANON_COOKIE, ...SAME_ORIGIN_JSON },
        body: '{}',
      }),
    );
    expect(claimed.status).toBe(200);

    // A stale tab still carrying the retired anonymous cookie.
    const stale = await bind({ cookie: ANON_COOKIE });
    expect(stale.status).toBe(403);
    await expect(stale.json()).resolves.toMatchObject({ error: { code: 'OWNER_RETIRED' } });
    const rows = await pool.query('SELECT browser_id FROM legacy_import_bindings');
    expect(rows.rows).toEqual([]);
    // The account can still bind the browser.
    expect(await bound(as('alice'))).toBe(true);
  });

  it.each(['explicit', 'auto'])(
    'a renewal that lands after a claim cleared the cookie writes nothing (%s trigger)',
    async (trigger) => {
      vi.stubEnv('OWNER_CLAIM_TRIGGER', trigger);
      await createOwnerBoundDocumentStore({
        pool,
        ownerId: ANON,
        validateScene: validateAppScene,
        validateStage: validateAppStage,
      }).saveDocument({
        stage: { id: 'anon-course', name: 'x', createdAt: 1, updatedAt: 1 },
        scenes: [],
      } as never);
      const { handlePersistenceRequest } = await import('@/runtime/routes/persistence');
      const { GET: readRoster } = await import('@/runtime/routes/stage-roster');
      // A read the anonymous tab sent before the claim; its answer arrives after.
      const lateRead = new Request('http://localhost/api/stages/anon-course/roster', {
        headers: { ...SAME_ORIGIN_JSON, cookie: ANON_COOKIE },
      });

      const { POST: claim } = await import('@/runtime/routes/identity-claim');
      const claimed = await claim(
        new Request('http://localhost/api/identity/claim', {
          method: 'POST',
          headers: { ...as('alice'), cookie: ANON_COOKIE, ...SAME_ORIGIN_JSON },
          body: '{}',
        }),
      );
      expect(claimed.status).toBe(200);
      expect(claimed.headers.getSetCookie()).toEqual([
        expect.stringMatching(/^anonymous_id=;.*Max-Age=0/),
      ]);

      // The late answer renews the retired value: the browser holds it again.
      const late = await readRoster(lateRead as never, { id: 'anon-course' });
      expect(late.headers.getSetCookie()).toEqual([
        expect.stringMatching(new RegExp(`^anonymous_id=${ANON_UUID};.*Max-Age=34560000`)),
      ]);
      const merges = async () =>
        Number(
          (
            (await pool.query('SELECT count(*)::int AS n FROM owner_merges')).rows[0] as {
              n: number;
            }
          ).n,
        );
      const mergesAfterClaim = await merges();

      // Its next writes, alone or beside the account, write nothing under it.
      const retiredWrite = await handlePersistenceRequest(
        new Request('http://localhost/api/persistence/runtime/sessions', {
          method: 'POST',
          headers: { ...SAME_ORIGIN_JSON, cookie: ANON_COOKIE },
          body: JSON.stringify({
            id: 'after-claim',
            kind: 'chat',
            stageId: 'after-claim',
            learnerKey: `anon:${ANON_UUID}`,
            status: 'active',
            createdAt: new Date(2).toISOString(),
            updatedAt: new Date(2).toISOString(),
          }),
        }),
      );
      expect(retiredWrite.status).toBe(403);
      await expect(retiredWrite.json()).resolves.toMatchObject({
        error: { code: 'OWNER_RETIRED' },
      });
      // Cleared again, and not renewed by the same answer.
      expect(retiredWrite.headers.getSetCookie()).toEqual([
        expect.stringMatching(/^anonymous_id=;.*Max-Age=0/),
      ]);
      const retiredBind = await bind({ cookie: ANON_COOKIE });
      expect(retiredBind.status).toBe(403);
      expect(retiredBind.headers.getSetCookie()).toEqual([
        expect.stringMatching(/^anonymous_id=;.*Max-Age=0/),
      ]);
      const beside = await bind({ ...as('alice'), cookie: ANON_COOKIE });
      expect(beside.status).toBe(200);
      expect(beside.headers.getSetCookie().some((value) => value.includes(ANON_UUID))).toBe(false);

      expect(
        (await pool.query("SELECT id FROM runtime_sessions WHERE id = 'after-claim'")).rows,
      ).toEqual([]);
      expect(
        (await pool.query('SELECT owner_id FROM stage_meta WHERE owner_id = $1', [ANON])).rows,
      ).toEqual([]);
      expect((await pool.query('SELECT owner_id FROM legacy_import_bindings')).rows).toEqual([
        { owner_id: 'user:alice' },
      ]);
      expect(await merges()).toBe(mergesAfterClaim);
    },
  );

  // ---- the fence -----------------------------------------------------------

  function concrete(path: string): string {
    return path
      .replace(':id', 'fence-course')
      .replace(':sceneId', 'fence-scene')
      .replace(':s', 'fence-course')
      .replace(':l', 'user%3Aalice');
  }

  async function send(
    endpoint: (typeof FENCED_ENDPOINTS)[number],
    headers: Record<string, string>,
  ): Promise<Response> {
    const url = `http://localhost${concrete(endpoint.path)}`;
    const hasBody = !['GET', 'HEAD'].includes(endpoint.method);
    // Bodies a route accepts, so every request gets as far as resolving its
    // owner.
    const bodies: Record<string, unknown> = {
      'POST /api/v1/folders': { name: 'Fence' },
      'POST /api/v1/courses/:id/move': { folderId: null },
      'POST /api/v1/courses/:id/create': { stage: {}, scenes: [] },
    };
    const body = bodies[`${endpoint.method} ${endpoint.path}`] ?? {};
    const request = new Request(url, {
      method: endpoint.method,
      headers: { ...SAME_ORIGIN_JSON, ...headers },
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
    });
    if (endpoint.route === 'runtime/routes/persistence.ts') {
      const { handlePersistenceRequest } = await import('@/runtime/routes/persistence');
      return handlePersistenceRequest(request);
    }
    const modules: Record<string, () => Promise<Record<string, unknown>>> = {
      'lib/server/runtime-forward/browser-request.ts': async () => ({
        [endpoint.method]: (request: Request) =>
          answerBrowserRequest(request, async () => Response.json({})),
      }),
      'runtime/routes/model-config-import.ts': () => import('@/runtime/routes/model-config-import'),
      'runtime/routes/agents-import.ts': () => import('@/runtime/routes/agents-import'),
    };
    const load = modules[endpoint.route];
    if (!load) throw new Error(`No handler table entry for ${endpoint.route}`);
    const handler = (await load())[endpoint.method] as (request: Request) => Promise<Response>;
    return handler(request);
  }

  it.each(FENCED_ENDPOINTS.map((endpoint) => [`${endpoint.method} ${endpoint.path}`, endpoint]))(
    '%s refuses an importer request of an owner that does not hold the browser',
    async (_label, endpoint) => {
      expect(await bound(as('alice'))).toBe(true);

      const foreign = await send(endpoint, {
        ...as('bob'),
        'x-openmaic-legacy-import': BROWSER,
      });
      expect(foreign.status).toBe(409);
      if (endpoint.method !== 'HEAD') {
        await expect(foreign.json()).resolves.toMatchObject({
          error: { code: 'LEGACY_IMPORT_NOT_BOUND' },
        });
      }
      const unbound = await send(endpoint, {
        ...as('alice'),
        'x-openmaic-legacy-import': OTHER_BROWSER,
      });
      expect(unbound.status).toBe(409);

      // The holder passes the fence (whatever the route then answers), and a
      // request without the header is not fenced at all.
      const holder = await send(endpoint, { ...as('alice'), 'x-openmaic-legacy-import': BROWSER });
      expect(holder.status).not.toBe(409);
      const plain = await send(endpoint, as('bob'));
      expect(plain.status).not.toBe(409);
    },
  );

  it('answers 400 for a malformed browser id in the header', async () => {
    const response = await send(FENCED_ENDPOINTS[0], {
      ...as('alice'),
      'x-openmaic-legacy-import': 'not-hex',
    });
    expect(response.status).toBe(400);
  });

  it('answers 503 with the minted cookie when the binding cannot be read', async () => {
    const query = vi.spyOn(pool, 'query').mockRejectedValue(new Error('database is down'));
    try {
      const response = await send(FENCED_ENDPOINTS[0], { [LEGACY_IMPORT_HEADER]: BROWSER });
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: 'PERSISTENCE_UNAVAILABLE' },
      });
      expect(response.headers.get('set-cookie')).toMatch(/^anonymous_id=/);
    } finally {
      query.mockRestore();
    }
  });

  it('uses one header name on both sides', () => {
    expect(CLIENT_HEADER).toBe(LEGACY_IMPORT_HEADER);
  });

  it('lists every route the importer clients reach', () => {
    const source = readFileSync(join(process.cwd(), 'lib/legacy-browser-import/server.ts'), 'utf8');
    const paths = new Set([...source.matchAll(/'(\/api\/[^']*)'/g)].map((match) => match[1]!));
    const fenced = FENCED_ENDPOINTS.map((endpoint) => endpoint.path);
    for (const path of paths) {
      if (path === BINDING_ENDPOINT) continue;
      expect(
        fenced.some((candidate) => candidate === path || candidate.startsWith(`${path}/`)),
        `${path} is reached by the importer but not in FENCED_ENDPOINTS`,
      ).toBe(true);
    }
    for (const endpoint of FENCED_ENDPOINTS) {
      expect(() => readFileSync(join(process.cwd(), endpoint.route))).not.toThrow();
    }
  });

  it('fences the course requests, which the generated SDK builds', async () => {
    const sent: string[] = [];
    const stage = { id: 'fence-course', name: 'x', createdAt: 1, updatedAt: 1 };
    const clients = connectImportServer(BROWSER, async (url, init) => {
      expect(new Headers(init?.headers).get(LEGACY_IMPORT_HEADER)).toBe(BROWSER);
      sent.push(`${init?.method} ${new URL(String(url), 'http://localhost').pathname}`);
      return Response.json({
        ...{ courses: [], folders: [], resource: { type: 'folder', id: 'f' } },
        ...{ owned: true, scenes: [], stage },
      });
    });

    await clients.listOwnedStages();
    await clients.folders.list();
    await clients.folders.create('Folder');
    await clients.folders.setMembership('fence-course', 'f');
    await clients.courses.add({ stage, scenes: [] } as never);
    await clients.courses.change('fence-course', (content) => {
      content.stage.style = 'plain';
      return true;
    });

    const fenced = FENCED_ENDPOINTS.filter(({ path }) => path.startsWith('/api/v1/'));
    const sdk = sent.filter((request) => request.includes('/api/v1/'));
    expect(sdk.sort()).toEqual(
      fenced.map(({ method, path }) => `${method} ${concrete(path)}`).sort(),
    );
  });
});
