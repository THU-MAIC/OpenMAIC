import { randomUUID } from 'node:crypto';
import {
  applySchemaMigrations,
  SCHEMA_MIGRATIONS_TABLE,
  schemaMigrationChecksum,
  verifySchemaMigrations,
} from '@openmaic/storage/pg-migrations';
import type { ConnectableQueryable } from '@openmaic/storage/server/reference';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { withSchemaBootstrapLock } from '@/lib/persistence/schema-bootstrap-lock';
import { APP_SCHEMA_STORES } from '@/lib/persistence/schema-stores';

const contractUrl = process.env.PG_CONTRACT_URL;

describe.skipIf(!contractUrl)('all application migrations in bootstrap order (PostgreSQL)', () => {
  const schema = `bootstrap_all_${randomUUID().replaceAll('-', '')}`;
  let pool: Pool;

  beforeEach(async () => {
    const url = new URL(contractUrl!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    pool = new Pool({ connectionString: url.href });
    await pool.query(`CREATE SCHEMA ${schema}`);
  });

  afterEach(async () => {
    try {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  });

  // Exercise the complete list directly, including stores normally created on first use.
  function bootstrap() {
    return withSchemaBootstrapLock(pool as unknown as ConnectableQueryable, async (locked) => {
      await verifySchemaMigrations(locked, APP_SCHEMA_STORES);
      const applied: number[][] = [];
      for (const set of APP_SCHEMA_STORES) {
        applied.push(await applySchemaMigrations(locked, set));
      }
      await verifySchemaMigrations(locked, APP_SCHEMA_STORES);
      return applied;
    });
  }

  async function records() {
    const result = await pool.query(
      `SELECT store, version, name, checksum, applied_at::text AS applied_at
         FROM ${SCHEMA_MIGRATIONS_TABLE} ORDER BY store, version`,
    );
    return result.rows;
  }

  it('records every migration once and leaves the ledger unchanged on a second boot', async () => {
    expect(await bootstrap()).toEqual(
      APP_SCHEMA_STORES.map(({ migrations }) => migrations.map(({ version }) => version)),
    );
    const first = await records();
    const expected = await Promise.all(
      APP_SCHEMA_STORES.flatMap(({ store, migrations }) =>
        migrations.map(async (migration) => ({
          store,
          version: migration.version,
          name: migration.name,
          checksum: await schemaMigrationChecksum(migration),
          applied_at: expect.any(String),
        })),
      ),
    );
    expect(first).toHaveLength(expected.length);
    expect(first).toEqual(expect.arrayContaining(expected));

    expect(await bootstrap()).toEqual(APP_SCHEMA_STORES.map(() => []));
    expect(await records()).toEqual(first);
  }, 60_000);

  it('rejects a newer last store before applying any earlier store', async () => {
    const last = APP_SCHEMA_STORES.at(-1)!;
    const version = last.migrations.length + 1;
    // Let the runner create the ledger without provisioning any application tables.
    await applySchemaMigrations(pool, { store: last.store, migrations: [] });
    await pool.query(
      `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (store, version, name, checksum)
       VALUES ($1, $2, 'future', 'unknown')`,
      [last.store, version],
    );
    const before = await records();
    await expect(bootstrap()).rejects.toMatchObject({
      name: 'SchemaVersionAheadError',
      store: last.store,
      recordedVersion: version,
    });
    expect(await records()).toEqual(before);
  });
});
