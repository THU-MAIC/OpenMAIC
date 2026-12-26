import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import type { OwnerAuthMethod } from '@/lib/server/identity/types';

/**
 * The seam end to end: real routes, a real (in-memory) database, no mocked
 * owner resolution. One half registers a host auth method and checks that it
 * alone decides who owns what across the persistence route, `/api/v1` and
 * publish; the other half pins that the built-ins still decide publish exactly
 * as before — refused for an anonymous cookie owner, allowed for the shared
 * owner.
 */

class PGlitePool {
  constructor(readonly db: PGlite) {}

  query(text: string, params?: unknown[]) {
    return this.db.query(text, params);
  }

  async connect() {
    return {
      query: (text: string, params?: unknown[]) => this.db.query(text, params),
      release() {},
    };
  }

  on() {}

  async end() {
    await this.db.close();
  }
}

function courseDocument(id: string, name = 'Seam course') {
  const now = 1_800_000_000_000;
  return {
    stage: { id, name, createdAt: now, updatedAt: now },
    scenes: [],
    outline: {
      outlines: [],
      requirement: name,
      generationComplete: false,
      createdAt: now,
      updatedAt: now,
    },
  };
}

function ownerStore(pool: PGlitePool, ownerId: string) {
  return createOwnerBoundDocumentStore({
    pool,
    ownerId,
    validateScene: validateAppScene,
    validateStage: validateAppStage,
  });
}

/**
 * `x-test-user: <name>` is a signed-in user who may publish, `x-test-user: bad`
 * an invalid credential. Registered without the anonymous fallback, so a
 * missing header is refused too.
 */
const headerMethod: OwnerAuthMethod = {
  name: 'test-header',
  authenticate: async (req) => {
    const user = req.headers.get('x-test-user');
    if (!user) return { status: 'not-applicable' };
    if (user === 'bad') return { status: 'invalid' };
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

const OWNER_COOKIE = '11111111-1111-4111-8111-111111111111';

describe('owner identity seam through the routes', () => {
  let pool: PGlitePool;
  let web: typeof import('../../helpers/web-runtime');
  let runtime: Awaited<ReturnType<(typeof web)['startTestRuntime']>> | undefined;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', `postgres://owner-seam-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    web = await import('../../helpers/web-runtime');
  });

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    const { resetOwnerAuthenticationForTests } = await import('@/lib/server/identity/registry');
    resetOwnerAuthenticationForTests();
    await pool.end();
    vi.unstubAllEnvs();
  });

  async function persistence(path: string, user: string, init: RequestInit = {}) {
    const { handlePersistenceRequest } = await import('@/app/api/persistence/[...path]/route');
    return handlePersistenceRequest(
      new Request(`http://localhost/api/persistence${path}`, {
        ...init,
        headers: { 'x-test-user': user, 'content-type': 'application/json' },
      }),
      { poolFactory: () => pool as never },
    );
  }

  // Started on first use: a Runtime resolves its local owner when it starts, and
  // the auth methods cannot be configured after that.
  async function listCourses(headers: Record<string, string>) {
    runtime ??= await web.startTestRuntime();
    return web.v1('GET', '/courses', headers);
  }

  async function publish(stageId: string, headers: Record<string, string>) {
    const { POST } = await import('@/app/api/stages/[id]/publish/route');
    return POST(
      new NextRequest(`http://localhost/api/stages/${stageId}/publish`, {
        method: 'POST',
        headers,
      }),
      { params: Promise.resolve({ id: stageId }) },
    );
  }

  it('lets a host auth method decide ownership for persistence, /api/v1 and publish', async () => {
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    configureOwnerAuthentication({ methods: [headerMethod], anonymousFallback: false });
    const stageId = 'stage-seam-host';

    const created = await persistence(`/documents/${stageId}`, 'alice', {
      method: 'PUT',
      body: JSON.stringify(courseDocument(stageId)),
    });
    expect(created.status).toBeLessThan(300);
    // No anonymous identity is minted for a host-authenticated request.
    expect(created.headers.has('set-cookie')).toBe(false);

    const foreignWrite = await persistence(`/documents/${stageId}`, 'bob', {
      method: 'PUT',
      body: JSON.stringify(courseDocument(stageId, 'Foreign edit')),
    });
    expect(foreignWrite.status).toBe(403);

    await expect((await listCourses({ 'x-test-user': 'alice' })).json()).resolves.toMatchObject({
      courses: [expect.objectContaining({ id: stageId })],
    });
    await expect((await listCourses({ 'x-test-user': 'bob' })).json()).resolves.toEqual({
      courses: [],
    });

    expect((await publish(stageId, { 'x-test-user': 'bob' })).status).toBe(403);
    const published = await publish(stageId, { 'x-test-user': 'alice' });
    expect(published.status).toBe(200);
    await expect(published.json()).resolves.toMatchObject({ success: true });
  }, 30_000);

  it('answers an invalid credential with 401 on every surface, never as an anonymous owner', async () => {
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    configureOwnerAuthentication({ methods: [headerMethod], anonymousFallback: false });
    const stageId = 'stage-seam-invalid';
    await ownerStore(pool, 'user:alice').saveDocument(courseDocument(stageId));

    const responses = [
      await persistence(`/documents/${stageId}`, 'bad'),
      await persistence(`/documents/${stageId}`, 'bad', {
        method: 'PUT',
        body: JSON.stringify(courseDocument(stageId, 'Hijack')),
      }),
      await listCourses({ 'x-test-user': 'bad' }),
      await publish(stageId, { 'x-test-user': 'bad' }),
    ];

    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(response.headers.has('set-cookie')).toBe(false);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: 'INVALID_CREDENTIAL' },
      });
    }
  }, 30_000);

  it('keeps refusing publish for an anonymous cookie owner (built-in anonymousCookie)', async () => {
    const stageId = 'stage-seam-anonymous';
    await ownerStore(pool, `anon:${OWNER_COOKIE}`).saveDocument(courseDocument(stageId));

    const response = await publish(stageId, { cookie: `anonymous_id=${OWNER_COOKIE}` });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'login_required' });
  });

  it('keeps allowing publish for the shared owner (built-in sharedTeam)', async () => {
    vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', 'team-alpha');
    const stageId = 'stage-seam-shared';
    await ownerStore(pool, 'team-alpha').saveDocument(courseDocument(stageId));

    const response = await publish(stageId, { cookie: `anonymous_id=${OWNER_COOKIE}` });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true });
    expect(response.headers.has('set-cookie')).toBe(false);
  });

  it('serves one library to every browser, allows publish and mints nothing (built-in singleUser)', async () => {
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    const stageId = 'stage-seam-single';
    await ownerStore(pool, 'local').saveDocument(courseDocument(stageId));

    // A browser with no cookie at all sees the single owner's library, and is
    // not handed an anonymous identity.
    const listed = await listCourses({});
    expect(listed.status).toBe(200);
    expect(listed.headers.has('set-cookie')).toBe(false);
    await expect(listed.json()).resolves.toMatchObject({
      courses: [expect.objectContaining({ id: stageId })],
    });

    const response = await publish(stageId, {});
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true });
    expect(response.headers.has('set-cookie')).toBe(false);
  }, 30_000);

  it('keeps earlier anonymous courses apart until an explicit claim (singleUser, default trigger)', async () => {
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    vi.stubEnv('OWNER_CLAIM_TRIGGER', '');
    const stageId = 'stage-seam-single-explicit';
    await ownerStore(pool, `anon:${OWNER_COOKIE}`).saveDocument(courseDocument(stageId));
    const cookie = `anonymous_id=${OWNER_COOKIE}`;

    // The browser's own request does not merge anything by itself.
    const before = await listCourses({ cookie });
    await expect(before.json()).resolves.toEqual({ courses: [] });
    expect(before.headers.has('set-cookie')).toBe(false);

    const { POST } = await import('@/app/api/identity/claim/route');
    const claimed = await POST(
      new Request('http://localhost/api/identity/claim', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: '{}',
      }),
    );
    expect(claimed.status).toBe(200);
    await expect(claimed.json()).resolves.toMatchObject({ status: 'claimed' });

    await expect((await listCourses({})).json()).resolves.toMatchObject({
      courses: [expect.objectContaining({ id: stageId })],
    });
  }, 30_000);

  it("claims a browser's earlier anonymous courses into the single owner (OWNER_CLAIM_TRIGGER=auto)", async () => {
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    vi.stubEnv('OWNER_CLAIM_TRIGGER', 'auto');
    const stageId = 'stage-seam-single-claimed';
    await ownerStore(pool, `anon:${OWNER_COOKIE}`).saveDocument(courseDocument(stageId));

    // Before the browser that owns it shows up, the course is not the single owner's.
    await expect((await listCourses({})).json()).resolves.toEqual({ courses: [] });

    const listed = await listCourses({ cookie: `anonymous_id=${OWNER_COOKIE}` });
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toMatchObject({
      courses: [expect.objectContaining({ id: stageId })],
    });
    // The spent anonymous cookie is dropped.
    expect(listed.headers.get('set-cookie')).toMatch(/anonymous_id=;/);

    await expect((await listCourses({})).json()).resolves.toMatchObject({
      courses: [expect.objectContaining({ id: stageId })],
    });
  }, 30_000);
});
