import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';

import {
  AGENT_SESSION_PG_SCHEMA,
  PgAgentSessionStore,
  ensureAgentSessionSchema,
  type Queryable,
  type WithTransaction,
} from '../src/agent-session/pg.js';
import { splitSqlStatements } from '../src/document/pg.js';
import {
  acquireAgentSessionPgContractLock,
  truncateAgentSessionTables,
} from './pg-agent-session-contract-helpers.js';
import { runAgentSessionAutomaticTitleContract } from './agent-session-automatic-title-contract.js';
import { runAgentSessionConcurrencyContract } from './agent-session-concurrency-contract.js';
import { makeAgentSessionInput, runAgentSessionStoreContract } from './agent-session-contract.js';
import { runAgentSessionPolicyContract } from './agent-session-policy-contract.js';
import { runAgentSessionSummaryContract } from './agent-session-summary-contract.js';
import { runAgentSessionUrlContract } from './agent-session-url-contract.js';

const contractUrl = process.env.PG_CONTRACT_URL;

if (process.env.STORAGE_PG_CONTRACT_REQUIRED === '1' && !contractUrl) {
  throw new Error(
    '@openmaic/storage: STORAGE_PG_CONTRACT_REQUIRED=1 requires PG_CONTRACT_URL; ' +
      'refusing to skip the PostgreSQL agent-session contract suite',
  );
}

function transactionFor(pool: Pool): WithTransaction {
  return async (body) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await body(client as Queryable);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the transaction body's original error.
      }
      throw error;
    } finally {
      client.release();
    }
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function quotePgIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

async function waitForDatabaseMillisecondAfter(pool: Pool, timestamp: number): Promise<void> {
  for (;;) {
    const result = await pool.query<{ now_ms: string }>(
      `SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms`,
    );
    if (Number(result.rows[0]!.now_ms) > timestamp) return;
  }
}

describe.skipIf(!contractUrl)('PgAgentSessionStore with PostgreSQL 16', () => {
  let pool: Pool;
  let store: PgAgentSessionStore;
  let releaseContractLock: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    pool = new Pool({ connectionString: contractUrl, max: 16 });
    // The agent-session PG suites share one database and TRUNCATE the same
    // tables, so they must never run at the same time; the advisory lock
    // blocks this suite until the other suite's afterAll releases it.
    releaseContractLock = await acquireAgentSessionPgContractLock(pool);
    await ensureAgentSessionSchema(pool as Queryable);
  }, 60_000);

  beforeEach(async () => {
    // CASCADE keeps this order-independent against any table that references
    // agent_sessions without this suite listing it — see the probe test below.
    await truncateAgentSessionTables(pool as Queryable);
    // The cases below build tables an earlier release created under custom
    // names, and such a release recorded no schema versions: forget any a
    // previous case (or a previous run on this database) recorded for them.
    await pool.query(`DELETE FROM openmaic_schema_migrations WHERE store LIKE 'agent-session:%'`);
    store = new PgAgentSessionStore(pool as Queryable, { withTransaction: transactionFor(pool) });
  });

  afterAll(async () => {
    await releaseContractLock?.();
    await pool.end();
  });

  runAgentSessionStoreContract('PostgreSQL 16 (node-postgres)', () => store);
  runAgentSessionConcurrencyContract('PostgreSQL 16 (node-postgres)', () => store, {
    genuineConcurrency: true,
  });
  runAgentSessionAutomaticTitleContract('PostgreSQL 16 (node-postgres)', () => store, {
    genuineConcurrency: true,
    writeLegacyManualTitle: (sessionId, ownerId, title) =>
      pool.query(
        `UPDATE agent_sessions SET title = $3, updated_at = clock_timestamp()
         WHERE id = $1 AND owner_id = $2`,
        [sessionId, ownerId, title],
      ),
  });
  runAgentSessionUrlContract('PostgreSQL 16 (node-postgres)', () => store);
  runAgentSessionSummaryContract(
    'PostgreSQL 16 (node-postgres)',
    (options) =>
      new PgAgentSessionStore(pool as Queryable, {
        withTransaction: transactionFor(pool),
        ...options,
      }),
    () => pool as Queryable,
  );
  runAgentSessionPolicyContract(
    (options) =>
      new PgAgentSessionStore(pool as Queryable, {
        withTransaction: transactionFor(pool),
        ...options,
      }),
    () => pool as Queryable,
  );

  test('concurrent recovery detaches a Skill and records its notice exactly once', async () => {
    await store.createSession(makeAgentSessionInput({ skillId: 'usk_deleted' }));
    const claim = await store.claimNextSession('worker-a', 101, {
      leaseTtlMs: 10_000,
      maxAttempts: 3,
    });
    const input = {
      ownerId: 'owner-a',
      workerId: 'worker-a',
      attempt: claim!.attempt,
      skillId: 'usk_deleted',
      notice: {
        ts: 102,
        type: 'skill_detached',
        data: { skillName: 'my-method', throughMessageSeq: 0 },
      },
    };
    expect(
      await store.detachSessionSkill('session-1', { ...input, ownerId: 'foreign-owner' }),
    ).toBe(false);
    const results = await Promise.all([
      store.detachSessionSkill('session-1', input),
      store.detachSessionSkill('session-1', input),
    ]);
    expect(results.sort()).toEqual([false, true]);
    const recovered = await store.getSession('session-1');
    expect(recovered).toMatchObject({ stageId: 'stage-1' });
    expect(recovered?.skillId).toBeUndefined();
    expect(
      (await store.readEventsAfter('session-1', 0)).filter(
        (event) => event.type === 'skill_detached',
      ),
    ).toHaveLength(1);
  });

  test('orders title timestamps by the actual locked update', async () => {
    await store.createSession(makeAgentSessionInput());
    const transactionStarted = deferred<number>();
    const releaseTransaction = deferred<void>();
    const delayedStore = new PgAgentSessionStore(pool as Queryable, {
      withTransaction: async (body) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const started = await client.query<{ started_ms: string }>(
            `SELECT floor(extract(epoch FROM now()) * 1000)::bigint AS started_ms`,
          );
          transactionStarted.resolve(Number(started.rows[0]!.started_ms));
          await releaseTransaction.promise;
          const result = await body(client as Queryable);
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        } finally {
          client.release();
        }
      },
    });

    const laterCommit = delayedStore.setManualSessionTitle('session-1', 'owner-a', 'Second commit');
    const delayedTransactionStartedAt = await transactionStarted.promise;
    await waitForDatabaseMillisecondAfter(pool, delayedTransactionStartedAt);
    let first;
    try {
      first = await store.setManualSessionTitle('session-1', 'owner-a', 'First commit');
    } finally {
      releaseTransaction.resolve(undefined);
    }
    const second = await laterCommit;

    expect(second!.updatedAt).toBeGreaterThanOrEqual(first!.updatedAt);
    await expect(store.getSession('session-1')).resolves.toMatchObject({ title: 'Second commit' });
  });

  test.each([
    ['ordinary custom name', 'title_state_sessions_migration_probe'],
    [
      'name longer than PostgreSQL identifier limit',
      'title_state_sessions_migration_probe_with_a_name_longer_than_sixty_three_bytes',
    ],
    ['reserved identifier', 'user'],
  ])(
    'installs one validated title-state constraint under concurrent initialization for %s',
    async (_case, sessions) => {
      const quotedSessions = quotePgIdentifier(sessions);
      await pool.query(`DROP TABLE IF EXISTS ${quotedSessions}`);
      try {
        await pool.query(`
          CREATE TABLE ${quotedSessions} (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            prompt TEXT NOT NULL,
            stage_id TEXT NOT NULL,
            title_state TEXT NOT NULL DEFAULT 'manual',
            status TEXT NOT NULL DEFAULT 'queued',
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            deleted_at TIMESTAMPTZ
          )
        `);

        const statements: string[] = [];
        const recorder: Queryable = {
          async query<TRow extends Record<string, unknown>>(text: string) {
            statements.push(text);
            // The schema migration lock is granted; nothing else answers rows.
            if (text.includes('pg_try_advisory_lock')) {
              return { rows: [{ locked: true }] as unknown as TRow[] };
            }
            return { rows: [] as TRow[] };
          },
        };
        await ensureAgentSessionSchema(recorder, { sessions });
        const titleStateMigration = statements.filter(
          (statement) =>
            statement.includes('$agent_session_title_state_constraint$') ||
            statement.includes('$agent_session_title_state_validation$'),
        );
        const runMigration = async () => {
          for (const statement of titleStateMigration) await pool.query(statement);
        };

        await Promise.all([runMigration(), runMigration()]);
        const readConstraint = () =>
          pool.query<{ oid: number; conname: string; convalidated: boolean }>(
            `SELECT oid, conname, convalidated FROM pg_constraint
             WHERE conrelid = $1::regclass
               AND conname = 'agent_sessions_title_state_known'`,
            [quotedSessions],
          );
        const installed = await readConstraint();
        expect(installed.rows).toEqual([
          expect.objectContaining({
            conname: 'agent_sessions_title_state_known',
            convalidated: true,
            oid: expect.any(Number),
          }),
        ]);

        await runMigration();
        await expect(readConstraint()).resolves.toEqual(installed);
      } finally {
        await pool.query(`DROP TABLE IF EXISTS ${quotedSessions}`);
      }
    },
  );

  test('upgrades a legacy owner-event constraint for a long custom table name once', async () => {
    const ownerEvents = 'owner_events_with_a_very_long_custom_table_name_for_migration';
    const legacyConstraint = `${ownerEvents}_type_known`;
    const currentConstraint = 'agent_owner_session_events_type_known_v2';
    await pool.query(`DROP TABLE IF EXISTS ${ownerEvents}`);
    try {
      await pool.query(`
        CREATE TABLE ${ownerEvents} (
          owner_id TEXT NOT NULL,
          id BIGINT NOT NULL,
          ts BIGINT NOT NULL,
          session_id TEXT NOT NULL,
          type TEXT NOT NULL,
          status TEXT,
          attempt INTEGER,
          data JSONB NOT NULL,
          PRIMARY KEY (owner_id, id),
          CONSTRAINT ${legacyConstraint} CHECK (type IN
            ('session_created','session_status','session_deleted',
             'session_active_stage','session_cancel_requested'))
        )
      `);

      await Promise.all([
        ensureAgentSessionSchema(pool as Queryable, { ownerEvents }),
        ensureAgentSessionSchema(pool as Queryable, { ownerEvents }),
      ]);
      const readTypeConstraints = () =>
        pool.query<{ oid: number; conname: string; convalidated: boolean }>(
          `SELECT oid, conname, convalidated FROM pg_constraint
           WHERE conrelid = $1::regclass
             AND conname IN ($2::name, $3::name)
           ORDER BY conname`,
          [ownerEvents, legacyConstraint, currentConstraint],
        );
      const migrated = await readTypeConstraints();
      expect(migrated.rows).toEqual([
        expect.objectContaining({
          conname: currentConstraint,
          convalidated: true,
          oid: expect.any(Number),
        }),
      ]);
      const constraintOid = migrated.rows[0]!.oid;

      await ensureAgentSessionSchema(pool as Queryable, { ownerEvents });

      await expect(readTypeConstraints()).resolves.toMatchObject({
        rows: [{ oid: constraintOid, conname: currentConstraint, convalidated: true }],
      });
    } finally {
      await pool.query(`DROP TABLE IF EXISTS ${ownerEvents}`);
    }
  });

  test('quotes a reserved custom owner-event table throughout its migration', async () => {
    const ownerEvents = 'user';
    const sessions = 'user_sessions';
    await pool.query(`DROP TABLE IF EXISTS "${ownerEvents}"`);
    await pool.query(`DROP TABLE IF EXISTS ${sessions}`);
    try {
      await pool.query(`
        CREATE TABLE "${ownerEvents}" (
          owner_id TEXT NOT NULL,
          id BIGINT NOT NULL,
          ts BIGINT NOT NULL,
          session_id TEXT NOT NULL,
          type TEXT NOT NULL,
          status TEXT,
          attempt INTEGER,
          data JSONB NOT NULL,
          PRIMARY KEY (owner_id, id),
          CONSTRAINT user_type_known CHECK (type IN
            ('session_created','session_status','session_deleted',
             'session_active_stage','session_cancel_requested'))
        )
      `);

      await ensureAgentSessionSchema(pool as Queryable, { ownerEvents, sessions });
      await ensureAgentSessionSchema(pool as Queryable, { ownerEvents, sessions });

      await expect(
        pool.query<{ convalidated: boolean }>(
          `SELECT convalidated FROM pg_constraint
           WHERE conrelid = $1::regclass
             AND conname = 'agent_owner_session_events_type_known_v2'`,
          [`"${ownerEvents}"`],
        ),
      ).resolves.toMatchObject({ rows: [{ convalidated: true }] });
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${ownerEvents}"`);
      await pool.query(`DROP TABLE IF EXISTS ${sessions}`);
    }
  });

  test('skips the validation table lock once the v2 constraint is valid', async () => {
    const blocker = await pool.connect();
    const initializer = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE agent_owner_session_events IN SHARE MODE');
      await initializer.query(`SET lock_timeout = '500ms'`);

      await expect(ensureAgentSessionSchema(initializer as Queryable)).resolves.toBeUndefined();
    } finally {
      await initializer.query('RESET lock_timeout').catch(() => {});
      initializer.release();
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
    }
  });

  test('skips title-state constraint locks and scans once validation is complete', async () => {
    const statements = splitSqlStatements(AGENT_SESSION_PG_SCHEMA).filter(
      (statement) =>
        statement.includes('$agent_session_title_state_constraint$') ||
        statement.includes('$agent_session_title_state_validation$'),
    );
    const blocker = await pool.connect();
    const initializer = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE agent_sessions IN SHARE MODE');
      await initializer.query(`SET lock_timeout = '500ms'`);

      for (const statement of statements) await initializer.query(statement);
    } finally {
      await initializer.query('RESET lock_timeout').catch(() => {});
      initializer.release();
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
    }
  });

  test('beforeEach cleanup reaches FK-referencing tables the suite does not list', async () => {
    // Simulate the next store that references agent_sessions (the way the
    // material store did) without editing this suite: its table must be
    // emptied by the cleanup through CASCADE, or a full-suite run breaks
    // again with "cannot truncate a table referenced in a foreign key
    // constraint". The probe runs in one transaction so it is atomic and
    // self-cleaning: any failure rolls everything back, and the shared
    // database is left exactly as it was.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO agent_sessions (id, owner_id, prompt, stage_id)
         VALUES ('cleanup-probe-session', 'cleanup-probe-owner', 'probe', 'stage-cleanup-probe')`,
      );
      await client.query(
        `CREATE TABLE agent_session_cleanup_probe (
           id         TEXT PRIMARY KEY,
           session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE
         )`,
      );
      await client.query(
        `INSERT INTO agent_session_cleanup_probe (id, session_id)
         VALUES ('cleanup-probe-1', 'cleanup-probe-session')`,
      );
      // The exact statement the suite's beforeEach relies on.
      await truncateAgentSessionTables(client as Queryable);
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM agent_session_cleanup_probe`,
      );
      expect(rows[0]!.n).toBe(0);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.query('DROP TABLE IF EXISTS agent_session_cleanup_probe').catch(() => {});
      client.release();
    }
  });

  test('runs against PostgreSQL 16 or newer', async () => {
    const result = await pool.query<{ version_num: string }>(
      `SELECT current_setting('server_version_num') AS version_num`,
    );
    expect(Number(result.rows[0]!.version_num)).toBeGreaterThanOrEqual(160_000);
  });
});
