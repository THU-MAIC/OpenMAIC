/**
 * Conversations as the Runtime's commands will write them, on a real
 * PostgreSQL: the session store inside an owner transaction with a command
 * key, answers and commands racing runners and an account claim, and
 * project-learning logs that stay as they were.
 */
import { randomUUID } from 'node:crypto';
import {
  AgentSessionAccessError,
  AgentSessionQuestionClosedError,
  type AgentSessionMeta,
} from '@openmaic/storage';
import { PgAgentSessionStore } from '@openmaic/storage/agent-session/pg';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claimOwner } from '@/lib/persistence/owner-claims';
import { forwardOwnerWrite, isOwnerRetiredError } from '@/lib/persistence/owner-merges';
import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn } from '@/lib/persistence/runtime-commands';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';

import { bootKernel, type Kernel } from '../kernel/server/_kernel';

const CLAIM = { leaseTtlMs: 60_000, maxAttempts: 5 };
const visitor = () => `anon:${randomUUID()}`;
const actor = (ownerId: string) => ({ source: 'background' as const, ownerId });

/** The session store on the connection of an open owner transaction. */
function storeIn(tx: OwnerTransaction) {
  return new PgAgentSessionStore(tx.db, {
    withTransaction: (body) => body(tx.db),
    recordsSessionSummary: () => true,
    resolveFinalOwner: (db, ownerId) => forwardOwnerWrite(db, ownerId),
  });
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('agent session writes on PostgreSQL', () => {
  let kernel: Kernel;
  let pool: Pool;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_session_summary_test');
    pool = kernel.pool;
    await getAgentSessionStore();
  }, 60_000);

  afterAll(async () => {
    await kernel?.close();
  }, 60_000);

  const events = async (sessionId: string) =>
    (
      await pool.query<{ seq: number; type: string; data: Record<string, unknown> }>(
        'SELECT seq, type, data FROM agent_session_events WHERE session_id = $1 ORDER BY seq',
        [sessionId],
      )
    ).rows;

  const sessionsOf = async (ownerId: string): Promise<AgentSessionMeta[]> =>
    (await getAgentSessionStore()).listSessionsByOwner(ownerId);

  /** Create a conversation with its first message, once per key. */
  const create = (ownerId: string, key: string, after?: () => void) =>
    withOwnerTransaction(actor(ownerId), (tx) =>
      acceptCommandIn(tx, { type: 'sessions', action: 'create', key }, async () => {
        const store = storeIn(tx);
        const { id } = await store.createSession({ ownerId, prompt: 'Tides', status: 'succeeded' });
        const { seq } = await store.postUserMessage(id, { text: 'Tides' });
        after?.();
        return { id, seq };
      }),
    );

  it('creates one conversation for one key, however often it is sent at once', async () => {
    const ownerId = visitor();
    const accepted = await Promise.all(Array.from({ length: 8 }, () => create(ownerId, 'key')));

    expect(accepted.filter((result) => !result.duplicate)).toHaveLength(1);
    expect(new Set(accepted.map(({ id, seq }) => `${id} ${seq}`)).size).toBe(1);
    expect(await sessionsOf(ownerId)).toHaveLength(1);
    const log = await events(accepted[0]!.id);
    expect(log.filter((event) => event.type === 'user_message')).toHaveLength(1);
  });

  it('leaves nothing of a creation that fails, and its key can be used again', async () => {
    const ownerId = visitor();
    let id = '';
    await expect(
      withOwnerTransaction(actor(ownerId), async (tx) => {
        id = (await storeIn(tx).createSession({ ownerId, prompt: 'Tides' })).id;
        throw new Error('stopped');
      }),
    ).rejects.toThrow('stopped');
    await expect(
      create(ownerId, 'key', () => {
        throw new Error('stopped');
      }),
    ).rejects.toThrow('stopped');

    expect(await events(id)).toEqual([]);
    expect(await sessionsOf(ownerId)).toEqual([]);
    await expect(create(ownerId, 'key')).resolves.toMatchObject({ duplicate: false });
    expect(await sessionsOf(ownerId)).toHaveLength(1);
  });

  it('stores one of several answers sent to a question at once', async () => {
    const ownerId = visitor();
    const store = await getAgentSessionStore();
    const { id } = await store.createSession({ ownerId, prompt: 'Tides', status: 'succeeded' });
    const question = await store.appendControlEvent(id, {
      ts: 1,
      type: 'user_question',
      data: { question: 'Which level?' },
    });

    const answers = await Promise.allSettled(
      ['A', 'B', 'C', 'D'].map((text) =>
        withOwnerTransaction(actor(ownerId), (tx) =>
          storeIn(tx).postUserMessage(id, { text }, { answersQuestionSeq: question! }),
        ),
      ),
    );

    expect(answers.filter((answer) => answer.status === 'fulfilled')).toHaveLength(1);
    for (const answer of answers) {
      if (answer.status === 'rejected') {
        expect(answer.reason).toBeInstanceOf(AgentSessionQuestionClosedError);
      }
    }
    expect((await events(id)).filter((event) => event.type === 'user_message')).toHaveLength(1);
    expect((await store.getSession(id))?.status).toBe('queued');
  });

  it('keeps every summary in step while runners, commands and a claim meet', async () => {
    const ownerId = visitor();
    const account = `user:${randomUUID()}`;
    const store = await getAgentSessionStore();
    const ids = await Promise.all(
      Array.from(
        { length: 4 },
        async () => (await store.createSession({ ownerId, prompt: 'Tides' })).id,
      ),
    );
    let commandsLeft = true;
    let runs = 0;

    const runner = async (worker: string) => {
      while (commandsLeft) {
        const claim = await store.claimNextSession(worker, 1, CLAIM);
        if (!claim) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          continue;
        }
        for (let i = 0; i < 5; i += 1) {
          await store.appendRunEvent(claim.id, worker, {
            ts: Date.now(),
            attempt: claim.attempt,
            type: 'message_update',
            data: { i },
          });
        }
        await store.finishSession(claim.id, worker, { status: 'succeeded', resetAttempt: true });
        runs += 1;
      }
    };
    const refused: unknown[] = [];
    let current = ownerId;
    const client = async (n: number) => {
      for (let i = 0; i < 30; i += 1) {
        const id = ids[(n + i) % ids.length]!;
        const as = current;
        try {
          await withOwnerTransaction(actor(as), async (tx) => {
            const session = storeIn(tx);
            if (i % 3 === 0) await session.setManualSessionTitle(id, as, `${n}-${i}`);
            else if (i % 7 === 0) await session.requestCancel(id);
            else await session.postUserMessage(id, { text: 'Go on' }, { expectedOwnerId: as });
          });
        } catch (error) {
          refused.push(error);
        }
        if (n === 0 && i === 10) {
          await claimOwner(ownerId, account);
          current = account;
        }
      }
    };

    const runners = ['r1', 'r2', 'r3', 'r4'].map(runner);
    await Promise.all(Array.from({ length: 6 }, (_, n) => client(n))).finally(() => {
      commandsLeft = false;
    });
    await Promise.all(runners);

    expect(runs).toBeGreaterThan(0);
    // Only a command that still named the claimed visitor may be refused.
    expect(
      refused.filter(
        (error) => !isOwnerRetiredError(error) && !(error instanceof AgentSessionAccessError),
      ),
    ).toEqual([]);
    expect(await sessionsOf(account)).toHaveLength(ids.length);
    for (const id of ids) {
      const log = await events(id);
      expect(log.map((event) => event.seq)).toEqual(log.map((_, index) => index + 1));
      const last = log.filter((event) => event.type === 'session_updated').at(-1)!;
      const { rows } = await pool.query(
        `SELECT summary_seq AS seq, status, title, cancel_requested_at IS NOT NULL AS cancel
         FROM agent_sessions WHERE id = $1`,
        [id],
      );
      const { status, title, cancelRequested } = last.data;
      expect({ seq: last.seq, status, title, cancel: cancelRequested }).toEqual(rows[0]);
    }
  }, 60_000);

  it('does not add to the log of a project-learning session', async () => {
    const store = await getAgentSessionStore();
    const run = async (id: string) => {
      const ownerId = visitor();
      await store.createSession({ id, ownerId, prompt: 'Tides' });
      const claim = await store.claimNextSession('worker', 1, { ...CLAIM, sessionId: id });
      await store.appendRunEvent(id, 'worker', {
        ts: 1,
        attempt: claim!.attempt,
        type: 'session_end',
        data: { status: 'succeeded' },
      });
      await store.finishSession(id, 'worker', { status: 'succeeded' });
      await store.postUserMessage(id, { text: 'Go on' });
      await store.requestCancel(id, { settle: true });
      return (await events(id)).map((event) => event.type);
    };

    expect(await run(`pbl-role-${randomUUID()}`)).toEqual([
      'session_end',
      'user_message',
      'session_end',
    ]);
    expect(await run(randomUUID())).toContain('session_updated');
  });
});
