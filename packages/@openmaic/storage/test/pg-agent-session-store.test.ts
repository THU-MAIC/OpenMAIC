import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  DEFAULT_AGENT_SESSION_TABLE_NAMES,
  PgAgentSessionStore,
  ensureAgentSessionSchema,
  type PgAgentSessionStoreOptions,
  type Queryable,
} from '../src/agent-session/pg.js';
import {
  AgentSessionEntryTreeError,
  AgentSessionLeaseLostError,
  AGENT_SESSION_LIFECYCLE,
} from '../src/agent-session/types.js';
import type { AgentSessionAutomaticTitleStore, AgentSessionTitleStore } from '../src/index.js';
import { runAgentSessionConcurrencyContract } from './agent-session-concurrency-contract.js';
import { runAgentSessionAutomaticTitleContract } from './agent-session-automatic-title-contract.js';
import { makeAgentSessionInput, runAgentSessionStoreContract } from './agent-session-contract.js';
import { runAgentSessionSummaryContract } from './agent-session-summary-contract.js';
import { runAgentSessionUrlContract } from './agent-session-url-contract.js';

function optionsFor(db: PGlite): PgAgentSessionStoreOptions {
  return { withTransaction: (body) => db.transaction((tx: Queryable) => body(tx)) };
}

describe('PgAgentSessionStore with PGlite', () => {
  let db: PGlite;
  let store: PgAgentSessionStore;

  beforeEach(async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureAgentSessionSchema(db);
    store = new PgAgentSessionStore(db, optionsFor(db));
  });

  afterEach(async () => {
    await db.close();
  });

  runAgentSessionStoreContract('Postgres (PGlite)', () => store);
  runAgentSessionConcurrencyContract('Postgres (PGlite)', () => store, {
    genuineConcurrency: false,
  });
  runAgentSessionAutomaticTitleContract('Postgres (PGlite)', () => store, {
    genuineConcurrency: false,
    writeLegacyManualTitle: (sessionId, ownerId, title) =>
      db.query(
        `UPDATE agent_sessions SET title = $3, updated_at = clock_timestamp()
         WHERE id = $1 AND owner_id = $2`,
        [sessionId, ownerId, title],
      ),
  });
  runAgentSessionUrlContract('Postgres (PGlite)', () => store);
  runAgentSessionSummaryContract(
    'Postgres (PGlite)',
    (options) => new PgAgentSessionStore(db, { ...optionsFor(db), ...options }),
    () => db,
  );

  test('detaches a Skill under the active lease and commits its notice exactly once', async () => {
    await store.createSession(makeAgentSessionInput({ skillId: 'usk_deleted' }));
    const claim = await store.claimNextSession('worker-a', 101, {
      leaseTtlMs: 10_000,
      maxAttempts: 5,
    });
    const before = await store.getSession('session-1');
    const input = {
      ownerId: 'owner-a',
      workerId: 'worker-a',
      attempt: claim!.attempt,
      skillId: 'usk_deleted',
      notice: { ts: 123, type: 'skill_detached', data: {} },
    };
    for (const wrong of [
      { ownerId: 'owner-b' },
      { workerId: 'worker-b' },
      { attempt: 99 },
      { skillId: 'usk_other' },
    ]) {
      expect(await store.detachSessionSkill('session-1', { ...input, ...wrong })).toBe(false);
    }
    expect(await store.detachSessionSkill('session-1', input)).toBe(true);
    const after = await store.getSession('session-1');
    expect(after).not.toHaveProperty('skillId');
    expect(after).toMatchObject({
      stageId: before!.stageId,
      prompt: before!.prompt,
      ownerId: before!.ownerId,
      status: 'running',
      attempt: claim!.attempt,
    });
    expect(await store.detachSessionSkill('session-1', input)).toBe(false);
    expect(
      (await store.readEventsAfter('session-1', 0, 100)).filter((e) => e.type === 'skill_detached'),
    ).toHaveLength(1);
  });

  test('rolls back Skill detachment if the durable notice cannot commit', async () => {
    await store.createSession(makeAgentSessionInput({ skillId: 'usk_deleted' }));
    const claim = await store.claimNextSession('worker-a', 101, {
      leaseTtlMs: 10_000,
      maxAttempts: 5,
    });
    const failing = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      onSessionEventAppended: async () => {
        throw new Error('notice write failed');
      },
    });
    await expect(
      failing.detachSessionSkill('session-1', {
        ownerId: 'owner-a',
        workerId: 'worker-a',
        attempt: claim!.attempt,
        skillId: 'usk_deleted',
        notice: { ts: 123, type: 'skill_detached', data: {} },
      }),
    ).rejects.toThrow('notice write failed');
    expect((await store.getSession('session-1'))?.skillId).toBe('usk_deleted');
    expect(
      (await store.readEventsAfter('session-1', 0, 100)).filter((e) => e.type === 'skill_detached'),
    ).toHaveLength(0);
  });

  const textCases = [
    ['before\u0000after', 'beforeafter'],
    ['\uD800left\uDC00', '\uFFFDleft\uFFFD'],
    ['\uD800\u0000\uDC00', '\uFFFD\uFFFD'],
    ['  课堂 😀 café\nnext  ', '  课堂 😀 café\nnext  '],
    [String.raw`\u0000 \ud800`, String.raw`\u0000 \ud800`],
  ];

  test('sanitizes descriptive TEXT when creating a session', async () => {
    for (const [index, [prompt, expected]] of textCases.entries()) {
      const id = `text-session-${index}`;
      const created = await store.createSession(makeAgentSessionInput({ id, prompt }));
      expect(created.prompt).toBe(expected);
      expect((await store.getSession(id))?.prompt).toBe(expected);
      expect(
        (await store.listSessionsByOwner('owner-a')).find((row) => row.id === id)?.prompt,
      ).toBe(expected);
    }
  });

  test('sanitizes descriptive TEXT in manual titles and their owner projection', async () => {
    await store.createSession(makeAgentSessionInput({ titleState: 'pending' }));
    await store.claimAutomaticSessionTitle('session-1', 'owner-a');
    for (const [title, expected] of textCases) {
      expect((await store.setManualSessionTitle('session-1', 'owner-a', title))?.title).toBe(
        expected,
      );
      expect((await store.getSession('session-1'))?.title).toBe(expected);
      expect((await store.readAfter('owner-a', BigInt(0))).at(-1)).toMatchObject({
        type: 'session_title',
        title: expected,
      });
    }
    expect(await store.setManualSessionTitle('session-1', 'owner-a', '\u0000')).not.toHaveProperty(
      'title',
    );
    expect((await store.readAfter('owner-a', BigInt(0))).at(-1)).toMatchObject({
      type: 'session_title',
      title: null,
    });
    expect(await store.setAutomaticSessionTitle('session-1', 'owner-a', 'Late title')).toBeNull();
  });

  test('sanitizes descriptive TEXT in automatic titles and their owner projection', async () => {
    for (const [index, [title, expected]] of textCases.entries()) {
      const id = `text-session-${index}`;
      await store.createSession(makeAgentSessionInput({ id, titleState: 'pending' }));
      expect(await store.claimAutomaticSessionTitle(id, 'owner-a')).not.toBeNull();
      expect((await store.setAutomaticSessionTitle(id, 'owner-a', title))?.title).toBe(expected);
      expect((await store.getSession(id))?.title).toBe(expected);
      expect((await store.readAfter('owner-a', BigInt(0))).at(-1)).toMatchObject({
        type: 'session_title',
        sessionId: id,
        title: expected,
      });
    }
  });

  test('sanitizes descriptive TEXT errors without losing failure settlement', async () => {
    for (const [index, [error, expected]] of textCases.entries()) {
      const id = `text-session-${index}`;
      await store.createSession(makeAgentSessionInput({ id }));
      const claim = await store.claimNextSession('worker-a', 101, {
        leaseTtlMs: 10_000,
        maxAttempts: 3,
        sessionId: id,
      });
      expect(claim).not.toBeNull();
      expect(
        await store.finishSession(id, 'worker-a', {
          status: 'failed',
          error,
          expectedAttempt: claim!.attempt,
        }),
      ).toBe(true);
      const settled = await store.getSession(id);
      expect(settled).toMatchObject({ status: 'failed', error: expected });
      expect(settled).not.toHaveProperty('lease');
    }
  });

  test('keeps the automatic title reservation when descriptive TEXT sanitizes to blank', async () => {
    await store.createSession(makeAgentSessionInput({ titleState: 'pending' }));
    await store.claimAutomaticSessionTitle('session-1', 'owner-a');
    const before = await store.readMaxId('owner-a');
    expect(await store.setAutomaticSessionTitle('session-1', 'owner-a', ' \u0000\n')).toBeNull();
    expect(await store.readMaxId('owner-a')).toBe(before);
    expect(
      (await store.setAutomaticSessionTitle('session-1', 'owner-a', 'Valid title'))?.title,
    ).toBe('Valid title');
  });

  test('preserves omitted and empty error semantics after descriptive TEXT sanitization', async () => {
    await store.createSession(makeAgentSessionInput());
    await store.claimNextSession('worker-a', 101, { leaseTtlMs: 10_000, maxAttempts: 3 });
    await store.finishSession('session-1', 'worker-a', {
      status: 'running',
      error: 'before\u0000after',
      releaseLease: false,
    });
    expect(
      await store.finishSession('session-1', 'worker-a', {
        status: 'running',
        releaseLease: false,
      }),
    ).toBe(true);
    expect((await store.getSession('session-1'))?.error).toBe('beforeafter');
    expect(
      await store.finishSession('session-1', 'worker-a', { status: 'succeeded', error: '\u0000' }),
    ).toBe(true);
    expect((await db.query<{ error: string }>('SELECT error FROM agent_sessions')).rows).toEqual([
      { error: '' },
    ]);
    const settled = await store.getSession('session-1');
    expect(settled).toMatchObject({ status: 'succeeded' });
    expect(settled).not.toHaveProperty('error');
    expect(settled).not.toHaveProperty('lease');
  });

  test('provisions all six tables idempotently', async () => {
    await expect(ensureAgentSessionSchema(db)).resolves.toBeUndefined();
    const result = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name`,
      [Object.values(DEFAULT_AGENT_SESSION_TABLE_NAMES)],
    );
    expect(result.rows.map((row) => row.table_name)).toEqual(
      Object.values(DEFAULT_AGENT_SESSION_TABLE_NAMES).sort(),
    );
  });

  test('does not replace validated title constraints on repeated ensure', async () => {
    const readConstraints = () =>
      db.query<{ conname: string; oid: number; convalidated: boolean }>(
        `SELECT conname, oid, convalidated FROM pg_constraint
         WHERE conrelid = 'agent_sessions'::regclass
           AND conname = 'agent_sessions_title_state_known'
         ORDER BY conname`,
      );
    const before = await readConstraints();

    await ensureAgentSessionSchema(db);

    await expect(readConstraints()).resolves.toEqual(before);
    expect(before.rows).toEqual([
      expect.objectContaining({
        conname: 'agent_sessions_title_state_known',
        convalidated: true,
      }),
    ]);
  });

  test('provisions manual title state with only the three lifecycle values', async () => {
    const defaults = await db.query<{ column_default: string }>(
      `SELECT column_default FROM information_schema.columns
       WHERE table_name = 'agent_sessions' AND column_name = 'title_state'`,
    );
    expect(defaults.rows).toEqual([{ column_default: "'manual'::text" }]);

    await expect(
      db.query(
        `INSERT INTO agent_sessions (id, owner_id, prompt, stage_id, title_state)
         VALUES ('state-pending', 'owner-a', 'prompt', 'stage-pending', 'pending'),
                ('state-automatic', 'owner-a', 'prompt', 'stage-automatic', 'automatic'),
                ('state-manual', 'owner-a', 'prompt', 'stage-manual', 'manual')`,
      ),
    ).resolves.toBeDefined();
    await expect(
      db.query(
        `INSERT INTO agent_sessions (id, owner_id, prompt, stage_id, title_state)
         VALUES ('state-invalid', 'owner-a', 'prompt', 'stage-invalid', 'retry')`,
      ),
    ).rejects.toThrow();
  });

  test('creates only explicitly requested automatic titles as pending', async () => {
    await store.createSession(makeAgentSessionInput({ titleState: 'pending' }));
    await store.createSession(makeAgentSessionInput({ id: 'session-2', stageId: 'stage-2' }));

    const states = await db.query<{ id: string; title_state: string }>(
      `SELECT id, title_state FROM agent_sessions ORDER BY id`,
    );
    expect(states.rows).toEqual([
      { id: 'session-1', title_state: 'pending' },
      { id: 'session-2', title_state: 'manual' },
    ]);
  });

  test('persists a manual title in session detail and owner lists', async () => {
    await store.createSession(makeAgentSessionInput());
    await db.query(`UPDATE agent_sessions SET updated_at = '2000-01-01T00:00:00Z' WHERE id = $1`, [
      'session-1',
    ]);
    const titles: AgentSessionTitleStore = store;

    await expect(
      titles.setManualSessionTitle('session-1', 'owner-a', 'Focused question'),
    ).resolves.toMatchObject({
      id: 'session-1',
      title: 'Focused question',
    });
    const detail = await store.getSession('session-1');
    expect(detail).toMatchObject({
      title: 'Focused question',
      updatedAt: expect.any(Number),
    });
    expect(detail!.updatedAt).toBeGreaterThan(new Date('2000-01-01T00:00:00Z').getTime());
    await expect(store.listSessionsByOwner('owner-a')).resolves.toMatchObject([
      { id: 'session-1', title: 'Focused question' },
    ]);
  });

  test('clears a manual title without emitting a null title field', async () => {
    await store.createSession(makeAgentSessionInput());
    const titles: AgentSessionTitleStore = store;
    await titles.setManualSessionTitle('session-1', 'owner-a', 'Temporary title');

    await expect(titles.setManualSessionTitle('session-1', 'owner-a', null)).resolves.toMatchObject(
      {
        id: 'session-1',
      },
    );
    expect(await store.getSession('session-1')).not.toHaveProperty('title');
    expect((await store.listSessionsByOwner('owner-a'))[0]).not.toHaveProperty('title');
  });

  test('projects manual title changes, including clear, through owner replay', async () => {
    await store.createSession(makeAgentSessionInput());
    const titles: AgentSessionTitleStore = store;

    await titles.setManualSessionTitle('session-1', 'owner-a', 'Focused question');
    await titles.setManualSessionTitle('session-1', 'owner-a', null);

    await expect(store.readAfter('owner-a', BigInt(1))).resolves.toMatchObject([
      { type: 'session_title', sessionId: 'session-1', title: 'Focused question' },
      { type: 'session_title', sessionId: 'session-1', title: null },
    ]);
    const stored = await db.query<{ data: unknown }>(
      `SELECT data FROM agent_owner_session_events
       WHERE owner_id = 'owner-a' AND type = 'session_title' ORDER BY id`,
    );
    expect(stored.rows).toEqual([
      { data: { title: 'Focused question' } },
      { data: { title: null } },
    ]);
  });

  test('keeps a manual title when its owner projection fails', async () => {
    const logged: unknown[] = [];
    const titles = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      logger: { error: (...args) => logged.push(args) },
    });
    await titles.createSession(makeAgentSessionInput());
    await db.query(
      `ALTER TABLE agent_owner_session_events
       ADD CONSTRAINT reject_title_projection CHECK (type <> 'session_title')`,
    );

    await expect(
      titles.setManualSessionTitle('session-1', 'owner-a', 'Still committed'),
    ).resolves.toMatchObject({ title: 'Still committed' });
    await expect(titles.getSession('session-1')).resolves.toMatchObject({
      title: 'Still committed',
    });
    expect(await titles.readMaxId('owner-a')).toBe(BigInt(1));
    expect(logged).toHaveLength(1);
  });

  test('does not set a title for another owner session', async () => {
    await store.createSession(makeAgentSessionInput());
    const titles: AgentSessionTitleStore = store;

    await expect(
      titles.setManualSessionTitle('session-1', 'owner-b', 'Unauthorized'),
    ).resolves.toBeNull();
    expect(await store.getSession('session-1')).not.toHaveProperty('title');
  });

  test('does not set a title for a soft-deleted session', async () => {
    await store.createSession(makeAgentSessionInput());
    const titles: AgentSessionTitleStore = store;
    await store.softDeleteSession('session-1', 'owner-a');

    await expect(titles.setManualSessionTitle('session-1', 'owner-a', 'Gone')).resolves.toBeNull();
  });

  test('backfills an unanswered question onto sessions written before the column existed', async () => {
    for (const id of ['asked', 'answered', 'material-only', 'running', 'never-asked']) {
      await store.createSession(makeAgentSessionInput({ id, stageId: `stage-${id}` }));
    }
    const insert = (sessionId: string, seq: number, type: string, data: unknown) =>
      db.query(
        `INSERT INTO agent_session_events (session_id, seq, ts, attempt, type, data)
         VALUES ($1, $2, $3, 0, $4, $5::jsonb)`,
        [sessionId, seq, seq, type, JSON.stringify(data)],
      );
    for (const id of ['asked', 'answered', 'material-only', 'running']) {
      await insert(id, 1, AGENT_SESSION_LIFECYCLE.userQuestion, { question: 'Which one?' });
    }
    await insert('answered', 2, AGENT_SESSION_LIFECYCLE.userMessage, { text: 'The first' });
    await insert('material-only', 2, AGENT_SESSION_LIFECYCLE.userMessage, { text: '  ' });
    await db.query(
      `UPDATE agent_sessions SET status = CASE WHEN id = 'running' THEN 'running' ELSE 'succeeded' END`,
    );
    // Simulate a database from before version 4: no column, no recorded version.
    await db.query(`ALTER TABLE agent_sessions DROP COLUMN open_question_seq`);
    await db.query(
      `DELETE FROM openmaic_schema_migrations WHERE store = 'agent-session' AND version = 4`,
    );

    await ensureAgentSessionSchema(db);

    const awaiting = Object.fromEntries(
      (await store.listSessionsByOwner('owner-a')).map((s) => [s.id, s.awaitingAnswer ?? false]),
    );
    expect(awaiting).toEqual({
      asked: true,
      answered: false,
      'material-only': true,
      running: false,
      'never-asked': false,
    });
  });

  test('upgrades an old session schema with existing data intact', async () => {
    const legacyTables = { sessions: 'legacy_sessions' };
    await db.query(`
      CREATE TABLE legacy_sessions (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        active_stage_id TEXT,
        skill_id TEXT,
        origin TEXT,
        existing_course BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'queued',
        attempt INTEGER NOT NULL DEFAULT 0,
        delivered_user_message_seq INTEGER NOT NULL DEFAULT 0,
        lease_worker_id TEXT,
        lease_worker_pid INTEGER,
        lease_heartbeat_at BIGINT,
        cancel_requested_at BIGINT,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        deleted_at TIMESTAMPTZ
      )
    `);
    await db.query(
      `INSERT INTO legacy_sessions (id, owner_id, prompt, stage_id) VALUES ($1, $2, $3, $4)`,
      ['legacy-1', 'owner-a', 'Existing prompt', 'stage-legacy'],
    );

    await ensureAgentSessionSchema(db, legacyTables);
    const legacyStore = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      tableNames: legacyTables,
    });

    const detail = await legacyStore.getSession('legacy-1');
    expect(detail).toMatchObject({
      id: 'legacy-1',
      prompt: 'Existing prompt',
    });
    expect(detail).not.toHaveProperty('title');
    // The locale column arrives empty on old rows; a second run changes nothing.
    expect(detail).not.toHaveProperty('locale');
    await expect(ensureAgentSessionSchema(db, legacyTables)).resolves.toBeUndefined();
    await expect(
      db.query<{ title_state: string }>(
        `SELECT title_state FROM legacy_sessions WHERE id = 'legacy-1'`,
      ),
    ).resolves.toMatchObject({ rows: [{ title_state: 'manual' }] });
    await expect(
      db.query(
        `INSERT INTO legacy_sessions (id, owner_id, prompt, stage_id, title_state)
         VALUES ('legacy-invalid', 'owner-a', 'prompt', 'stage-invalid', 'retry')`,
      ),
    ).rejects.toThrow();
    await expect(
      db.query<{ is_nullable: string }>(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_name = 'legacy_sessions' AND column_name = 'title'`,
      ),
    ).resolves.toMatchObject({ rows: [{ is_nullable: 'YES' }] });
  });

  test('upgrades the closed owner-event constraint for custom table names idempotently', async () => {
    await db.query(`
      CREATE TABLE legacy_owner_events (
        owner_id TEXT NOT NULL,
        id BIGINT NOT NULL,
        ts BIGINT NOT NULL,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT,
        attempt INTEGER,
        data JSONB NOT NULL,
        PRIMARY KEY (owner_id, id),
        CONSTRAINT legacy_owner_events_type_known CHECK (type IN
          ('session_created','session_status','session_deleted',
           'session_active_stage','session_cancel_requested'))
      )
    `);

    const legacyTables = { ownerEvents: 'legacy_owner_events' };
    await expect(ensureAgentSessionSchema(db, legacyTables)).resolves.toBeUndefined();
    await expect(ensureAgentSessionSchema(db, legacyTables)).resolves.toBeUndefined();
    const constraints = await db.query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated FROM pg_constraint
       WHERE conrelid = 'legacy_owner_events'::regclass
         AND conname IN ('legacy_owner_events_type_known'::name,
                         'agent_owner_session_events_type_known_v2')
       ORDER BY conname`,
    );
    expect(constraints.rows).toEqual([
      {
        conname: 'agent_owner_session_events_type_known_v2',
        convalidated: true,
      },
    ]);
    await expect(
      db.query(
        `INSERT INTO legacy_owner_events
           (owner_id, id, ts, session_id, type, status, attempt, data)
         VALUES ('owner-a', 1, 1, 'session-1', 'session_title', NULL, NULL,
                 '{"title":"Migrated"}'::jsonb)`,
      ),
    ).resolves.toBeDefined();
    await expect(
      db.query(
        `INSERT INTO legacy_owner_events
           (owner_id, id, ts, session_id, type, status, attempt, data)
         VALUES ('owner-a', 2, 1, 'session-1', 'session_retry', NULL, NULL, '{}'::jsonb)`,
      ),
    ).rejects.toThrow();
  });

  test('quotes a reserved custom owner-event table throughout its migration', async () => {
    await db.query(`
      CREATE TABLE "user" (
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

    const custom = { ownerEvents: 'user', sessions: 'user_sessions' };
    await expect(ensureAgentSessionSchema(db, custom)).resolves.toBeUndefined();
    await expect(ensureAgentSessionSchema(db, custom)).resolves.toBeUndefined();
    await expect(
      db.query<{ convalidated: boolean }>(
        `SELECT convalidated FROM pg_constraint
         WHERE conrelid = '"user"'::regclass
           AND conname = 'agent_owner_session_events_type_known_v2'`,
      ),
    ).resolves.toMatchObject({ rows: [{ convalidated: true }] });
  });

  test('projects nullable manual and automatic titles through JSON data and replay', async () => {
    const ownerEvents: Array<{ type: string; title?: string | null }> = [];
    const hooked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      onOwnerEventAppended: async (_tx, event) => {
        ownerEvents.push({
          type: event.type,
          ...('title' in event ? { title: event.title } : {}),
        });
      },
    });
    const automatic: AgentSessionAutomaticTitleStore = hooked;
    const manual: AgentSessionTitleStore = hooked;
    await hooked.createSession(makeAgentSessionInput({ titleState: 'pending' }));
    await automatic.claimAutomaticSessionTitle('session-1', 'owner-a');
    await automatic.setAutomaticSessionTitle('session-1', 'owner-a', 'Generated title');
    await manual.setManualSessionTitle('session-1', 'owner-a', null);

    expect(ownerEvents).toEqual([
      { type: 'session_created' },
      { type: 'session_title', title: 'Generated title' },
      { type: 'session_title', title: null },
    ]);
    await expect(hooked.readAfter('owner-a', BigInt(1))).resolves.toMatchObject([
      { type: 'session_title', sessionId: 'session-1', title: 'Generated title' },
      { type: 'session_title', sessionId: 'session-1', title: null },
    ]);
    const stored = await db.query<{ data: unknown }>(
      `SELECT data FROM agent_owner_session_events
       WHERE owner_id = 'owner-a' AND type = 'session_title' ORDER BY id`,
    );
    expect(stored.rows).toEqual([
      { data: { title: 'Generated title' } },
      { data: { title: null } },
    ]);
  });

  test('keeps manual and automatic title writes when their projections fail', async () => {
    const logged: unknown[] = [];
    const titles = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      logger: { error: (...args) => logged.push(args) },
    });
    await titles.createSession(makeAgentSessionInput({ titleState: 'pending' }));
    await titles.createSession(
      makeAgentSessionInput({ id: 'session-2', stageId: 'stage-2', titleState: 'pending' }),
    );
    await db.query(
      `ALTER TABLE agent_owner_session_events
       ADD CONSTRAINT reject_title_projection CHECK (type <> 'session_title')`,
    );

    await titles.claimAutomaticSessionTitle('session-1', 'owner-a');
    await expect(
      titles.setAutomaticSessionTitle('session-1', 'owner-a', 'Generated title'),
    ).resolves.toMatchObject({ title: 'Generated title' });
    await expect(
      titles.setManualSessionTitle('session-2', 'owner-a', 'Manual title'),
    ).resolves.toMatchObject({ title: 'Manual title' });
    await expect(titles.listSessionsByOwner('owner-a')).resolves.toMatchObject([
      { id: 'session-1', title: 'Generated title' },
      { id: 'session-2', title: 'Manual title' },
    ]);
    expect(await titles.readMaxId('owner-a')).toBe(BigInt(2));
    expect(logged).toHaveLength(2);
  });

  test('requires a correctly pinned transaction hook', () => {
    expect(() => new PgAgentSessionStore(db, {} as PgAgentSessionStoreOptions)).toThrow(
      /withTransaction.*fresh.*connection.*transaction/i,
    );
  });

  test('rejects a durable mutation after its lease attempt is superseded', async () => {
    await db.query('CREATE TABLE mutation_probe (value TEXT NOT NULL)');
    await store.createSession(makeAgentSessionInput());
    await store.claimNextSession('worker-a', 101, { leaseTtlMs: 10_000, maxAttempts: 3 });
    await store.finishSession('session-1', 'worker-a', { status: 'failed' });
    await store.requeueForRetry('session-1');
    await store.claimNextSession('worker-b', 202, { leaseTtlMs: 10_000, maxAttempts: 3 });

    await expect(
      db.transaction(async (tx: Queryable) => {
        await store.assertActiveLease('session-1', 'worker-a', 1, tx);
        await tx.query("INSERT INTO mutation_probe (value) VALUES ('stale')");
      }),
    ).rejects.toBeInstanceOf(AgentSessionLeaseLostError);
    const rows = await db.query<{ value: string }>('SELECT value FROM mutation_probe');
    expect(rows.rows).toEqual([]);
  });

  test('runs owner resolution before insertion and creation hook before commit', async () => {
    const observed: string[] = [];
    const hooked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      resolveFinalOwner: async (tx, ownerId) => {
        const count = await tx.query<{ n: string }>(
          'SELECT count(*)::text AS n FROM agent_sessions',
        );
        observed.push(`resolve:${count.rows[0]!.n}`);
        return `${ownerId}-final`;
      },
      onSessionCreated: async (tx, meta) => {
        const row = await tx.query<{ owner_id: string }>(
          'SELECT owner_id FROM agent_sessions WHERE id = $1',
          [meta.id],
        );
        observed.push(`created:${row.rows[0]!.owner_id}`);
      },
    });

    await hooked.createSession(makeAgentSessionInput());
    expect(observed).toEqual(['resolve:0', 'created:owner-a-final']);
  });

  test('swallows a projection failure without rolling back the business mutation', async () => {
    const logged: unknown[] = [];
    const brokenProjection = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      logger: { error: (...args) => logged.push(args) },
    });
    await db.query(
      `ALTER TABLE agent_owner_session_events
       ADD CONSTRAINT reject_projection CHECK (type <> 'session_created')`,
    );

    await expect(brokenProjection.createSession(makeAgentSessionInput())).resolves.toMatchObject({
      id: 'session-1',
    });
    expect(await brokenProjection.getSession('session-1')).not.toBeNull();
    expect(await brokenProjection.readMaxId('owner-a')).toBe(BigInt(0));
    expect(logged).toHaveLength(1);
  });

  test('lets a throwing onUserMessagePosted veto the message and its requeue', async () => {
    const hooked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      onUserMessagePosted: async () => {
        throw new Error('host material binding failed');
      },
    });
    await hooked.createSession(makeAgentSessionInput({ status: 'succeeded' }));
    // The hook is a veto point (reference semantics): a throw aborts the whole
    // postUserMessage — the message row is not persisted, the terminal session
    // is not requeued, and the caller receives the error.
    await expect(hooked.postUserMessage('session-1', { text: 'Continue' })).rejects.toThrow(
      'host material binding failed',
    );
    expect(await hooked.listUserMessages('session-1')).toEqual([]);
    expect(await hooked.getSession('session-1')).toMatchObject({ status: 'succeeded' });
    expect(await hooked.readMaxId('owner-a')).toBe(BigInt(1));
  });

  test('treats a resolver-collapsed merge target as a no-op self-merge', async () => {
    const hooked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      resolveFinalOwner: async (_tx, ownerId) => (ownerId === 'owner-b' ? 'owner-a' : ownerId),
    });
    await hooked.createSession(makeAgentSessionInput());
    await hooked.createSession(makeAgentSessionInput({ id: 'session-2', stageId: 'stage-2' }));
    // toOwnerId resolves back onto fromOwnerId: the merge must be a no-op
    // instead of re-keying sessions to themselves and renumbering the owner's
    // own projection above its high-water mark.
    expect(await hooked.mergeOwner('owner-a', 'owner-b')).toBe(0);
    expect((await hooked.listSessionsByOwner('owner-a')).map((session) => session.id)).toEqual([
      'session-1',
      'session-2',
    ]);
    expect(await hooked.listSessionsByOwner('owner-b')).toEqual([]);
    expect(await hooked.readMaxId('owner-a')).toBe(BigInt(2));
    expect((await hooked.readAfter('owner-a', BigInt(0))).map((event) => event.id)).toEqual([
      '1',
      '2',
    ]);
  });

  test('reads retirement through the host resolver inside a transaction', async () => {
    const hooked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      resolveFinalOwner: async (_tx, ownerId) =>
        ownerId === 'retired-owner' ? 'current-owner' : ownerId,
    });
    await hooked.createSession(
      makeAgentSessionInput({ id: 'session-1', ownerId: 'current-owner' }),
    );
    expect(await hooked.readRetirement('current-owner')).toBeNull();
    expect(await hooked.readRetirement('retired-owner')).toBe('current-owner');
  });

  test('preserves an empty-string leaf target instead of collapsing it to null', async () => {
    await store.createSession(makeAgentSessionInput());
    await store.claimNextSession('worker-a', 101, { leaseTtlMs: 10_000, maxAttempts: 3 });
    const tree = await store.openEntryTree('session-1', 'worker-a', 1);
    await tree.appendEntry({
      id: 'marker',
      parentId: null,
      type: 'leaf',
      timestamp: '2026-01-01T00:00:00.000Z',
      targetId: '',
    });
    // The '' target is preserved as the leaf id (reference leafIdAfterEntry
    // returns it verbatim), so getLeafId validates it like any other leaf id
    // and finds no entry with id '' — instead of silently returning null.
    await expect(tree.getLeafId()).rejects.toBeInstanceOf(AgentSessionEntryTreeError);
  });

  test('persists NUL and lone surrogates in tree entries and events', async () => {
    await store.createSession(makeAgentSessionInput());
    await store.claimNextSession('worker-a', 101, { leaseTtlMs: 10_000, maxAttempts: 3 });
    const tree = await store.openEntryTree('session-1', 'worker-a', 1);
    const replacement = '\uFFFD';
    const emoji = '\u{1F600}';
    const dirty = `a\u0000b\uD800c\uDC00d`;

    await tree.appendEntry({
      id: 'dirty',
      parentId: null,
      type: 'message',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'assistant', content: dirty, [`key\u0000`]: `value\uD800` },
      emoji,
    });
    await store.appendControlEvent('session-1', {
      ts: 1,
      type: 'control',
      data: { text: dirty, emoji },
    });

    const reopened = await store.openEntryTree('session-1', 'worker-a', 1);
    const entry = (await reopened.getEntries())[0] as Record<string, unknown>;
    expect(entry.message).toEqual({
      role: 'assistant',
      content: `a${replacement}b${replacement}c${replacement}d`,
      [`key${replacement}`]: `value${replacement}`,
    });
    expect(entry.emoji).toBe(emoji);

    const events = await store.readEventsAfter('session-1', 0);
    const control = events.find((event) => event.type === 'control');
    expect(control?.data).toEqual({
      text: `a${replacement}b${replacement}c${replacement}d`,
      emoji,
    });
  });

  test('keeps colliding sanitized keys as separate tree-entry members', async () => {
    await store.createSession(makeAgentSessionInput());
    await store.claimNextSession('worker-a', 101, { leaseTtlMs: 10_000, maxAttempts: 3 });
    const tree = await store.openEntryTree('session-1', 'worker-a', 1);
    const replacement = '\uFFFD';

    await tree.appendEntry({
      id: 'collide',
      parentId: null,
      type: 'message',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: {
        [`a\u0000`]: { first: true },
        [`a${replacement}`]: { second: true },
      },
    });

    const reopened = await store.openEntryTree('session-1', 'worker-a', 1);
    const entry = (await reopened.getEntries())[0] as Record<string, unknown>;
    expect(entry.message).toEqual({
      [`a${replacement}`]: { first: true },
      [`a${replacement}#2`]: { second: true },
    });
  });

  test('keeps an own __proto__ member alongside a NUL key in a tree entry', async () => {
    await store.createSession(makeAgentSessionInput());
    await store.claimNextSession('worker-a', 101, { leaseTtlMs: 10_000, maxAttempts: 3 });
    const tree = await store.openEntryTree('session-1', 'worker-a', 1);
    const message = JSON.parse(`{"__proto__":{"own":true},"x\\u0000":1}`) as Record<
      string,
      unknown
    >;

    await tree.appendEntry({
      id: 'proto',
      parentId: null,
      type: 'message',
      timestamp: '2026-01-01T00:00:00.000Z',
      message,
    });

    const reopened = await store.openEntryTree('session-1', 'worker-a', 1);
    const entry = (await reopened.getEntries())[0] as Record<string, unknown>;
    const stored = entry.message as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(stored, '__proto__')).toBe(true);
    expect(stored['__proto__']).toEqual({ own: true });
    expect(stored['x\uFFFD']).toBe(1);
  });

  test('keeps event and tree rows physically present after a tombstone', async () => {
    await store.createSession(makeAgentSessionInput());
    await store.appendControlEvent('session-1', {
      ts: 1,
      type: 'control',
      data: {},
    });
    await store.claimNextSession('worker-a', 101, { leaseTtlMs: 10_000, maxAttempts: 3 });
    const tree = await store.openEntryTree('session-1', 'worker-a', 1);
    await tree.appendEntry({
      id: 'root',
      parentId: null,
      type: 'message',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: {},
    });
    await store.softDeleteSession('session-1', 'owner-a');

    expect((await db.query('SELECT 1 FROM agent_session_events')).rows).toHaveLength(1);
    expect((await db.query('SELECT 1 FROM agent_session_entries')).rows).toHaveLength(1);
  });

  test('supports isolated custom table names', async () => {
    const custom = {
      sessions: 'spec_sessions',
      events: 'spec_events',
      entries: 'spec_entries',
      ownerEventCounters: 'spec_owner_event_counters',
      ownerEvents: 'spec_owner_events',
    };
    await ensureAgentSessionSchema(db, custom);
    const customStore = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      tableNames: custom,
    });
    await customStore.createSession(makeAgentSessionInput({ id: 'custom-1' }));
    expect(await customStore.getSession('custom-1')).toMatchObject({ id: 'custom-1' });
    expect(await store.getSession('custom-1')).toBeNull();
    // Index names derive from the table-name substitution verbatim — the
    // template index names are re-keyed by the same replaceAll that re-keys
    // their tables, with no separate prefix rewriting. This pins that the
    // entries index is `spec_entries_type_idx`, never the prefix-derived
    // `spec_session_entries_type_idx` that the old dead rename lines claimed.
    const indexNames = (
      await db.query<{ index_name: string }>(
        `SELECT indexname AS index_name FROM pg_indexes
         WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
        [['spec_sessions', 'spec_entries']],
      )
    ).rows.map((row) => row.index_name);
    expect(indexNames).toContain('spec_sessions_status_live_idx');
    expect(indexNames).toContain('spec_sessions_owner_live_idx');
    expect(indexNames).toContain('spec_entries_type_idx');
    expect(indexNames).not.toContain('spec_session_entries_type_idx');
  });

  test('settles a cancel-requested stale-running session as cancelled on claim, never attempt N+1', async () => {
    // The incident shape: a worker dies mid-run with the cancel request set;
    // after the restart the claim scan must NOT re-lease the session for
    // attempt 2 — it settles the pending cancel as `cancelled` instead.
    let now = 1_000_000;
    const clocked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      now: () => now,
    });
    await clocked.createSession(makeAgentSessionInput());
    const first = await clocked.claimNextSession('worker-a', 101, {
      leaseTtlMs: 10_000,
      maxAttempts: 3,
    });
    expect(first).toMatchObject({ id: 'session-1', status: 'running', attempt: 1 });

    await clocked.requestCancel('session-1');
    now += 20_000; // The 10s lease is stale; the worker is gone.

    const retry = await clocked.claimNextSession('worker-b', 102, {
      leaseTtlMs: 10_000,
      maxAttempts: 3,
    });
    expect(retry).toBeNull();

    const meta = await clocked.getSession('session-1');
    expect(meta).toMatchObject({ status: 'cancelled', attempt: 0 });
    expect(meta?.lease).toBeUndefined();
    expect(await clocked.isCancelRequested('session-1')).toBe(false);
    const events = await clocked.readEventsAfter('session-1', 0);
    expect(events.at(-1)).toMatchObject({ type: AGENT_SESSION_LIFECYCLE.sessionEnd });
    expect((events.at(-1)?.data as { status?: unknown } | undefined)?.status).toBe('cancelled');
  });

  test('claim scan settles a cancel-requested session and still claims the next queued one', async () => {
    const clocked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      now: () => 1_000_000,
    });
    await clocked.createSession(makeAgentSessionInput({ id: 'session-cancel' }));
    await clocked.requestCancel('session-cancel');
    await clocked.createSession(makeAgentSessionInput({ id: 'session-next', stageId: 'stage-2' }));
    // Pin the scan order: the cancel-requested candidate must sort first.
    await db.query(`UPDATE agent_sessions SET created_at = $2 WHERE id = $1`, [
      'session-cancel',
      new Date('2020-01-01T00:00:00Z'),
    ]);
    await db.query(`UPDATE agent_sessions SET created_at = $2 WHERE id = $1`, [
      'session-next',
      new Date('2021-01-01T00:00:00Z'),
    ]);

    const claim = await clocked.claimNextSession('worker-a', 101, {
      leaseTtlMs: 10_000,
      maxAttempts: 3,
    });
    // The scan keeps going after settling the cancel-requested candidate.
    expect(claim?.id).toBe('session-next');
    expect(await clocked.getSession('session-cancel')).toMatchObject({ status: 'cancelled' });
  });

  test('onSessionEventAppended fires inside the append transaction for every writer role', async () => {
    const seen: Array<{ seq: number; type: string; attempt: number; visible: boolean }> = [];
    const hooked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      onSessionEventAppended: async (tx, event) => {
        // The hook must observe its own row in the same transaction — that is
        // what lets a host queue a NOTIFY that PostgreSQL only delivers at
        // commit, exactly when the row becomes durable.
        const row = await tx.query<{ type: string }>(
          'SELECT type FROM agent_session_events WHERE session_id = $1 AND seq = $2',
          [event.sessionId, event.seq],
        );
        seen.push({
          seq: event.seq,
          type: event.type,
          attempt: event.attempt,
          visible: !!row.rows[0],
        });
      },
    });
    await hooked.createSession(makeAgentSessionInput({ status: 'succeeded' }));
    await hooked.appendUserMessage('session-1', {
      text: 'queued',
      delivery: 'queued',
      clientRequestId: 'c1',
    });
    await hooked.postUserMessage('session-1', { text: 'Continue' });
    await hooked.claimNextSession('worker-a', 101, { leaseTtlMs: 10_000, maxAttempts: 3 });
    await hooked.appendRunEvent('session-1', 'worker-a', {
      ts: 5,
      attempt: 1,
      type: 'message_update',
      data: { text: 'delta' },
    });
    await hooked.appendControlEvent('session-1', { ts: 6, type: 'control', data: {} });

    expect(seen.map((event) => event.type)).toEqual([
      'user_message',
      'user_message',
      'message_update',
      'control',
    ]);
    expect(seen.every((event) => event.visible)).toBe(true);
    // Control-plane events store the current generation under the row lock;
    // run events keep their own attempt.
    expect(seen[2]).toMatchObject({ seq: 3, attempt: 1 });
  });

  test('a throwing onSessionEventAppended aborts the append (transactional NOTIFY semantics)', async () => {
    const hooked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      onSessionEventAppended: async () => {
        throw new Error('notify payload too large');
      },
    });
    await hooked.createSession(makeAgentSessionInput());
    await expect(
      hooked.appendControlEvent('session-1', { ts: 1, type: 'control', data: {} }),
    ).rejects.toThrow('notify payload too large');
    expect(await hooked.lastEventSeq('session-1')).toBe(0);
  });

  test('onOwnerEventAppended and onCancelRequested fire on their transactions', async () => {
    const ownerEvents: string[] = [];
    const cancels: string[] = [];
    const hooked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      onOwnerEventAppended: async (_tx, event) => {
        ownerEvents.push(`${event.type}:${event.ownerId}:${event.sessionId}:${event.id}`);
      },
      onCancelRequested: async (_tx, sessionId) => {
        cancels.push(sessionId);
      },
    });
    await hooked.createSession(makeAgentSessionInput());
    expect(ownerEvents).toEqual(['session_created:owner-a:session-1:1']);

    await hooked.requestCancel('session-1');
    expect(cancels).toEqual(['session-1']);
    expect(ownerEvents).toEqual([
      'session_created:owner-a:session-1:1',
      'session_cancel_requested:owner-a:session-1:2',
    ]);
  });

  test('onOwnerEventAppended rolls back with a failed projection, keeping the business write', async () => {
    const hooked = new PgAgentSessionStore(db, {
      ...optionsFor(db),
      onOwnerEventAppended: async () => {
        throw new Error('owner notify failed');
      },
    });
    // The projection failure is logged and non-fatal: the session creation
    // commits, the owner projection (and its queued NOTIFY) rolls back.
    await expect(hooked.createSession(makeAgentSessionInput())).resolves.toMatchObject({
      id: 'session-1',
    });
    expect(await hooked.getSession('session-1')).not.toBeNull();
    expect(await hooked.readMaxId('owner-a')).toBe(BigInt(0));
  });
});
