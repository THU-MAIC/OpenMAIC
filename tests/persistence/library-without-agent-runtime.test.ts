import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OwnerAuthMethod } from '@/lib/server/identity/types';

/**
 * The course library and folders need server persistence (a DATABASE_URL),
 * not the agent runtime. This suite drives the REAL routes and Runtime, the real
 * owner-bound store, the real feature flags and the real owner identity seam
 * against an in-memory PostgreSQL, once with the agent runtime off and once
 * with it on, and requires the same outcome from both.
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

/** A host method that signs in a publisher on one header; anyone else stays anonymous. */
const PUBLISHER_HEADER = 'x-test-publisher';
const publisherMethod: OwnerAuthMethod = {
  name: 'test-publisher',
  authenticate: async (req) =>
    req.headers.get(PUBLISHER_HEADER) === 'alice'
      ? {
          status: 'authenticated',
          principal: {
            ownerId: 'user:alice',
            kind: 'user',
            roles: new Set(['course:publish']),
            assurance: 'verified',
          },
        }
      : { status: 'not-applicable' },
};

const asPublisher = { [PUBLISHER_HEADER]: 'alice' };
const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe.each([
  ['off', undefined],
  ['on', 'true'],
])('course library with the agent runtime %s', (_label, runtimeFlag) => {
  let pool: PGlitePool;
  let web: typeof import('../helpers/web-runtime');
  let runtime: Awaited<ReturnType<(typeof web)['startTestRuntime']>>;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', `postgres://library-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', runtimeFlag ?? '');
    const { resetOwnerAuthenticationForTests } = await import('@/lib/server/identity/registry');
    resetOwnerAuthenticationForTests();
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    configureOwnerAuthentication({ methods: [publisherMethod] });
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    web = await import('../helpers/web-runtime');
    runtime = await web.startTestRuntime();
  }, 30_000);

  afterEach(async () => {
    await runtime?.close();
    const { resetOwnerAuthenticationForTests } = await import('@/lib/server/identity/registry');
    resetOwnerAuthenticationForTests();
    await pool.end();
    vi.unstubAllEnvs();
  });

  it('reports the runtime state and server persistence through the probe', async () => {
    const { GET } = await import('@/app/api/agent/runtime/route');
    await expect((await GET()).json()).resolves.toEqual({
      enabled: runtimeFlag === 'true',
      runtimeEnabled: runtimeFlag === 'true',
      persistence: true,
    });
  });

  it('lists an empty library for a new anonymous visitor and mints its owner cookie', async () => {
    const response = await web.v1('GET', '/courses');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ courses: [] });
    expect(response.headers.get('set-cookie')).toMatch(/anonymous_id=/);
  });

  it('creates, files, reads, publishes and deletes courses and folders', async () => {
    const publish = await import('@/app/api/stages/[id]/publish/route');
    const unpublish = await import('@/app/api/stages/[id]/unpublish/route');
    const stageMeta = await import('@/app/api/stage-meta/[stageId]/route');
    const read = async (path: string) => {
      const response = await web.v1('GET', path, asPublisher);
      expect(response.status).toBe(200);
      return response.json();
    };
    const command = async (path: string, body?: object) => {
      const response = await web.v1('POST', path, asPublisher, body);
      expect(response.status).toBe(202);
      return ((await response.json()) as { resource: { id: string } }).resource.id;
    };

    // Create a course and see it in the library.
    const id = await command('/courses', { name: 'Day 1' });
    await expect(read('/courses')).resolves.toEqual({
      courses: [expect.objectContaining({ id, name: 'Day 1' })],
    });

    // Folder CRUD and membership.
    const folderId = await command('/folders', { name: 'Week 1' });
    await command(`/courses/${id}/move`, { folderId });
    await command(`/folders/${folderId}/rename`, { name: 'Week one' });
    await expect(read('/folders')).resolves.toEqual({
      folders: [expect.objectContaining({ id: folderId, name: 'Week one' })],
    });
    await expect(read('/courses')).resolves.toEqual({
      courses: [expect.objectContaining({ id, folderId })],
    });

    // Rename and read.
    await command(`/courses/${id}/rename`, { name: 'Day one' });
    await expect(read(`/courses/${id}/snapshot`)).resolves.toMatchObject({
      name: 'Day one',
      scenes: [],
    });
    await expect(read(`/courses/${id}/scenes?ids=scene-1`)).resolves.toMatchObject({ scenes: [] });

    // Publishing.
    const post = (action: string) =>
      new NextRequest(`http://localhost/api/stages/${id}/${action}`, {
        method: 'POST',
        headers: asPublisher,
      });
    expect((await publish.POST(post('publish'), params(id))).status).toBe(200);
    const publicState = await stageMeta.GET(
      new NextRequest(`http://localhost/api/stage-meta/${id}`),
      { params: Promise.resolve({ stageId: id }) },
    );
    expect(publicState.status).toBe(200);
    await expect(publicState.json()).resolves.toMatchObject({ isPublic: true });
    expect((await unpublish.POST(post('unpublish'), params(id))).status).toBe(200);

    // Cleanup paths.
    await command(`/folders/${folderId}/delete`);
    await command(`/courses/${id}/delete`);
    await expect(read('/courses')).resolves.toEqual({ courses: [] });
  });
});
