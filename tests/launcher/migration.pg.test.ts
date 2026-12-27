import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  applySchemaMigrations,
  SCHEMA_MIGRATIONS_TABLE as ledger,
} from '@openmaic/storage/pg-migrations';
import { APP_SCHEMA_STORES as stores } from '@/lib/persistence/schema-stores';
import { openInstance } from '@/launcher/postgres/instance';
import { migrateLocal } from '@/launcher/migrate';
import { remove } from './system';

const bin = process.env.OPENMAIC_TEST_PG_BIN!;
if (!bin && process.env.STORAGE_PG_CONTRACT_REQUIRED === '1')
  throw new Error('Missing OPENMAIC_TEST_PG_BIN');

describe.skipIf(!bin)('strict managed bootstrap', { timeout: 30000 }, () => {
  let home: string;
  let db: Client;
  let server: Awaited<ReturnType<typeof openInstance>>;
  const boot = () => migrateLocal(server.databaseUrl);
  const rows = async () =>
    (await db.query(`SELECT *,applied_at::text FROM ${ledger} ORDER BY store,version`)).rows;
  beforeAll(async () => {
    home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'bootstrap-')));
    server = await openInstance({ home, bin, owner: 'local' }, 'create');
    db = new Client({ connectionString: server.databaseUrl });
    await db.connect();
  }, 60000);
  afterAll(async () => {
    await db?.end();
    await server?.stop();
    if (server) remove(home);
  });

  it('identifies invalid schema settings before local migration', async () => {
    vi.stubEnv('OPENMAIC_SCHEMA_AHEAD', 'missing:1');
    try {
      await expect(boot()).rejects.toThrow(/OPENMAIC_SCHEMA_AHEAD.*unknown store "missing"/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses an unknown or newer final store before applying earlier migrations', async () => {
    const last = stores.at(-1)!;
    await applySchemaMigrations(db, { store: last.store, migrations: [] });
    for (const [name, error] of [
      ['future', /Unknown/],
      [last.store, /Newer/],
    ] as const) {
      await db.query(
        `INSERT INTO ${ledger}(store,version,name,checksum) VALUES($1,$2,'future','bad')`,
        [name, last.migrations.length + 1],
      );
      const before = await rows();
      await expect(boot()).rejects.toThrow(error);
      expect(await rows()).toEqual(before);
      await db.query(`DELETE FROM ${ledger}`);
    }
  });

  it('stops at a failed nontransactional step and resumes an older schema after repair', async () => {
    const early = stores[0];
    await applySchemaMigrations(db, early);
    const before = await rows();
    await db.query('CREATE TABLE generation_runs (wrong int)');
    await expect(boot()).rejects.toThrow(/generation-runs v1 SQLSTATE 42703/);
    const partial = await rows();
    expect(partial).toEqual(expect.arrayContaining(before));
    expect(partial.find((r) => r.store === 'generation-runs')).toBeUndefined();
    await db.query('DROP TABLE generation_runs');
    const count = stores.reduce((n, s) => n + s.migrations.length, 0);
    expect(await boot()).toBe(count - partial.length);
    const done = await rows();
    expect(done).toHaveLength(count);
    expect(await boot()).toBe(0);
    expect(await rows()).toEqual(done);
  });

  it('refuses gaps and drift without patching or overwriting the ledger', async () => {
    const multi = stores.find((s) => s.migrations.length > 1)!;
    const where = `WHERE store=$1 AND version=1`;
    const row = (await db.query(`SELECT * FROM ${ledger} ${where}`, [multi.store])).rows[0];
    await db.query(`UPDATE ${ledger} SET checksum='bad' ${where}`, [multi.store]);
    const changed = await rows();
    await expect(boot()).rejects.toThrow(/checksum mismatch/);
    expect(await rows()).toEqual(changed);
    await db.query(`DELETE FROM ${ledger} ${where}`, [row.store]);
    const missing = await rows();
    await expect(boot()).rejects.toThrow(/gap/);
    expect(await rows()).toEqual(missing);
  });
});
