import { describe, expect, test } from 'vitest';

import {
  ensureAgentSessionSchema,
  type PgAgentSessionStoreOptions,
} from '../src/agent-session/pg.js';
import {
  AGENT_SESSION_LIFECYCLE,
  AgentSessionQuestionClosedError,
  type AgentSessionSummary,
  type AgentSessionTitleStore,
} from '../src/agent-session/types.js';
import type { Queryable } from '../src/runtime/pg.js';
import { makeAgentSessionInput, type AgentSessionContractStore } from './agent-session-contract.js';

type SummaryContractStore = AgentSessionContractStore & AgentSessionTitleStore;

const CLAIM = { leaseTtlMs: 10_000, maxAttempts: 3 };

/** The columns release 0.39.8 reads; it names them, so new ones do not reach it. */
const COLUMNS_0_39_8 = `id, owner_id, prompt, title, stage_id, skill_id, origin, locale,
  existing_course, status, attempt, delivered_user_message_seq, lease_worker_id, lease_worker_pid,
  lease_heartbeat_at, error, open_question_seq, created_at, updated_at`;

/** The `session_updated` events, the columns they are listed by, and answers to one question. */
export function runAgentSessionSummaryContract(
  name: string,
  makeStore: (options: Partial<PgAgentSessionStoreOptions>) => SummaryContractStore,
  db: () => Queryable,
): void {
  describe(`AgentSession summary contract: ${name}`, () => {
    const recording = (options: Partial<PgAgentSessionStoreOptions> = {}) =>
      makeStore({ recordsSessionSummary: () => true, ...options });

    async function row(id = 'session-1') {
      const { rows } = await db().query<{ summary_seq: number; activity: string }>(
        `SELECT summary_seq, activity_at::text AS activity FROM agent_sessions WHERE id = $1`,
        [id],
      );
      return rows[0]!;
    }

    /** Every event of the log; deleted sessions included, which the store's reads hide. */
    async function log(id = 'session-1') {
      const { rows } = await db().query<{ seq: number; type: string; data: AgentSessionSummary }>(
        `SELECT seq, type, data FROM agent_session_events WHERE session_id = $1 ORDER BY seq`,
        [id],
      );
      return rows;
    }

    /** The summaries recorded since the last call; `summary_seq` names the newest. */
    function summaries() {
      let seen = 0;
      return async () => {
        const all = (await log()).filter((event) => event.type === 'session_updated');
        expect((await row()).summary_seq).toBe(all.at(-1)?.seq ?? 0);
        const fresh = all.slice(seen).map((event) => event.data);
        seen = all.length;
        return fresh;
      };
    }

    async function askAndSettle(store: SummaryContractStore): Promise<number> {
      const claim = await store.claimNextSession('worker', 1, CLAIM);
      const seq = await store.appendRunEvent('session-1', 'worker', {
        ts: 1,
        attempt: claim!.attempt,
        type: AGENT_SESSION_LIFECYCLE.userQuestion,
        data: { question: 'Continue?' },
      });
      await store.finishSession('session-1', 'worker', { status: 'succeeded', resetAttempt: true });
      return seq!;
    }

    test('records one complete summary per change, in the log it is numbered by', async () => {
      const store = recording();
      const fresh = summaries();
      const base = {
        status: 'queued',
        title: null,
        awaitingAnswer: false,
        courseId: 'stage-1',
        cancelRequested: false,
        deleted: false,
      };

      await store.createSession(makeAgentSessionInput());
      expect(await fresh()).toEqual([base]);
      await askAndSettle(store);
      expect(await fresh()).toEqual([
        { ...base, status: 'running' },
        { ...base, status: 'succeeded', awaitingAnswer: true },
      ]);
      await store.postUserMessage('session-1', { text: 'Yes' });
      expect(await fresh()).toEqual([base]);
      await store.setManualSessionTitle('session-1', 'owner-a', 'Tides');
      expect(await fresh()).toEqual([{ ...base, title: 'Tides' }]);

      const claim = await store.claimNextSession('worker', 1, CLAIM);
      const running = { ...base, title: 'Tides', status: 'running' };
      expect(await fresh()).toEqual([running]);
      await store.requestCancel('session-1');
      expect(await fresh()).toEqual([{ ...running, cancelRequested: true }]);
      const requestedAt = (await store.getCancelRequestedAt('session-1'))!;
      expect(await store.clearCancel('session-1', 'worker', claim!.attempt, requestedAt)).toBe(
        true,
      );
      expect(await fresh()).toEqual([running]);
      await store.requestCancel('session-1', { settle: true });
      const cancelled = { ...running, status: 'cancelled' };
      expect((await fresh()).at(-1)).toEqual(cancelled);
      await store.requeueForRetry('session-1');
      expect(await fresh()).toEqual([{ ...base, title: 'Tides' }]);
      await store.softDeleteSession('session-1', 'owner-a');
      expect(await fresh()).toEqual([{ ...base, title: 'Tides', deleted: true }]);
    });

    test('writes nothing when the summary did not change', async () => {
      const store = recording();
      await store.createSession(makeAgentSessionInput());
      const claim = await store.claimNextSession('worker', 1, CLAIM);
      const before = await row();

      await store.heartbeat('session-1', 'worker');
      await store.appendRunEvent('session-1', 'worker', {
        ts: 1,
        attempt: claim!.attempt,
        type: 'message_update',
        data: {},
      });
      expect(await row()).toEqual(before);
      // A message into a running turn is activity, and no summary change.
      await store.postUserMessage('session-1', { text: 'Also this' });
      const after = await row();
      expect(after.summary_seq).toBe(before.summary_seq);
      expect(after.activity > before.activity).toBe(true);
      // Nor is a rename activity.
      await store.setManualSessionTitle('session-1', 'owner-a', 'Tides');
      expect((await row()).activity).toBe(after.activity);
    });

    test('a summary that cannot be recorded undoes the change', async () => {
      const store = recording({
        onSessionEventAppended: (_tx, event) => {
          if (event.type === 'session_updated' && event.seq > 1) throw new Error('append failed');
        },
      });
      await store.createSession(makeAgentSessionInput());
      const before = await log();

      await expect(store.setManualSessionTitle('session-1', 'owner-a', 'Tides')).rejects.toThrow(
        'append failed',
      );
      await expect(store.postUserMessage('session-1', { text: 'Hi' })).resolves.toBeDefined();
      await expect(store.softDeleteSession('session-1', 'owner-a')).rejects.toThrow();
      expect(await store.getSession('session-1')).not.toHaveProperty('title');
      expect((await log()).filter((event) => event.type === 'session_updated')).toEqual(before);
    });

    test('accepts an answer only while its question is the open one', async () => {
      const store = recording();
      await store.createSession(makeAgentSessionInput());
      const first = await askAndSettle(store);
      const answer = (questionSeq: number, text = 'Yes') =>
        store.postUserMessage('session-1', { text }, { answersQuestionSeq: questionSeq });

      await expect(answer(first + 1)).rejects.toBeInstanceOf(AgentSessionQuestionClosedError);
      await expect(answer(first, ' ')).rejects.toThrow('must have text');
      // A blank message leaves it open.
      await store.postUserMessage('session-1', { text: '', materials: [{ materialId: 'm' }] });
      await expect(answer(first)).resolves.toMatchObject({ delivery: 'queued' });
      const settled = await log();
      await expect(answer(first)).rejects.toBeInstanceOf(AgentSessionQuestionClosedError);
      expect(await log()).toEqual(settled);

      const second = await askAndSettle(store);
      await expect(answer(first)).rejects.toBeInstanceOf(AgentSessionQuestionClosedError);
      await expect(answer(second)).resolves.toMatchObject({ requeued: true });
    });

    test('leaves the log of a session it was not told to record as it was', async () => {
      const clock = { now: () => 5, createId: () => 'request' };
      const run = async (store: SummaryContractStore, id: string) => {
        await store.createSession(makeAgentSessionInput({ id }));
        const claim = await store.claimNextSession('worker', 1, { ...CLAIM, sessionId: id });
        await store.appendRunEvent(id, 'worker', {
          ts: 1,
          attempt: claim!.attempt,
          type: AGENT_SESSION_LIFECYCLE.userQuestion,
          data: { question: 'Continue?' },
        });
        await store.finishSession(id, 'worker', { status: 'succeeded' });
        await store.postUserMessage(id, { text: 'Yes' });
        await store.setManualSessionTitle(id, 'owner-a', 'Tides');
        await store.requestCancel(id, { settle: true });
        await store.softDeleteSession(id, 'owner-a');
        expect((await row(id)).summary_seq).toBe(0);
        return log(id);
      };

      const untouched = await run(makeStore(clock), 'plain');
      expect(untouched.map((event) => event.type)).toEqual([
        'user_question',
        'user_message',
        'session_end',
      ]);
      const excluding = recording({ ...clock, recordsSessionSummary: (id) => id !== 'other' });
      expect(await run(excluding, 'other')).toEqual(untouched);
    });

    test('upgrades a database of 0.39.8 without touching what it holds', async () => {
      const old = makeStore({});
      await old.createSession(makeAgentSessionInput());
      await askAndSettle(old);
      await old.createSession(makeAgentSessionInput({ id: 'session-2', stageId: 'stage-2' }));
      // Back to schema version 5, with last changes from long before the upgrade.
      await db().query(
        `ALTER TABLE agent_sessions DROP COLUMN summary_seq, DROP COLUMN activity_at`,
      );
      await db().query(
        `DELETE FROM openmaic_schema_migrations WHERE store = 'agent-session' AND version = 6`,
      );
      await db().query(
        `UPDATE agent_sessions
         SET updated_at = ('2026-01-0' || right(id, 1) || ' 10:00:00.123456Z')::timestamptz`,
      );
      const contents = async () => [
        (await db().query(`SELECT ${COLUMNS_0_39_8} FROM agent_sessions ORDER BY id`)).rows,
        (await db().query(`SELECT * FROM agent_session_events ORDER BY session_id, seq`)).rows,
      ];
      const before = await contents();

      await ensureAgentSessionSchema(db());

      expect(await contents()).toEqual(before);
      const added = await db().query(
        `SELECT summary_seq, activity_at = updated_at AS same FROM agent_sessions`,
      );
      expect(added.rows).toEqual([
        { summary_seq: 0, same: true },
        { summary_seq: 0, same: true },
      ]);
      // The first change is recorded whole, whatever was missed before it.
      await recording().setManualSessionTitle('session-1', 'owner-a', 'Tides');
      expect((await log()).at(-1)).toMatchObject({
        type: 'session_updated',
        data: { status: 'succeeded', title: 'Tides', awaitingAnswer: true },
      });
    });

    test('keeps working for a 0.39.8 process that is still running', async () => {
      // Its statements, verbatim: they name neither new column.
      await db().query(
        `INSERT INTO agent_sessions
          (id, owner_id, prompt, title, title_state, stage_id, skill_id, origin, existing_course,
           status, attempt, locale)
         VALUES ('session-1', 'owner-a', 'Old', NULL, 'manual', 'stage-1', NULL, NULL, FALSE,
           'queued', 0, NULL)`,
      );
      const created = await row();
      expect(created.summary_seq).toBe(0);
      expect(created.activity).toBeTruthy();
      await db().query(
        `UPDATE agent_sessions
         SET status = 'running', attempt = attempt + 1, lease_worker_id = 'old-worker',
             lease_worker_pid = 1, lease_heartbeat_at = 1, error = NULL, updated_at = now()
         WHERE id = 'session-1' AND deleted_at IS NULL RETURNING ${COLUMNS_0_39_8}`,
      );

      // The new code reads what it wrote, and its next change reports it.
      const store = recording();
      expect(await store.getSession('session-1')).toMatchObject({ status: 'running', attempt: 1 });
      await store.setManualSessionTitle('session-1', 'owner-a', 'Tides');
      expect((await log()).map((event) => event.data)).toEqual([
        expect.objectContaining({ status: 'running', title: 'Tides' }),
      ]);
      const { rows } = await db().query(
        `SELECT ${COLUMNS_0_39_8} FROM agent_sessions
         WHERE owner_id = 'owner-a' AND deleted_at IS NULL ORDER BY created_at, id`,
      );
      expect(rows).toMatchObject([{ id: 'session-1', title: 'Tides', status: 'running' }]);
    });
  });
}
