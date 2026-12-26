import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LibraryListContext } from '@/lib/server/persistence-hooks/types';

/**
 * The course list of the web app (`GET /api/v1/courses`) with and without a
 * host library provider, on the real route and Runtime, the real owner-bound
 * store and an in-memory PostgreSQL.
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

const ALICE_COOKIE = '11111111-1111-4111-8111-111111111111';
const BOB_COOKIE = '22222222-2222-4222-8222-222222222222';
const ALICE = `anon:${ALICE_COOKIE}`;
const BOB = `anon:${BOB_COOKIE}`;
const NOW = 1_800_000_000_000;
const OWN = ['stage-alice-a', 'stage-alice-b'].map((id) => expect.objectContaining({ id }));

function courseDocument(stageId: string) {
  return {
    stage: { id: stageId, name: `Course ${stageId}`, createdAt: NOW, updatedAt: NOW },
    scenes: [],
    outline: {
      outlines: [],
      requirement: stageId,
      generationComplete: false,
      createdAt: NOW,
      updatedAt: NOW,
    },
  };
}

describe('library provider', () => {
  let pool: PGlitePool;
  let web: typeof import('../helpers/web-runtime');
  let runtime: Awaited<ReturnType<(typeof web)['startTestRuntime']>>;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', `postgres://library-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    const { resetPersistenceHooksForTests } =
      await import('@/lib/server/persistence-hooks/registry');
    resetPersistenceHooksForTests();
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);

    const { getOwnerScopedDocumentStore } =
      await import('@/lib/server/agent-runtime/owner-scoped-documents');
    const alice = await getOwnerScopedDocumentStore(ALICE);
    const bob = await getOwnerScopedDocumentStore(BOB);
    await alice.saveDocument(courseDocument('stage-alice-b') as never);
    await alice.saveDocument(courseDocument('stage-alice-a') as never);
    await alice.createFolder('folder-alice', 'Alice folder');
    await alice.moveDocumentToFolder('stage-alice-a', 'folder-alice');
    await bob.saveDocument(courseDocument('stage-bob-live') as never);
    await bob.createFolder('folder-bob', 'Bob folder');
    await bob.moveDocumentToFolder('stage-bob-live', 'folder-bob');
    await bob.saveDocument(courseDocument('stage-bob-deleted') as never);
    await bob.deleteDocument('stage-bob-deleted');
    // A document row nobody claimed: the read path refuses it ('unclaimed').
    await pool.query(
      `INSERT INTO document_stages (id, name, created_at, updated_at, data)
       SELECT 'stage-unclaimed', name, created_at, updated_at, data
         FROM document_stages WHERE id = 'stage-bob-live'`,
    );
    // Seeding went through the stores, which sealed the (empty) registration;
    // each test registers its own, as a fresh process would.
    resetPersistenceHooksForTests();
    web = await import('../helpers/web-runtime');
    runtime = await web.startTestRuntime();
  }, 30_000);

  afterEach(async () => {
    await runtime?.close();
    const { resetPersistenceHooksForTests } =
      await import('@/lib/server/persistence-hooks/registry');
    resetPersistenceHooksForTests();
    await pool.end();
    vi.unstubAllEnvs();
  });

  const asAlice = { cookie: `anonymous_id=${ALICE_COOKIE}` };

  async function listAsAlice(): Promise<{ status: number; body: { courses: unknown[] } }> {
    const response = await web.v1('GET', '/courses', asAlice);
    return { status: response.status, body: (await response.json()) as { courses: unknown[] } };
  }

  async function readAsAlice(stageId: string): Promise<number> {
    return (await web.v1('GET', `/courses/${stageId}/snapshot`, asAlice)).status;
  }

  it('lists the owner’s own live courses when no provider is registered', async () => {
    const { status, body } = await listAsAlice();
    expect(status).toBe(200);
    expect(body.courses).toEqual([
      expect.objectContaining({ id: 'stage-alice-a', folderId: 'folder-alice', sceneCount: 0 }),
      expect.objectContaining({ id: 'stage-alice-b', name: 'Course stage-alice-b' }),
    ]);
  });

  it('adds what the provider chooses to the owner’s own, as the same list items', async () => {
    const { configurePersistenceHooks } = await import('@/lib/server/persistence-hooks');
    const contexts: LibraryListContext[] = [];
    configurePersistenceHooks({
      name: 'test-host',
      library: {
        name: 'saved-courses',
        async list(context) {
          contexts.push(context);
          expect((await context.ownedStageIds()).sort()).toEqual([
            'stage-alice-a',
            'stage-alice-b',
          ]);
          return ['stage-bob-live', 'stage-alice-b', 'stage-bob-live'];
        },
      },
    });

    const { status, body } = await listAsAlice();
    expect(status).toBe(200);
    expect(contexts[0]!.principal.ownerId).toBe(ALICE);
    expect(body.courses).toEqual([
      expect.objectContaining({ id: 'stage-alice-a', folderId: 'folder-alice', owned: true }),
      expect.objectContaining({ id: 'stage-alice-b', owned: true }),
      {
        id: 'stage-bob-live',
        seq: expect.any(Number),
        name: 'Course stage-bob-live',
        createdAt: NOW,
        updatedAt: NOW,
        sceneCount: 0,
        owned: false,
      },
    ]);
    // Another owner's folder is not reported; the listed course is readable.
    expect(body.courses[2]).not.toHaveProperty('folderId');
    expect(await readAsAlice('stage-bob-live')).toBe(200);
  });

  it('never lists an id the read path would refuse', async () => {
    const { configurePersistenceHooks } = await import('@/lib/server/persistence-hooks');
    configurePersistenceHooks({
      name: 'test-host',
      library: {
        name: 'leaky',
        list: async () => ['stage-bob-deleted', 'stage-unclaimed', 'stage-missing'],
      },
    });

    const { body } = await listAsAlice();
    expect(body.courses).toEqual(OWN);
    for (const refused of ['stage-bob-deleted', 'stage-unclaimed', 'stage-missing']) {
      expect(await readAsAlice(refused)).toBe(404);
    }
  });

  it('drops ids the read path cannot address instead of failing the listing', async () => {
    const { configurePersistenceHooks } = await import('@/lib/server/persistence-hooks');
    configurePersistenceHooks({
      name: 'test-host',
      library: {
        name: 'echoing',
        list: async () => ['', '.', '..', 'stage\u0000nul', 'lone-\ud800'],
      },
    });

    const { status, body } = await listAsAlice();
    expect(status).toBe(200);
    expect(body.courses).toEqual(OWN);
  });

  it('refuses a provider answer over the documented limit', async () => {
    const { MAX_LIBRARY_STAGE_IDS } = await import('@/lib/persistence/library');
    const { configurePersistenceHooks } = await import('@/lib/server/persistence-hooks');
    configurePersistenceHooks({
      name: 'test-host',
      library: {
        name: 'unbounded',
        list: async () =>
          Array.from({ length: MAX_LIBRARY_STAGE_IDS + 1 }, (_, index) => `stage-${index}`),
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await listAsAlice()).status).toBe(500);
  });

  it('answers 500 for a provider that does not return stage ids', async () => {
    const { configurePersistenceHooks } = await import('@/lib/server/persistence-hooks');
    configurePersistenceHooks({
      name: 'test-host',
      library: { name: 'broken', list: async () => [42] as never },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await listAsAlice()).status).toBe(500);
  });
});
