import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as migrations from '@openmaic/storage/pg-migrations';
import { USER_SKILL_PG_MIGRATIONS as skills } from '@openmaic/storage/skill/pg';
import { PBL_MIGRATIONS } from '@/lib/persistence/pbl-studies';
const database = vi.hoisted(() => ({ pool: undefined as unknown as Pool }));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: database.pool }),
}));
import {
  assertRuntimeSchemaCompatibility,
  startRuntimeSchemaMonitor,
} from '@/lib/persistence/schema-boot-check';

const url = process.env.PG_CONTRACT_URL;
describe.skipIf(!url)('schema changes after a worker has already started (PostgreSQL)', () => {
  const schema = `runtime_guard_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  beforeEach(async () => {
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    database.pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
  });
  afterEach(async () => {
    await database.pool?.end();
    if (admin) {
      try {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await admin.end();
      }
    }
  });
  it('accepts the initial database, then detects a newer lazy-store version on the same pool', async () => {
    await migrations.applySchemaMigrations(database.pool, {
      store: 'runtime-guard-probe',
      migrations: [{ version: 1, name: 'probe', up: 'SELECT 1;' }],
    });
    await expect(assertRuntimeSchemaCompatibility()).resolves.toBeUndefined();
    // Simulate the other release's committed version records, entirely inside
    // this suite's schema. No application/learner tables are created or altered.
    await migrations.applySchemaMigrations(database.pool, {
      store: PBL_MIGRATIONS.store,
      migrations: Array.from({ length: PBL_MIGRATIONS.migrations.length + 1 }, (_, index) => ({
        version: index + 1,
        name: `future-${index + 1}`,
        up: 'SELECT 1;',
      })),
    });
    await expect(assertRuntimeSchemaCompatibility()).rejects.toMatchObject({
      name: 'SchemaVersionAheadError',
    });
  });

  it('keeps polling with an allowed version and retires without the setting', async () => {
    await migrations.applySchemaMigrations(database.pool, skills);
    await expect(assertRuntimeSchemaCompatibility()).resolves.toBeUndefined();
    const version = skills.migrations.length + 1;
    await migrations.applySchemaMigrations(database.pool, {
      store: skills.store,
      migrations: [...skills.migrations, { version, name: 'future', up: 'SELECT 1;' }],
    });

    const verify = vi.spyOn(migrations, 'verifySchemaMigrations');
    const retire = vi.fn(async () => {});
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const monitor = startRuntimeSchemaMonitor(retire);
    try {
      vi.stubEnv('OPENMAIC_SCHEMA_AHEAD', `${skills.store}:${version}`);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(verify.mock.results[0]!.value).resolves.toBeUndefined();
      expect(retire).not.toHaveBeenCalled();

      vi.stubEnv('OPENMAIC_SCHEMA_AHEAD', undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() =>
        expect(retire).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'SchemaVersionAheadError' }),
        ),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      monitor.stop();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      verify.mockRestore();
    }
  });
});
