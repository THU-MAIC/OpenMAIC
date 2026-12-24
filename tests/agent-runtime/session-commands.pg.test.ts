/**
 * The commands on conversations (`lib/server/sessions/keyed-commands.ts`) on a
 * real PostgreSQL: each one whole or not at all, and one outcome when several
 * run at once.
 */
import { randomUUID } from 'node:crypto';
import { AgentSessionQuestionClosedError } from '@openmaic/storage';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ titled: vi.fn() }));
vi.mock('@/lib/server/agent-runtime/conversation-title-task', () => ({
  scheduleConversationTitle: mocks.titled,
  recoverConversationTitle: () => {},
}));

import { deleteMaterial } from '@/lib/persistence/material-library';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { isOwnerRetiredError } from '@/lib/persistence/owner-merges';
import type { OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn } from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  getAgentSessionMaterialStore,
  SessionMaterialBindingError,
} from '@/lib/server/agent-runtime/session-materials';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  createSessionIn,
  InvalidAnswerError,
  sendMessageIn,
  SessionNotActiveError,
  SessionNotFoundError,
  UnknownSkillError,
  withSessionTransaction,
  type QuestionReply,
  type SessionMessage,
} from '@/lib/server/sessions/commands';
import {
  answerQuestionOnce,
  cancelSessionOnce,
  createSessionOnce,
  deleteSessionOnce,
  renameSessionOnce,
  sendMessageOnce,
  type SessionStart,
} from '@/lib/server/sessions/keyed-commands';

import { bootKernel, type Kernel } from '../kernel/server/_kernel';

const CLAIM = { leaseTtlMs: 60_000, maxAttempts: 5 };
const visitor = (): OwnerPrincipal => ({
  ownerId: `anon:${randomUUID()}`,
  kind: 'anonymous',
  roles: new Set(),
  assurance: 'unverified-legacy',
});

// Each with a key of its own, and nothing for a host to read.
const headers = new Headers();
const createSession = (owner: OwnerPrincipal, start: SessionStart) =>
  createSessionOnce(owner, randomUUID(), start, headers);
const sendMessage = (owner: OwnerPrincipal, id: string, message: SessionMessage) =>
  sendMessageOnce(owner, randomUUID(), id, message, headers);
const answerQuestion = (owner: OwnerPrincipal, id: string, reply: QuestionReply) =>
  answerQuestionOnce(owner, randomUUID(), id, reply, headers);
const cancelSession = (owner: OwnerPrincipal, id: string) =>
  cancelSessionOnce(owner, randomUUID(), id);
const renameSession = (owner: OwnerPrincipal, id: string, title: string | null) =>
  renameSessionOnce(owner, randomUUID(), id, title);
const deleteSession = (owner: OwnerPrincipal, id: string) =>
  deleteSessionOnce(owner, randomUUID(), id);

describe.skipIf(!process.env.PG_CONTRACT_URL)('session commands on PostgreSQL', () => {
  let kernel: Kernel;
  let pool: Pool;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_session_commands_test');
    pool = kernel.pool;
    await getAgentSessionMaterialStore();
  }, 60_000);

  afterAll(async () => {
    await kernel?.close();
  }, 60_000);

  beforeEach(() => mocks.titled.mockClear());

  async function material(ownerId: string, deleted = false) {
    const id = `mat-${randomUUID()}`;
    await pool.query(
      `INSERT INTO owner_material
         (id, owner_id, kind, mime, bytes, original_name, oss_key, sha256, status, created_at,
          retention, deleted_at)
       VALUES ($1, $2, 'source', 'application/pdf', 3, 'tides.pdf', '', 'x', 'ready', 1, 'library', $3)`,
      [id, ownerId, deleted ? 2 : null],
    );
    return id;
  }

  const rows = async <T>(sql: string, ...params: unknown[]) =>
    (await pool.query(sql, params)).rows as T[];
  const log = (sessionId: string) =>
    rows<{ seq: number; type: string; data: Record<string, unknown> }>(
      'SELECT seq, type, data FROM agent_session_events WHERE session_id = $1 ORDER BY seq',
      sessionId,
    );
  const said = async (sessionId: string) =>
    (await log(sessionId)).filter(({ type }) => type === 'user_message').map(({ data }) => data);
  const links = async (sessionId: string) =>
    (
      await rows<{ material_id: string }>(
        'SELECT material_id FROM agent_session_material_links WHERE session_id = $1',
        sessionId,
      )
    ).map((row) => row.material_id);
  /** Every row a create of this owner writes, by table; ids of orphans would show in the last two. */
  const traces = async (ownerId: string) =>
    (
      await rows<Record<string, number>>(
        `SELECT (SELECT count(*)::int FROM agent_sessions WHERE owner_id = $1) AS sessions,
                (SELECT count(*)::int FROM runtime_commands WHERE owner_id = $1) AS keys,
                (SELECT count(*)::int FROM agent_owner_session_events WHERE owner_id = $1) AS list_events,
                (SELECT count(*)::int FROM agent_session_events) AS events,
                (SELECT count(*)::int FROM agent_session_material_links) AS links,
                (SELECT count(*)::int FROM agent_session_urls) AS urls`,
        ownerId,
      )
    )[0]!;

  async function ask(owner: OwnerPrincipal, question: Record<string, unknown>, locale?: 'ja-JP') {
    const store = await getAgentSessionStore();
    const { ownerId } = owner;
    const { id } = await store.createSession({
      ownerId,
      prompt: 'Tides',
      status: 'succeeded',
      ...(locale ? { locale } : {}),
    });
    const questionSeq = (await store.appendControlEvent(id, {
      ts: 1,
      type: 'user_question',
      data: { question: 'Which level?', ...question },
    }))!;
    return { id, questionSeq };
  }

  it('creates a conversation that is queued with its first message in place', async () => {
    const owner = visitor();
    const materialId = await material(owner.ownerId);
    const { id } = await createSession(owner, { text: 'Read this', materialIds: [materialId] });

    const meta = await (await getAgentSessionStore()).getSession(id);
    expect(meta).toMatchObject({ status: 'queued', prompt: 'Read this', existingCourse: false });
    expect((await log(id)).map(({ type }) => type)).toEqual(['session_updated', 'user_message']);
    expect(await links(id)).toEqual([materialId]);
    await vi.waitFor(() => expect(mocks.titled).toHaveBeenCalledWith(id, owner.ownerId));
  });

  it('leaves nothing of a create, whichever of its statements fails', async () => {
    const owner = visitor();
    const materialId = await material(owner.ownerId);
    /** Create once with the `failing`th statement failing; the statements that ran. */
    const attempt = async (key: string, failing: number) => {
      const statements: string[] = [];
      const outcome = await withSessionTransaction(owner, (tx) => {
        const db: OwnerTransaction['db'] = {
          query: (text, params) => {
            statements.push(text);
            if (statements.length === failing) throw new Error('injected');
            return tx.db.query(text, params);
          },
        };
        const failingTx = { ...tx, db };
        return acceptCommandIn(failingTx, { type: 'session', action: 'create', key }, async () => {
          const { id } = await createSessionIn(failingTx, {
            opening: { text: 'Read https://example.com/tides', materialIds: [materialId] },
          });
          return { id, seq: 1 };
        });
      }).then(
        () => 'created' as const,
        () => 'refused' as const,
      );
      return { outcome, statements };
    };

    const before = await traces(owner.ownerId);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const survived: string[] = [];
    let failing = 1;
    for (; ; failing += 1) {
      const { outcome, statements } = await attempt(`key-${failing}`, failing);
      if (statements.length < failing) break;
      if (outcome === 'refused') {
        expect(await traces(owner.ownerId), statements.at(-1)).toEqual(before);
        expect(mocks.titled).not.toHaveBeenCalled();
        continue;
      }
      // Only the best-effort copy for the list's own stream may fail alone,
      // and then the conversation is whole.
      survived.push(statements[failing - 1]!);
      const [session] = await rows<{ id: string }>(
        'SELECT id FROM agent_sessions WHERE owner_id = $1',
        owner.ownerId,
      );
      expect(await said(session!.id)).toHaveLength(1);
      expect(await links(session!.id)).toEqual([materialId]);
      await pool.query('DELETE FROM agent_sessions WHERE owner_id = $1', [owner.ownerId]);
      await pool.query('DELETE FROM runtime_commands WHERE owner_id = $1', [owner.ownerId]);
      await pool.query('DELETE FROM agent_owner_session_events WHERE owner_id = $1', [
        owner.ownerId,
      ]);
      await vi.waitFor(() => expect(mocks.titled).toHaveBeenCalled());
      mocks.titled.mockClear();
    }
    errors.mockRestore();

    expect(failing).toBeGreaterThan(30);
    expect(survived.length).toBeGreaterThan(0);
    for (const statement of survived) {
      expect(statement).toMatch(
        /agent_owner_session_event|SELECT owner_id, open_question_seq|pg_notify|RELEASE/,
      );
    }
  }, 60_000);

  it('creates one conversation for one key, sent several times at once', async () => {
    const owner = visitor();
    const accepted = await Promise.all(
      Array.from({ length: 6 }, () =>
        withSessionTransaction(owner, (tx) =>
          acceptCommandIn(tx, { type: 'session', action: 'create', key: 'one' }, async () => ({
            id: (await createSessionIn(tx, { opening: { text: 'Tides' } })).id,
            seq: 1,
          })),
        ),
      ),
    );
    expect(new Set(accepted.map(({ id }) => id)).size).toBe(1);
    expect(accepted.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
    expect((await traces(owner.ownerId)).sessions).toBe(1);
  });

  it('refuses a skill that is not installed before it writes', async () => {
    const owner = visitor();
    await expect(createSession(owner, { text: 'Tides', skill: 'nope' })).rejects.toThrow(
      UnknownSkillError,
    );
    expect((await traces(owner.ownerId)).sessions).toBe(0);
  });

  it('refuses the whole command when one material is not the owner’s to use', async () => {
    const owner = visitor();
    const ready = await material(owner.ownerId);
    const { id } = await createSession(owner, { text: 'Tides' });
    const before = await traces(owner.ownerId);
    mocks.titled.mockClear();
    for (const bad of [
      await material(visitor().ownerId),
      await material(owner.ownerId, true),
      'missing',
    ]) {
      const message = { text: 'Read', materialIds: [ready, bad] };
      await expect(createSession(owner, message)).rejects.toThrow(SessionMaterialBindingError);
      await expect(sendMessage(owner, id, message)).rejects.toThrow(SessionMaterialBindingError);
    }
    expect(await traces(owner.ownerId)).toEqual(before);
    expect(mocks.titled).not.toHaveBeenCalled();
  });

  it('orders a message against the deletion of its material', async () => {
    const owner = visitor();
    const { id } = await createSession(owner, { text: 'Tides' });
    const provider = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const remove = (materialId: string) =>
      deleteMaterial(provider, { ownerId: owner.ownerId, materialId, fence: 'request' });
    const someoneWaits = () =>
      vi.waitFor(async () => {
        const waiting = await rows(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(waiting).toHaveLength(1);
      }, 5_000);

    // The message first: the deletion waits for it, and the message keeps its link.
    const kept = await material(owner.ownerId);
    let removal: ReturnType<typeof remove> | undefined;
    await withSessionTransaction(owner, async (tx) => {
      await sendMessageIn(tx, id, { text: 'kept', materialIds: [kept] });
      removal = remove(kept);
      await someoneWaits();
    });
    await expect(removal).resolves.toMatchObject({ status: 'deleted' });
    expect(await links(id)).toEqual([kept]);

    // The deletion first: the message waits for it, and is refused whole.
    const gone = await material(owner.ownerId);
    const deleting = await pool.connect();
    let sending: Promise<unknown>;
    try {
      await deleting.query('BEGIN');
      await deleting.query('UPDATE owner_material SET deleted_at = 1 WHERE id = $1', [gone]);
      sending = sendMessage(owner, id, { text: 'gone', materialIds: [gone] }).catch(
        (error: unknown) => error,
      );
      await someoneWaits();
      await deleting.query('COMMIT');
    } finally {
      deleting.release();
    }
    expect(await sending).toBeInstanceOf(SessionMaterialBindingError);
    expect((await said(id)).map(({ text }) => text)).toEqual(['Tides', 'kept']);

    // At once, in whatever order: never one without the other, and no deadlock.
    for (let round = 0; round < 20; round += 1) {
      const materialId = await material(owner.ownerId);
      const [sent, removed] = await Promise.allSettled([
        sendMessage(owner, id, { text: `${round}`, materialIds: [materialId] }),
        remove(materialId),
      ]);
      expect(removed).toMatchObject({ status: 'fulfilled', value: { status: 'deleted' } });
      const accepted = sent.status === 'fulfilled';
      if (!accepted) expect(sent.reason).toBeInstanceOf(SessionMaterialBindingError);
      expect((await said(id)).some(({ text }) => text === `${round}`)).toBe(accepted);
      expect((await links(id)).includes(materialId)).toBe(accepted);
    }
  }, 60_000);

  it('accepts several messages with materials at once', async () => {
    const owner = visitor();
    const { id } = await createSession(owner, { text: 'Tides' });
    const materialIds = await Promise.all(Array.from({ length: 8 }, () => material(owner.ownerId)));
    await Promise.all(
      materialIds.map((one, n) => sendMessage(owner, id, { text: `${n}`, materialIds: [one] })),
    );
    expect((await said(id)).slice(1)).toHaveLength(8);
    expect((await links(id)).sort()).toEqual([...materialIds].sort());
  });

  it('accepts one of several answers given at once', async () => {
    const owner = visitor();
    const { id, questionSeq } = await ask(owner, {
      options: [
        { id: 'a', label: 'Basic' },
        { id: 'b', label: 'Hard' },
      ],
    });
    const answers = await Promise.allSettled(
      ['a', 'b', 'a', 'b'].map((option) =>
        answerQuestion(owner, id, { questionSeq, source: 'option', optionIds: [option] }),
      ),
    );
    expect(answers.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    for (const answer of answers) {
      if (answer.status === 'rejected') {
        expect(answer.reason).toBeInstanceOf(AgentSessionQuestionClosedError);
      }
    }
    expect(await said(id)).toHaveLength(1);
    expect((await (await getAgentSessionStore()).getSession(id))?.status).toBe('queued');
  });

  it('refuses an answer to a question a message has closed', async () => {
    const owner = visitor();
    const { id, questionSeq } = await ask(owner, {});
    await sendMessage(owner, id, { text: 'Basic' });
    await expect(
      answerQuestion(owner, id, { questionSeq, source: 'free_text', text: 'Hard' }),
    ).rejects.toThrow(AgentSessionQuestionClosedError);
    await expect(
      answerQuestion(owner, id, { questionSeq: 999, source: 'free_text', text: 'Hard' }),
    ).rejects.toThrow(AgentSessionQuestionClosedError);
    expect((await said(id)).map(({ text }) => text)).toEqual(['Basic']);
  });

  it('words an answer as the form does, in the language it is given in', async () => {
    const owner = visitor();
    const options = [
      { id: 'a', label: 'Basic' },
      { id: 'b', label: 'Hard' },
      { id: 'other', label: 'Tell me' },
    ];
    const cases: [Record<string, unknown>, Omit<QuestionReply, 'questionSeq'>, string][] = [
      [{ options }, { source: 'option', optionIds: ['b'] }, 'Hard'],
      [{ options }, { source: 'auto_confirm', optionIds: ['a'] }, 'Basic'],
      [{ options }, { source: 'free_text', text: ' Neither ' }, 'Neither'],
      [{}, { source: 'free_text', text: ' Anything ' }, 'Anything'],
      [
        { options, multiSelect: true },
        { source: 'option', optionIds: ['b', 'a'], locale: 'en-US' },
        'Basic, Hard',
      ],
      [
        { options, multiSelect: true },
        { source: 'free_text', optionIds: ['b', 'a'], text: 'Fun', locale: 'zh-CN' },
        'Basic、Hard、Fun',
      ],
    ];
    for (const [question, reply, text] of cases) {
      const { id, questionSeq } = await ask(owner, question);
      await answerQuestion(owner, id, { questionSeq, ...reply });
      const [message] = await said(id);
      expect(message).toMatchObject({
        text,
        questionAnswer: { questionSeq, source: reply.source },
      });
      expect((message!.questionAnswer as { optionIds?: string[] }).optionIds).toEqual(
        reply.optionIds && [...reply.optionIds].sort(),
      );
    }
    // Without a language of its own, an answer reads in the conversation's.
    const { id, questionSeq } = await ask(owner, { options, multiSelect: true }, 'ja-JP');
    await answerQuestion(owner, id, { questionSeq, source: 'option', optionIds: ['a', 'b'] });
    expect((await said(id))[0]!.text).toBe('Basic、Hard');
  });

  it('refuses an answer that does not fit the question and leaves it open', async () => {
    const owner = visitor();
    const options = [
      { id: 'a', label: 'Basic' },
      { id: 'b', label: 'Hard' },
      { id: 'other', label: 'Tell me' },
    ];
    const { id, questionSeq } = await ask(owner, { options });
    for (const reply of [
      { source: 'option', optionIds: ['c'] },
      { source: 'option', optionIds: ['other'] },
      { source: 'option', optionIds: ['a', 'b'] },
      { source: 'free_text', optionIds: ['a'], text: 'and more' },
      { source: 'free_text', optionIds: ['a'] },
      { source: 'option', text: 'typed' },
      { source: 'free_text', text: ' ' },
    ] satisfies Omit<QuestionReply, 'questionSeq'>[]) {
      await expect(answerQuestion(owner, id, { questionSeq, ...reply })).rejects.toThrow(
        InvalidAnswerError,
      );
    }
    expect(await said(id)).toEqual([]);
    expect((await (await getAgentSessionStore()).getSession(id))?.awaitingAnswer).toBe(true);
  });

  it('stops only a conversation that is queued or running', async () => {
    const owner = visitor();
    const store = await getAgentSessionStore();
    await pool.query(`UPDATE agent_sessions SET status = 'succeeded' WHERE status = 'queued'`);
    const { id } = await createSession(owner, { text: 'Tides' });
    await cancelSession(owner, id);
    await cancelSession(owner, id);
    expect(await store.isCancelRequested(id)).toBe(true);
    await store.claimNextSession('r1', 1, CLAIM);
    await expect(cancelSession(owner, id)).rejects.toMatchObject({
      name: SessionNotActiveError.name,
      status: 'cancelled',
    });
  });

  it('hides what is not the owner’s from every command', async () => {
    const owner = visitor();
    const { id } = await createSession(owner, { text: 'Tides' });
    const { id: deleted } = await createSession(owner, { text: 'Tides' });
    await deleteSession(owner, deleted);
    const lesson = `pbl-role-${randomUUID()}`;
    const { ownerId } = owner;
    await (await getAgentSessionStore()).createSession({ id: lesson, ownerId, prompt: 'Lesson' });
    const before = await traces(ownerId);

    const reply = { questionSeq: 1, source: 'free_text', text: 'a' } as const;
    for (const [as, target] of [
      [visitor(), id],
      [owner, deleted],
      [owner, lesson],
      [owner, randomUUID()],
    ] as const) {
      for (const command of [
        () => sendMessage(as, target, { text: 'a' }),
        () => answerQuestion(as, target, reply),
        () => cancelSession(as, target),
        () => renameSession(as, target, 'Mine'),
        () => deleteSession(as, target),
      ]) {
        await expect(command()).rejects.toThrow(SessionNotFoundError);
      }
    }
    expect(await traces(ownerId)).toEqual(before);
    await renameSession(owner, id, 'Spring');
    expect((await (await getAgentSessionStore()).getSession(id))?.title).toBe('Spring');
  });

  it('refuses every command of an identity that was claimed into an account', async () => {
    const owner = visitor();
    const { id } = await createSession(owner, { text: 'Tides' });
    await claimOwner(owner.ownerId, `user:${randomUUID()}`);
    const before = await traces(owner.ownerId);
    for (const command of [
      () => createSession(owner, { text: 'Tides' }),
      () => sendMessage(owner, id, { text: 'a' }),
      () => answerQuestion(owner, id, { questionSeq: 1, source: 'free_text', text: 'a' }),
      () => cancelSession(owner, id),
      () => renameSession(owner, id, 'Mine'),
      () => deleteSession(owner, id),
    ]) {
      await expect(command()).rejects.toSatisfy(isOwnerRetiredError);
    }
    expect(await traces(owner.ownerId)).toEqual(before);
  });
});
