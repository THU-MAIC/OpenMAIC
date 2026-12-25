import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { ConnectableQueryable } from '@openmaic/storage/server/reference';

import {
  ensureOwnerMaterialSchema,
  MaterialQuotaExceededError,
  ownerMaterialQuotaLockKey,
  type RegisterOwnerMaterialInput,
} from '@/lib/persistence/owner-materials';

import { UPGRADE_SCENARIOS } from './_owner-material-upgrade-scenarios';
import { registerOwnerMaterial } from './_owner-materials';

const contractUrl = process.env.PG_CONTRACT_URL;

/** Wait until this test's waiter backend is blocked by its holder's locks. */
async function waitForLockWaiter(pool: Pool, waiterPid: number, holderPid: number): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const waiting = await pool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE pid = $1::int AND $2::int = ANY(pg_blocking_pids(pid))`,
      [waiterPid, holderPid],
    );
    if (waiting.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('no backend blocked on a lock: the reservation never contended');
}

describe.skipIf(!contractUrl)('owner material quota reservations on PostgreSQL', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: contractUrl });
    await ensureOwnerMaterialSchema(pool as unknown as ConnectableQueryable);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE owner_material');
  });

  afterAll(async () => {
    await pool.end();
  });

  const input = (id: string): RegisterOwnerMaterialInput => ({
    id,
    ownerId: 'owner-1',
    kind: 'source',
    mime: 'application/pdf',
    bytes: 10,
    originalName: `${id}.pdf`,
    ossKey: `materials/owner-1/${id}`,
    extraction: { status: 'idle' },
  });

  it('rejects the second of two concurrent reservations for one remaining slot', async () => {
    // Two separate connections (each register call checks out its own), both
    // racing for the owner's last slot. The per-owner advisory lock serializes
    // the read-check-insert, so exactly one may pass.
    const limits = { maxCount: 1, maxTotalBytes: 10_000 };
    const results = await Promise.allSettled([
      registerOwnerMaterial(pool as unknown as ConnectableQueryable, input('mat-a'), limits),
      registerOwnerMaterial(pool as unknown as ConnectableQueryable, input('mat-b'), limits),
    ]);

    const accepted = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      MaterialQuotaExceededError,
    );

    const rows = await pool.query<{ id: string }>('SELECT id FROM owner_material');
    expect(rows.rows).toHaveLength(1);
  });

  it('parks a concurrent reservation at the per-owner advisory lock before its usage read', async () => {
    // Manual mirror of registerOwnerMaterial's transaction with a barrier after
    // the first usage read: the second connection must wait at the advisory
    // lock, so its usage read runs only after the first reservation commits and
    // sees the consumed slot -- the interleaving that used to double-spend now
    // serializes into one acceptance and one rejection.
    const lockKey = ownerMaterialQuotaLockKey('owner-1');
    const usageSql = `SELECT COUNT(*)::text AS count
        FROM owner_material
       WHERE owner_id = $1 AND kind = 'source' AND deleted_at IS NULL`;
    const insertSql = `INSERT INTO owner_material
        (id, owner_id, kind, mime, bytes, original_name, oss_key, sha256,
         status, extraction, created_at)
      VALUES ($1, 'owner-1', 'source', 'application/pdf', 10, $2, 'materials/owner-1/a',
              NULL, 'uploading', NULL, $3)`;

    const first = await pool.connect();
    const second = await pool.connect();
    try {
      const holderPid = Number(
        (await first.query<{ pid: number | string }>('SELECT pg_backend_pid() AS pid')).rows[0]!
          .pid,
      );
      const waiterPid = Number(
        (await second.query<{ pid: number | string }>('SELECT pg_backend_pid() AS pid')).rows[0]!
          .pid,
      );

      await first.query('BEGIN');
      await first.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
      const before = await first.query<{ count: string }>(usageSql, ['owner-1']);
      expect(Number(before.rows[0]!.count)).toBe(0);

      // Start the second reservation. It parks at the advisory lock, so its
      // usage read cannot run until the first reservation commits.
      const secondReservation = (async () => {
        await second.query('BEGIN');
        await second.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
        const usage = await second.query<{ count: string }>(usageSql, ['owner-1']);
        if (Number(usage.rows[0]!.count) >= 1) {
          throw new MaterialQuotaExceededError('count', 1);
        }
        await second.query(insertSql, ['mat-b', 'b.pdf', Date.now()]);
        await second.query('COMMIT');
      })();
      const outcome = expect(secondReservation).rejects.toBeInstanceOf(MaterialQuotaExceededError);

      // Barrier after the first usage read: the second connection is genuinely
      // blocked on the advisory lock, before it has read any usage.
      await waitForLockWaiter(pool, waiterPid, holderPid);

      await first.query(insertSql, ['mat-a', 'a.pdf', Date.now()]);
      await first.query('COMMIT');

      await outcome;
      const rows = await pool.query<{ id: string }>('SELECT id FROM owner_material');
      expect(rows.rows.map((row) => row.id)).toEqual(['mat-a']);
    } finally {
      // Release the second connection's transaction (and its advisory lock)
      // whatever happened; the first is already committed or rolled back.
      await second.query('ROLLBACK').catch(() => undefined);
      await first.query('ROLLBACK').catch(() => undefined);
      first.release();
      second.release();
    }
  });
});

describe.skipIf(!contractUrl)('owner material schema upgrades on PostgreSQL', () => {
  // Each scenario rebuilds a historical owner_material shape (and one installs
  // a failing trigger), while CI runs other app suites against the same
  // database -- so each gets a schema of its own, reached through
  // search_path, and dropped afterwards. The bootstrap resolves every table
  // through search_path too (current_schema(), ::regclass), so it behaves
  // exactly as it does in a deployment's own schema.
  let serial = 0;
  for (const [name, scenario] of Object.entries(UPGRADE_SCENARIOS)) {
    it(name, async () => {
      serial += 1;
      const schema = `openmaic_owner_material_upgrade_${process.pid}_${serial}`;
      const admin = new Pool({ connectionString: contractUrl });
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.query(`CREATE SCHEMA ${schema}`);
      const scoped = new Pool({
        connectionString: contractUrl,
        options: `-c search_path=${schema}`,
        max: 4,
      });
      try {
        await scenario({
          db: scoped as unknown as Parameters<typeof scenario>[0]['db'],
          pool: scoped as unknown as ConnectableQueryable,
        });
      } finally {
        await scoped.end();
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await admin.end();
      }
    });
  }
});
