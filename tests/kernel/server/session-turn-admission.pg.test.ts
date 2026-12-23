/**
 * What a host's `authorizeSessionTurn` decides about messages to the agent,
 * through the Runtime entry, the web server in front of it and the older
 * route: that a refused message leaves nothing behind, and that what changes
 * between the host's answer and the write is still decided right.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/server/model-config/runtime', async (original) => ({
  ...(await original<typeof import('@/lib/server/model-config/runtime')>()),
  assertWorkspaceModelsAuthorized: async () => {},
}));
vi.mock('@/lib/server/agent-runtime/conversation-title-task', () => ({
  scheduleConversationTitle: () => {},
  recoverConversationTitle: () => {},
}));

import { RuntimeApiError, type RuntimeClient } from '@/runtime/contract/generated/sdk';
import { claimOwner } from '@/lib/persistence/owner-claims';
import {
  ensureSessionTurnAttributeSchema,
  SESSION_TURN_ATTRIBUTE_MIGRATIONS,
} from '@/lib/persistence/session-turn-attributes';
import { getAgentSessionMaterialStore } from '@/lib/server/agent-runtime/session-materials';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import {
  configureGenerationRunHooks,
  type SessionTurnContext,
  type SessionTurnDecision,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { setEmbeddedEndpoint } from '@/lib/server/runtime-forward/endpoint';

import { bootKernel, SERVICE_KEY, type Kernel } from './_kernel';

const CLAIM = { leaseTtlMs: 60_000, maxAttempts: 5 };
const NO_CREDIT = {
  allow: false,
  status: 402,
  code: 'NO_CREDIT',
  message: 'No credit left',
} as const;
const ALLOW = { allow: true } as const;
const SECRET = 'the tides of Saint-Malo';

const newOwner = () => `anon:${randomUUID()}`;
const newKey = () => `key-${randomUUID()}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code, message } = error as RuntimeApiError;
  return { status, code, message };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('authorizeSessionTurn', () => {
  let kernel: Kernel;
  /** What the host was asked, in order. */
  let asked: SessionTurnContext[];

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_session_admission_test');
    await getAgentSessionMaterialStore();
    setEmbeddedEndpoint({ url: kernel.connection.url, serviceKey: SERVICE_KEY });
  }, 60_000);
  beforeEach(() => {
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    asked = [];
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetGenerationRunHooksForTests();
  });
  afterAll(async () => {
    setEmbeddedEndpoint(undefined);
    await kernel?.close();
  });

  function host(
    decide: (
      context: SessionTurnContext,
      turn: number,
    ) => SessionTurnDecision | Promise<SessionTurnDecision>,
  ) {
    resetGenerationRunHooksForTests();
    configureGenerationRunHooks({
      name: 'host',
      authorizeSessionTurn: async (context) => decide(context, asked.push(context)),
    });
  }

  const rows = async <T>(sql: string, ...params: unknown[]) =>
    (await kernel.pool.query(sql, params)).rows as T[];
  const attributesOf = async (id: string) =>
    (
      await rows<{ attributes: unknown }>(
        'SELECT attributes FROM agent_session_turn_attributes WHERE session_id = $1',
        id,
      )
    ).map(({ attributes }) => attributes);
  const messages = async (id: string) =>
    (
      await rows<{ text: string }>(
        `SELECT data->>'text' AS text FROM agent_session_events
          WHERE session_id = $1 AND type = 'user_message' ORDER BY seq`,
        id,
      )
    ).map(({ text }) => text);
  /** Every row a command could leave behind. */
  const traces = async () =>
    (
      await rows(
        `SELECT (SELECT count(*)::int FROM agent_sessions) AS sessions,
                (SELECT count(*)::int FROM agent_session_events) AS events,
                (SELECT count(*)::int FROM agent_owner_session_events) AS list_events,
                (SELECT count(*)::int FROM runtime_commands) AS keys,
                (SELECT count(*)::int FROM agent_session_turn_attributes) AS attributes`,
      )
    )[0];

  const create = async (client: RuntimeClient, text = 'Explain tides') =>
    (await client.createSession({ idempotencyKey: newKey(), body: { text } })).resource.id;
  const send = (client: RuntimeClient, id: string, text: string, idempotencyKey = newKey()) =>
    client.sendSessionMessage({ id, idempotencyKey, body: { text } });

  /** The agent takes its next turn on the conversation. */
  async function run(id: string) {
    const store = await getAgentSessionStore();
    const worker = `worker-${randomUUID()}`;
    const { attempt } = (await store.claimNextSession(worker, 1, { ...CLAIM, sessionId: id }))!;
    return {
      ask: async () =>
        (await store.appendRunEvent(id, worker, {
          ts: 1,
          attempt,
          type: 'user_question',
          data: { question: 'Which level?', options: [{ id: 'a', label: 'Basic' }] },
        }))!,
      end: () => store.finishSession(id, worker, { status: 'succeeded', expectedAttempt: attempt }),
    };
  }

  it('is asked about every message, and told nothing of what it says', async () => {
    host(() => ALLOW);
    const owner = newOwner();
    const client = kernel.as(owner);
    const id = await create(client, SECRET);
    const turn = await run(id);
    await send(client, id, SECRET);
    const questionSeq = await turn.ask();
    await client.answerSessionQuestion({
      id,
      idempotencyKey: newKey(),
      body: { questionSeq, source: 'free_text', text: SECRET },
    });
    await client.cancelSession({ id, idempotencyKey: newKey() });
    await turn.end();
    await client.renameSession({ id, idempotencyKey: newKey(), body: { title: 'Tides' } });
    await client.deleteSession({ id, idempotencyKey: newKey() });

    expect(
      asked.map(({ action, sessionId, running, ownerId }) => [action, sessionId, running, ownerId]),
    ).toEqual([
      ['create', undefined, false, owner],
      ['send', id, true, owner],
      ['answer', id, false, owner],
    ]);
    const told = JSON.stringify(asked.map((context) => [context, [...context.headers]]));
    expect(told).not.toContain(SECRET);
    expect(told).not.toContain(SERVICE_KEY);
    for (const { headers } of asked) {
      expect(headers.has('authorization') || headers.has('x-openmaic-principal')).toBe(false);
    }
  });

  it('keeps the attributes of the newest message, out of sight of the owner', async () => {
    host((_, turn) => (turn === 3 ? ALLOW : { allow: true, attributes: { turn: `${turn}` } }));
    const client = kernel.as(newOwner());
    const id = await create(client);
    expect(await attributesOf(id)).toEqual([{ turn: '1' }]);
    await send(client, id, 'two');
    expect(await attributesOf(id)).toEqual([{ turn: '2' }]);
    expect(
      await rows(
        `SELECT a.message_seq = max(e.seq) AS newest
           FROM agent_session_turn_attributes a JOIN agent_session_events e USING (session_id)
          WHERE session_id = $1 AND e.type = 'user_message' GROUP BY a.message_seq`,
        id,
      ),
    ).toEqual([{ newest: true }]);
    const log = await rows('SELECT data FROM agent_session_events WHERE session_id = $1', id);
    expect(JSON.stringify(log)).not.toContain('"turn"');
    // The third has none: those of the second are not taken for its own.
    await send(client, id, 'three');
    expect(await attributesOf(id)).toEqual([]);

    await send(client, id, 'four');
    expect(await attributesOf(id)).toHaveLength(1);
    await client.deleteSession({ id, idempotencyKey: newKey() });
    expect(await attributesOf(id)).toEqual([]);
  });

  it('leaves nothing of a refused message, and its key free', async () => {
    const client = kernel.as(newOwner());
    host(() => ALLOW);
    const id = await create(client);
    const turn = await run(id);
    const questionSeq = await turn.ask();
    await turn.end();
    const before = await traces();

    const idempotencyKey = newKey();
    const commands = [
      () => client.createSession({ idempotencyKey, body: { text: 'New' } }),
      () => send(client, id, 'More', idempotencyKey),
      () =>
        client.answerSessionQuestion({
          id,
          idempotencyKey,
          body: { questionSeq, source: 'option', optionIds: ['a'] },
        }),
    ];
    for (const command of commands) {
      host(() => NO_CREDIT);
      expect(await refusal(command())).toEqual({
        status: 402,
        code: 'NO_CREDIT',
        message: 'No credit left',
      });
      host(() => {
        throw new Error('the credit service is down');
      });
      expect(await refusal(command())).toMatchObject({ status: 500, code: 'TURN_CHECK_FAILED' });
    }
    expect(await traces()).toEqual(before);
    expect((await client.getSessionSnapshot({ id })).question?.seq).toBe(questionSeq);

    host(() => ALLOW);
    expect((await commands[2]!()).duplicate).toBe(false);
    expect(await messages(id)).toEqual(['Explain tides', 'Basic']);
  });

  it('gives up on a host that does not answer, and leaves nothing', async () => {
    const client = kernel.as(newOwner());
    host(() => new Promise(() => {}));
    const before = await traces();
    const started = Date.now();
    const answer = await refusal(
      client.createSession({ idempotencyKey: newKey(), body: { text: 'New' } }),
    );
    expect(answer).toMatchObject({ status: 500, code: 'TURN_CHECK_FAILED' });
    expect(Date.now() - started).toBeLessThan(9_000);
    expect(await traces()).toEqual(before);
  }, 15_000);

  it('asks once for a repeated command, whatever it would say by then', async () => {
    const client = kernel.as(newOwner());
    host(() => ALLOW);
    const id = await create(client);
    const idempotencyKey = newKey();
    const first = await send(client, id, 'More', idempotencyKey);
    host(() => NO_CREDIT);
    asked = [];
    expect(await send(client, id, 'More', idempotencyKey)).toEqual({ ...first, duplicate: true });
    expect(asked).toEqual([]);
    expect(await refusal(send(client, id, 'Other', idempotencyKey))).toMatchObject({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(asked).toEqual([]);
  });

  it('posts one message for two commands at once with one key, even if the host refuses one', async () => {
    const client = kernel.as(newOwner());
    host(() => ALLOW);
    const id = await create(client);
    // The one the host refuses learns of it only after the other was accepted.
    const idempotencyKey = newKey();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    host(async (_, turn) => {
      if (turn % 2 === 0) return ALLOW;
      await held;
      return NO_CREDIT;
    });
    asked = [];
    const slow = send(client, id, 'More', idempotencyKey);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    const fast = await send(client, id, 'More', idempotencyKey);
    release();
    expect(await slow).toEqual({ ...fast, duplicate: true });
    expect(await messages(id)).toEqual(['Explain tides', 'More']);
  });

  describe('what changes while the host decides', () => {
    it('a conversation deleted meanwhile takes no message', async () => {
      const client = kernel.as(newOwner());
      host(() => ALLOW);
      const id = await create(client);
      host(async () => {
        await client.deleteSession({ id, idempotencyKey: newKey() });
        return { allow: true, attributes: { late: 'yes' } };
      });
      const idempotencyKey = newKey();
      expect(await refusal(send(client, id, 'More', idempotencyKey))).toMatchObject({
        status: 404,
        code: 'NOT_FOUND',
      });
      expect(await messages(id)).toEqual(['Explain tides']);
      expect(await attributesOf(id)).toEqual([]);
      expect(
        await rows('SELECT 1 FROM runtime_commands WHERE idempotency_key = $1', idempotencyKey),
      ).toEqual([]);
    });

    it('a run that ended or was stopped meanwhile: the host is asked about the next one', async () => {
      for (const after of [NO_CREDIT, ALLOW]) {
        const client = kernel.as(newOwner());
        host(() => ALLOW);
        const id = await create(client);
        const turn = await run(id);
        asked = [];
        host(async ({ running }) => {
          if (!running) return after;
          await turn.end();
          return { allow: true, attributes: { joined: 'yes' } };
        });
        const sent = send(client, id, 'More');
        if (after.allow) await sent;
        else expect(await refusal(sent)).toMatchObject({ code: 'NO_CREDIT' });
        expect(asked.map(({ running }) => running)).toEqual([true, false]);
        expect(await messages(id)).toEqual(['Explain tides', ...(after.allow ? ['More'] : [])]);
        expect((await client.getSessionSnapshot({ id })).status).toBe(
          after.allow ? 'queued' : 'succeeded',
        );
        expect(await attributesOf(id)).toEqual([]);
      }
    });

    it('a question answered meanwhile stays answered once', async () => {
      const client = kernel.as(newOwner());
      host(() => ALLOW);
      const id = await create(client);
      const turn = await run(id);
      const questionSeq = await turn.ask();
      await turn.end();
      const answer = () =>
        client.answerSessionQuestion({
          id,
          idempotencyKey: newKey(),
          body: { questionSeq, source: 'option', optionIds: ['a'] },
        });
      host(async (_, turn) => {
        if (turn === 2) return ALLOW;
        await answer();
        return ALLOW;
      });
      asked = [];
      expect(await refusal(answer())).toMatchObject({ status: 409, code: 'QUESTION_CLOSED' });
      expect(await messages(id)).toEqual(['Explain tides', 'Basic']);
    });

    it('an owner claimed meanwhile sends nothing, and the attributes go with the conversation', async () => {
      const visitor = newOwner();
      const account = `account-${randomUUID()}`;
      const client = kernel.as(visitor);
      host(() => ({ allow: true, attributes: { plan: 'trial' } }));
      const id = await create(client);
      host(async () => {
        await claimOwner(visitor, account, { toKind: 'user' });
        return { allow: true, attributes: { plan: 'late' } };
      });
      expect(await refusal(send(client, id, 'More'))).toMatchObject({
        status: 403,
        code: 'OWNER_RETIRED',
      });
      expect(await messages(id)).toEqual(['Explain tides']);
      expect(
        await rows(
          `SELECT s.owner_id, a.attributes FROM agent_session_turn_attributes a
             JOIN agent_sessions s ON s.id = a.session_id WHERE s.id = $1`,
          id,
        ),
      ).toEqual([{ owner_id: account, attributes: { plan: 'trial' } }]);
      host(() => ({ allow: true, attributes: { plan: 'full' } }));
      await send(kernel.as(account), id, 'Signed in');
      expect(await attributesOf(id)).toEqual([{ plan: 'full' }]);
    });
  });

  it('is not asked about what is refused anyway', async () => {
    const client = kernel.as(newOwner());
    host(() => NO_CREDIT);
    expect(await refusal(send(client, randomUUID(), 'More'))).toMatchObject({ code: 'NOT_FOUND' });
    expect(
      await refusal(
        client.createSession({
          idempotencyKey: newKey(),
          body: { text: 'New', skill: 'no-such-skill' },
        }),
      ),
    ).toMatchObject({ code: 'UNKNOWN_SKILL' });
    expect(asked).toEqual([]);
  });

  it('changes nothing without the hook', async () => {
    resetGenerationRunHooksForTests();
    const client = kernel.as(newOwner());
    const id = await create(client);
    await send(client, id, 'More');
    expect(await messages(id)).toEqual(['Explain tides', 'More']);
    expect(await attributesOf(id)).toEqual([]);
  });

  describe('through the web server', () => {
    const cookie = `anonymous_id=${randomUUID()}`;
    const headers = {
      'content-type': 'application/json',
      cookie,
      authorization: 'Bearer from-the-browser',
      'x-client-channel': 'desktop',
      'x-forwarded-for': '203.0.113.7',
    };

    it('passes the headers a host may read and its refusal, unchanged', async () => {
      host(() => ({
        ...NO_CREDIT,
        headers: [
          ['set-cookie', 'a=1'],
          ['set-cookie', 'b=2'],
          ['retry-after', '60'],
        ],
      }));
      const { POST } = await import('@/app/api/v1/[...path]/route');
      const answer = await POST(
        new Request('http://localhost/api/v1/sessions', {
          method: 'POST',
          headers: { ...headers, 'idempotency-key': newKey() },
          body: JSON.stringify({ text: SECRET }),
        }),
      );
      expect(answer.status).toBe(402);
      expect(await answer.json()).toEqual({
        error: { code: 'NO_CREDIT', message: 'No credit left' },
      });
      expect(answer.headers.get('retry-after')).toBe('60');
      expect(answer.headers.getSetCookie()).toEqual(expect.arrayContaining(['a=1', 'b=2']));
      expect(asked[0]!.headers.get('x-client-channel')).toBe('desktop');
      expect(asked[0]!.headers.get('x-forwarded-for')).toBe('203.0.113.7');
      expect(asked[0]!.headers.has('cookie')).toBe(false);
      expect(asked[0]!.headers.has('authorization')).toBe(false);
    });

    it('is asked by the older routes too', async () => {
      const create = await import('@/app/api/agent/sessions/route');
      const post = (url: string, body: object) =>
        new NextRequest(`http://localhost${url}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
      host(() => NO_CREDIT);
      const before = await traces();
      const refused = await create.POST(post('/api/agent/sessions', { prompt: SECRET }));
      expect(refused.status).toBe(402);
      expect(await refused.json()).toEqual({
        success: false,
        errorCode: 'NO_CREDIT',
        error: 'No credit left',
      });
      expect(await traces()).toEqual(before);
      expect(asked[0]!.headers.has('cookie')).toBe(false);

      // Started with the prompt alone, it has no message event.
      host(() => ({ allow: true, attributes: { plan: 'trial' } }));
      const started = await create.POST(post('/api/agent/sessions', { prompt: SECRET }));
      const { id } = (await started.json()) as { id: string };
      expect(await attributesOf(id)).toEqual([{ plan: 'trial' }]);

      host(() => NO_CREDIT);
      const messageRoute = await import('@/app/api/agent/sessions/[id]/messages/route');
      const answer = await messageRoute.POST(
        post(`/api/agent/sessions/${id}/messages`, { text: 'More' }),
        { params: Promise.resolve({ id }) },
      );
      expect(answer.status).toBe(402);
      expect(await messages(id)).toEqual([]);

      // A course opened without a word gives the agent nothing to do.
      asked = [];
      const opened = await create.POST(
        post('/api/agent/sessions', { existingCourse: true, stageId: 'stage-sea' }),
      );
      expect(opened.status).toBe(202);
      expect(asked).toEqual([]);
    });
  });

  it('adds its table to a database that has conversations already', async () => {
    resetGenerationRunHooksForTests();
    const client = kernel.as(newOwner());
    const id = await create(client);
    await kernel.pool.query('DROP TABLE agent_session_turn_attributes');
    await kernel.pool.query('DELETE FROM openmaic_schema_migrations WHERE store = $1', [
      SESSION_TURN_ATTRIBUTE_MIGRATIONS.store,
    ]);
    await ensureSessionTurnAttributeSchema(kernel.pool);
    await ensureSessionTurnAttributeSchema(kernel.pool);
    host(() => ({ allow: true, attributes: { plan: 'full' } }));
    await send(client, id, 'After the upgrade');
    expect(await attributesOf(id)).toEqual([{ plan: 'full' }]);
  });
});
