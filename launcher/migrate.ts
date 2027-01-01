import { Pool } from 'pg';
import {
  applySchemaMigrations,
  SCHEMA_MIGRATIONS_TABLE,
  schemaMigrationChecksum,
  verifySchemaMigrations,
} from '@openmaic/storage/pg-migrations';
import type { ConnectableQueryable } from '@openmaic/storage/server/reference';
import type { Queryable } from '@openmaic/storage/document/pg';
import { withSchemaBootstrapLock } from '@/lib/persistence/schema-bootstrap-lock';
import { APP_SCHEMA_STORES } from '@/lib/persistence/schema-stores';
import { platform } from './postgres/platform';

class Refusal extends Error {
  name = 'LocalMigrationRefusal';
}

// The shared verifier intentionally tolerates unknown stores and can warn on
// drift in production. An exclusively managed cluster must fail closed instead.
async function verify(db: Queryable, complete: boolean) {
  const present = await db.query(`SELECT to_regclass('${SCHEMA_MIGRATIONS_TABLE}') AS ledger`);
  const seen = new Map<string, number>();
  if (present.rows[0].ledger) {
    const { rows } = await db.query<{
      store: string;
      version: number;
      name: string;
      checksum: string;
    }>(`SELECT store,version,name,checksum FROM ${SCHEMA_MIGRATIONS_TABLE} ORDER BY store,version`);
    for (const row of rows) {
      const set = APP_SCHEMA_STORES.find((s) => s.store === row.store);
      if (!set)
        throw new Refusal(
          'Unknown migration store. Use the version that last opened this instance.',
        );
      const where = `${set.store} v${row.version}`;
      const migration = set.migrations[row.version - 1];
      if (!migration) throw new Refusal(`Newer database at ${where}. Upgrade the launcher.`);
      if (row.version !== (seen.get(row.store) ?? 0) + 1)
        throw new Refusal(`Migration gap at ${where}.`);
      if (
        row.name !== migration.name ||
        row.checksum !== (await schemaMigrationChecksum(migration))
      )
        throw new Refusal(`Migration name or checksum mismatch at ${where}.`);
      seen.set(row.store, row.version);
    }
  }
  if (complete)
    for (const set of APP_SCHEMA_STORES) {
      if ((seen.get(set.store) ?? 0) !== set.migrations.length)
        throw new Refusal(`Incomplete migration of ${set.store}.`);
    }
  await verifySchemaMigrations(db, APP_SCHEMA_STORES);
}

// Only called with the application URL returned by openInstance.
export async function migrateLocal(databaseUrl: string) {
  const target = new URL(databaseUrl);
  if (!platform.isManaged(target) || target.pathname !== '/openmaic')
    throw new Refusal('Expected a managed PostgreSQL socket.');
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 20_000 });
  let stage = 'preflight';
  try {
    return await withSchemaBootstrapLock(pool as unknown as ConnectableQueryable, async (db) => {
      await verify(db, false);
      let count = 0;
      for (const set of APP_SCHEMA_STORES) {
        stage = set.store;
        count += (await applySchemaMigrations(db, set)).length;
      }
      stage = 'postflight';
      await verify(db, true);
      return count;
    });
  } catch (error) {
    if (error instanceof Refusal) throw error;
    if (error instanceof Error && error.name === 'SchemaAheadConfigError') {
      throw new Refusal(error.message);
    }
    const e = error as { message?: string; cause?: { code?: string }; code?: string };
    const version = e.message?.match(/schema migration (\d+) /)?.[1];
    const code = e.cause?.code ?? e.code;
    throw new Refusal(
      `Migration failed at ${stage}${version ? ' v' + version : ''}${code && /^[0-9A-Z]{5}$/.test(code) ? ' SQLSTATE ' + code : ''}. Check for partially applied nontransactional changes before retrying.`,
    );
  } finally {
    await pool.end();
  }
}
