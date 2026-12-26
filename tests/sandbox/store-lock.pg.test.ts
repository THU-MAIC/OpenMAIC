/** Local PG only. No cloud resources. */
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { survivingPool } from '@/lib/persistence/database-connection';
import { type SandboxRow, SandboxStore } from '@/lib/server/sandbox/store';

describe.skipIf(!process.env.PG_CONTRACT_URL)('sandbox lock admission', () => {
  it('exposes only the actual application stop across connections and releases it on failure', async () => {
    const pool = new Pool({ connectionString: process.env.PG_CONTRACT_URL, max: 2 });
    const store = Reflect.construct(SandboxStore, [{ pool }]) as SandboxStore;
    const id = randomUUID(),
      workspaceId = `pbl-${randomUUID()}`;
    const row = { id } as SandboxRow;
    try {
      await expect(
        store.exclusive(id, async (pause) => {
          expect(await store.applicationStopping(row)).toBe(false);
          await pause(workspaceId);
          await pause(workspaceId);
          expect(await store.applicationStopping(row)).toBe(true);
          expect(await store.applicationStopping({ id: randomUUID() } as SandboxRow)).toBe(false);
          throw new Error('provider failed');
        }),
      ).rejects.toThrow('provider failed');
      expect(await store.applicationStopping(row)).toBe(false);
    } finally {
      await pool.end();
    }
  });
  it('stops an operation whose lock went with its connection', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const url = new URL(process.env.PG_CONTRACT_URL!);
    url.searchParams.set('application_name', `lock-${randomUUID()}`);
    const pool = survivingPool(new Pool({ connectionString: url.href, max: 4 }));
    const store = Reflect.construct(SandboxStore, [{ pool }]) as SandboxStore;
    const admin = new Pool({ connectionString: process.env.PG_CONTRACT_URL });
    const id = randomUUID();
    const work = async () => (await pool.query('SELECT 1 AS ok')).rows[0].ok;
    let left: Promise<unknown> | undefined;
    try {
      await expect(
        store.exclusive(id, async () => {
          expect(await work()).toBe(1);
          await admin.query(
            'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1',
            [url.searchParams.get('application_name')],
          );
          // The lock is free again, and somebody else changes the environment.
          await vi.waitFor(async () => {
            const { rows } = await admin.query(
              'SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS free',
              [`sandbox.environment:${id}`],
            );
            expect(rows[0].free).toBe(true);
          });
          await new Promise((resolve) => setTimeout(resolve, 200));
          // Started here, but it goes on after the operation.
          left = new Promise((resolve) => setTimeout(resolve, 300)).then(work);
          await expect(pool.connect()).rejects.toThrow('held the lock');
          return work();
        }),
      ).rejects.toThrow('held the lock');
      // Only that operation: the pool itself is connected again.
      expect(await work()).toBe(1);
      expect(await store.exclusive(id, work)).toBe(1);
      expect(await left).toBe(1);
    } finally {
      await pool.end();
      await admin.end();
      vi.restoreAllMocks();
    }
  });
  it('leaves a SQL connection available and releases admission after failure', async () => {
    const pool = new Pool({
      connectionString: process.env.PG_CONTRACT_URL,
      max: 2,
      connectionTimeoutMillis: 500,
    });
    const store = Reflect.construct(SandboxStore, [{ pool }]) as SandboxStore;
    // Separate store instances share one upstream pool and must share the admission bound.
    const other = Reflect.construct(SandboxStore, [{ pool }]) as SandboxStore;
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = store.exclusive(randomUUID(), async () => {
      entered();
      await gate;
      throw new Error('operation failed');
    });
    const firstResult = first.catch((error: Error) => error.message);
    try {
      await ready;
      await expect(
        other.exclusive(randomUUID(), async () => {
          await pool.query('SELECT 1');
        }),
      ).rejects.toMatchObject({ code: 'SANDBOX_BUSY', status: 429 });
      expect((await pool.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
    } finally {
      release();
      expect(await firstResult).toBe('operation failed');
      await expect(
        store.exclusive(randomUUID(), async () => (await pool.query('SELECT 2 AS ok')).rows[0].ok),
      ).resolves.toBe(2);
      await pool.end();
    }
  });
});
