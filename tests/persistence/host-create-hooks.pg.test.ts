/**
 * The course hooks on a real PostgreSQL, where transactions run on separate
 * connections: the host's attributes are atomic with the course, no lock is
 * left behind, and concurrent creates of one id by one owner run the hooks
 * exactly once.
 */
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import { SCHEMA_BOOTSTRAP_LOCK_KEY } from '@/lib/persistence/schema-bootstrap-lock';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { CourseHooks } from '@/lib/server/persistence-hooks/types';

const contractUrl = process.env.PG_CONTRACT_URL;
const TEST_SCHEMA = 'openmaic_host_create_hooks_test';
/** This suite's connections, told apart from other suites' in `pg_locks`. */
const POOL_NAME = 'host-create-hooks-suite';
const OWNER = 'user:alice';
const NOW = 1_800_000_000_000;

function courseDocument(stageId: string, name = stageId) {
  return {
    stage: { id: stageId, name, createdAt: NOW, updatedAt: NOW },
    scenes: [],
    outline: {
      outlines: [],
      requirement: name,
      generationComplete: false,
      createdAt: NOW,
      updatedAt: NOW,
    },
  };
}

describe.skipIf(!contractUrl)('host create hooks on PostgreSQL', () => {
  let admin: Pool;
  let pool: Pool;
  const previousEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    ASSET_S3_BUCKET: process.env.ASSET_S3_BUCKET,
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    pool = new Pool({
      connectionString: contractUrl,
      options: `-c search_path=${TEST_SCHEMA}`,
      max: 6,
      application_name: POOL_NAME,
    });
    const databaseUrl = `${contractUrl}${contractUrl!.includes('?') ? '&' : '?'}application_name=host-create-hooks`;
    process.env.DATABASE_URL = databaseUrl;
    process.env.ASSET_S3_BUCKET = '';
    await getServerPersistenceProvider(databaseUrl, () => pool);
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.end();
  });

  function store(courses: CourseHooks) {
    return createOwnerBoundDocumentStore({
      pool,
      ownerId: OWNER,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
      createHooks: { name: 'host', courses },
    });
  }

  async function counts(stageId: string) {
    const one = async (sql: string) =>
      Number((await pool.query<{ n: string }>(sql, [stageId])).rows[0]!.n);
    return {
      stages: await one('SELECT COUNT(*) AS n FROM document_stages WHERE id = $1'),
      meta: await one('SELECT COUNT(*) AS n FROM stage_meta WHERE stage_id = $1'),
      attributes: await one('SELECT COUNT(*) AS n FROM course_host_attributes WHERE stage_id = $1'),
    };
  }

  const admitting = () =>
    vi.fn<NonNullable<CourseHooks['authorizeCreate']>>(async () => ({
      allow: true,
      attributes: { plan: 'pro' },
    }));

  it('commits the attributes with the course, and rolls both back when the create fails', async () => {
    const authorizeCreate = admitting();
    await store({ authorizeCreate }).saveDocument(courseDocument('stage-pg-ok'));
    await expect(counts('stage-pg-ok')).resolves.toEqual({ stages: 1, meta: 1, attributes: 1 });

    await expect(
      store({ authorizeCreate }).createDocument(courseDocument('stage-pg-fail'), {
        inTransaction: async () => {
          throw new Error('checkpoint failed');
        },
      }),
    ).rejects.toThrow('checkpoint failed');
    expect(authorizeCreate).toHaveBeenCalledTimes(2);
    await expect(counts('stage-pg-fail')).resolves.toEqual({ stages: 0, meta: 0, attributes: 0 });
  });

  it('runs the hooks once for concurrent creates of one id, and leaves no lock held', async () => {
    const authorizeCreate = admitting();
    const onCreated = vi.fn();
    const hooks = { authorizeCreate, onCreated };

    const results = await Promise.allSettled(
      Array.from({ length: 4 }, (_, index) =>
        store(hooks).saveDocument(courseDocument('stage-pg-race', `Attempt ${index}`)),
      ),
    );
    // Every attempt succeeds: one creates, the others commit as updates.
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
      'fulfilled',
    ]);
    expect(authorizeCreate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    await expect(counts('stage-pg-race')).resolves.toEqual({ stages: 1, meta: 1, attributes: 1 });

    // The create's locks are transaction-scoped: nothing is left held by this suite's
    // connections. (Other suites may hold advisory locks of their own against
    // this database at the same moment -- a schema bootstrap, or the owner
    // identity locks the claim suite parks on -- so only this pool counts.)
    const held = await pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM pg_locks
        WHERE locktype = 'advisory' AND granted
          AND NOT (classid = 0 AND objsubid = 1 AND objid = $1::bigint::oid)
          AND pid IN (SELECT pid FROM pg_stat_activity WHERE application_name = $2)`,
      [SCHEMA_BOOTSTRAP_LOCK_KEY, POOL_NAME],
    );
    expect(Number(held.rows[0]!.n)).toBe(0);
  });

  it('a second create of one id waits for the first and saves as an update, never as reserved', async () => {
    // The interleaving that used to refuse the second create: its ownership
    // probe runs before the first create commits, and its document probe
    // after. The second create's connection holds its document probe until
    // the first create has committed, so without the per-id create lock that
    // interleaving happens every time.
    let firstParked!: () => void;
    const parked = new Promise<void>((resolve) => (firstParked = resolve));
    let releaseFirst!: () => void;
    const released = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstCommitted!: () => void;
    const committed = new Promise<void>((resolve) => (firstCommitted = resolve));
    const authorizeCreate = admitting().mockImplementationOnce(async () => {
      firstParked();
      await released;
      return { allow: true, attributes: { plan: 'pro' } };
    });
    const first = store({ authorizeCreate }).saveDocument(
      courseDocument('stage-pg-probe', 'First'),
    );
    await parked;

    const heldBetweenProbes = {
      async connect() {
        const client = await pool.connect();
        return {
          query: async (text: string, params?: unknown[]) => {
            if (text.includes('SELECT EXISTS(SELECT 1 FROM document_stages')) await committed;
            return client.query(text, params);
          },
          release: () => client.release(),
        };
      },
    };
    const second = createOwnerBoundDocumentStore({
      pool: heldBetweenProbes,
      ownerId: OWNER,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
      createHooks: { name: 'host', courses: { authorizeCreate } },
    }).saveDocument(courseDocument('stage-pg-probe', 'Second'));

    // Let the second create reach whatever it waits on, then commit the first.
    await new Promise((resolve) => setTimeout(resolve, 200));
    releaseFirst();
    await first;
    firstCommitted();

    await expect(second).resolves.toBeUndefined();
    // One create, one update: the hooks ran once, and the second save won.
    expect(authorizeCreate).toHaveBeenCalledTimes(1);
    await expect(counts('stage-pg-probe')).resolves.toEqual({ stages: 1, meta: 1, attributes: 1 });
    const name = await pool.query<{ name: string }>(
      'SELECT name FROM document_stages WHERE id = $1',
      ['stage-pg-probe'],
    );
    expect(name.rows[0]?.name).toBe('Second');
  });

  it('gates concurrent operations on one shared store instance by their own operation', async () => {
    const authorizeCreate = admitting();
    // One instance for every call, as an agent run shares one store with all
    // of its tools; each call runs on its own pooled connection.
    const shared = store({ authorizeCreate });
    await shared.saveDocument(courseDocument('stage-pg-shared-read'));
    authorizeCreate.mockClear();

    const results = await Promise.allSettled([
      shared.saveDocument(courseDocument('stage-pg-shared-a')),
      shared.loadDocument('stage-pg-shared-read'),
      shared.saveDocument(courseDocument('stage-pg-shared-b')),
      shared.loadDocument('stage-pg-shared-missing'),
      shared.saveDocument(courseDocument('stage-pg-shared-c')),
    ]);

    expect(results.map((result) => result.status)).toEqual(Array(5).fill('fulfilled'));
    for (const id of ['stage-pg-shared-a', 'stage-pg-shared-b', 'stage-pg-shared-c']) {
      await expect(counts(id)).resolves.toEqual({ stages: 1, meta: 1, attributes: 1 });
    }
    expect(authorizeCreate.mock.calls.map(([{ courseId }]) => courseId).sort()).toEqual([
      'stage-pg-shared-a',
      'stage-pg-shared-b',
      'stage-pg-shared-c',
    ]);
  });
});
