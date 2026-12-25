import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getBuiltInAgent } from '@/lib/orchestration/registry/built-in';
import { NATIVE_CHAT_PREFIX, readNativeChatPage } from '@/lib/persistence/native-chat-log';
import { executeNativeTurn } from '@/lib/server/native-chat/execute-turn';
import { claimOwner } from '@/lib/persistence/owner-claims';
import * as ownerTransactions from '@/lib/persistence/owner-transaction';
import { acceptCommandIn, CommandKeyReusedError } from '@/lib/persistence/runtime-commands';
import { OwnerRetiredError } from '@/lib/persistence/owner-merges';
import {
  getServerPersistenceProvider,
  type ServerPersistenceProvider,
} from '@/lib/persistence/server-provider';
import { acceptFirstTurn } from '@/lib/server/native-chat/first-turn';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

const stream = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/llm', () => ({ streamLLM: stream }));

const contractUrl = process.env.PG_CONTRACT_URL;
const schema = 'first_turn_' + randomUUID().replaceAll('-', '');
const author = 'user:author';

function output() {
  return {
    id: randomUUID(),
    events: [{ type: 'text' as const, messageId: 'm', offset: 0, text: 'hi' }],
  };
}

describe.skipIf(!contractUrl)('Native first turn on PostgreSQL', () => {
  let admin: Pool;
  let db: Pool;
  let provider: ServerPersistenceProvider;
  let command: Parameters<typeof acceptFirstTurn>[1];

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    db = new Pool({ connectionString: contractUrl, options: `-c search_path=${schema}` });
    vi.stubEnv('ASSET_S3_BUCKET', '');
    provider = await getServerPersistenceProvider(schema, () => db);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  beforeEach(async () => {
    command = {
      stageId: randomUUID(),
      learnerKey: 'anon:' + randomUUID(),
      commandId: randomUUID(),
      question: 'Why?',
    };
    await storeFor(db, author).saveDocument(courseDocument(command.stageId));
  });

  async function counts() {
    const { rows } = await db.query(
      `SELECT count(DISTINCT s.id)::int AS sessions, count(r.seq)::int AS records,
          (SELECT count(*)::int FROM runtime_commands WHERE resource_type = 'classroom_chat' AND idempotency_key = $2) AS receipts
       FROM runtime_sessions s LEFT JOIN runtime_records r ON r.session_id = s.id
       WHERE s.stage_id = $1`,
      [command.stageId, command.commandId],
    );
    return rows[0];
  }

  const accepted = { sessions: 1, records: 1, receipts: 1 };
  const receipt = (id: string) => ({ duplicate: true, id, seq: 1 });
  const run = ownerTransactions.runOwnerTransaction;

  async function freshWriter(source = provider) {
    const first = await acceptFirstTurn(source, command);
    if (first.duplicate) throw new Error('Expected fresh acceptance');
    return () => first.append(output(), new AbortController().signal);
  }

  it.each(['same', 'changed'])('races a second connection with the %s question', async (mode) => {
    const ready = Promise.withResolvers<void>();
    const spy = vi
      .spyOn(ownerTransactions, 'runOwnerTransaction')
      .mockImplementationOnce((source, actor, body, options) =>
        run(
          source,
          actor,
          async (tx) => {
            const result = await body(tx);
            ready.resolve();
            await expect
              .poll(async () => {
                const { rows } = await tx.db.query(
                  'SELECT 1 FROM pg_locks WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1',
                );
                return rows.length;
              })
              .toBe(1);
            return result;
          },
          options,
        ),
      );
    const first = acceptFirstTurn(provider, command);
    const second = ready.promise.then(() =>
      acceptFirstTurn(provider, mode === 'same' ? command : { ...command, question: 'When?' }),
    );
    const [winner, retry] = await Promise.all([
      first,
      mode === 'same' ? second : expect(second).rejects.toThrow(CommandKeyReusedError),
    ]).finally(() => spy.mockRestore());
    expect(winner).toMatchObject({
      duplicate: false,
      seq: 1,
      acceptedSeq: 0,
      append: expect.any(Function),
    });
    if (mode === 'same') expect(retry).toEqual(receipt(winner.id));
    expect(await counts()).toEqual(accepted);
  });

  it('scopes keys to the owner and resource kind, across courses and actions', async () => {
    const first = await acceptFirstTurn(provider, command);
    const other = await acceptFirstTurn(provider, {
      ...command,
      learnerKey: 'user:' + randomUUID(),
    });
    expect(other.id).not.toBe(first.id);
    const stageId = randomUUID();
    await storeFor(db, author).saveDocument(courseDocument(stageId));
    await expect(acceptFirstTurn(provider, { ...command, stageId })).rejects.toThrow(
      CommandKeyReusedError,
    );
    const check = (type: string) =>
      run(db, { source: 'background', ownerId: command.learnerKey }, (tx) =>
        acceptCommandIn(
          tx,
          { type, action: 'stop', target: first.id, key: command.commandId },
          async () => ({ id: first.id, seq: 2 }),
        ),
      );
    await expect(check('classroom_chat')).rejects.toThrow(CommandKeyReusedError);
    await expect(check('other')).resolves.toMatchObject({ duplicate: false });
    expect(await counts()).toEqual({ sessions: 2, records: 2, receipts: 2 });
  });

  it('rolls back the session, input and receipt together before allowing a retry', async () => {
    const spy = vi
      .spyOn(ownerTransactions, 'runOwnerTransaction')
      .mockImplementationOnce((source, actor, body, options) =>
        run(
          source,
          actor,
          async (tx) => {
            await body(tx);
            throw new Error('before commit');
          },
          options,
        ),
      );
    try {
      await expect(acceptFirstTurn(provider, command)).rejects.toThrow('before commit');
    } finally {
      spy.mockRestore();
    }
    expect(await counts()).toEqual({ sessions: 0, records: 0, receipts: 0 });
    expect(await acceptFirstTurn(provider, command)).toMatchObject({ duplicate: false });
    expect(await counts()).toEqual(accepted);
  });

  it('returns only the original receipt after a lost acceptance acknowledgement', async () => {
    const spy = vi
      .spyOn(ownerTransactions, 'runOwnerTransaction')
      .mockImplementationOnce(async (...args) => {
        await run(...args);
        throw new Error('lost acknowledgement');
      });
    try {
      await expect(acceptFirstTurn(provider, command)).rejects.toThrow('lost acknowledgement');
    } finally {
      spy.mockRestore();
    }
    const [session] = await provider.runtimeStore.listSessions(command.stageId, command.learnerKey);
    const retry = await acceptFirstTurn(provider, command);
    expect(retry).toEqual(receipt(retry.id));
    expect(session.id).toBe(NATIVE_CHAT_PREFIX + retry.id);
    expect(await counts()).toEqual(accepted);
  });

  it('moves a retry to the claimant without handing out a second writer', async () => {
    const first = await acceptFirstTurn(provider, command);
    if (first.duplicate) throw new Error('Expected fresh acceptance');
    const account = { ...command, learnerKey: 'user:alice' };
    await expect(
      claimOwner(command.learnerKey, account.learnerKey, { provider }),
    ).resolves.toMatchObject({ status: 'claimed', moved: { runtime: 1 } });
    await expect(acceptFirstTurn(provider, account)).resolves.toEqual(receipt(first.id));
    await expect(acceptFirstTurn(provider, command)).rejects.toThrow(OwnerRetiredError);
    await expect(first.append(output(), new AbortController().signal)).resolves.toEqual({
      status: 'revoked',
    });
    expect(await counts()).toEqual(accepted);
  });

  it('distinguishes both owners’ requests with the same key after a claim', async () => {
    const account = { ...command, learnerKey: 'user:' + randomUUID(), question: 'How?' };
    const anonymous = await acceptFirstTurn(provider, command);
    const signedIn = await acceptFirstTurn(provider, account);
    await claimOwner(command.learnerKey, account.learnerKey, { provider });
    await expect(acceptFirstTurn(provider, account)).resolves.toEqual(receipt(signedIn.id));
    await expect(
      acceptFirstTurn(provider, { ...command, learnerKey: account.learnerKey }),
    ).resolves.toEqual(receipt(anonymous.id));
    expect(await counts()).toEqual({ sessions: 2, records: 2, receipts: 2 });
  });

  it('keeps the creation key retired across deletion followed by sign-in', async () => {
    const first = await acceptFirstTurn(provider, command);
    await provider.runtimeStore.deleteSession(NATIVE_CHAT_PREFIX + first.id);
    const learnerKey = 'user:' + randomUUID();
    await claimOwner(command.learnerKey, learnerKey, { provider });
    await expect(acceptFirstTurn(provider, { ...command, learnerKey })).rejects.toThrow(
      'Native turn unavailable',
    );
    expect(await counts()).toEqual({ sessions: 0, records: 0, receipts: 1 });
  });

  it('denies retries, new accepts and late output after course deletion', async () => {
    const append = await freshWriter();
    await storeFor(db, author).deleteDocument(command.stageId);
    await expect(acceptFirstTurn(provider, command)).rejects.toThrow('Native turn unavailable');
    await expect(
      acceptFirstTurn(provider, { ...command, commandId: randomUUID() }),
    ).rejects.toThrow('Native turn unavailable');
    await expect(append()).resolves.toEqual({
      status: 'revoked',
    });
    expect(await counts()).toEqual(accepted);
  });

  it('retires an instance when its private session is deleted', async () => {
    const append = await freshWriter();
    const [session] = await provider.runtimeStore.listSessions(command.stageId, command.learnerKey);
    await provider.runtimeStore.deleteSession(session.id);
    await expect(acceptFirstTurn(provider, command)).rejects.toThrow('Native turn unavailable');
    await expect(append()).resolves.toEqual({ status: 'revoked' });
    expect(await counts()).toEqual({ sessions: 0, records: 0, receipts: 1 });
    const fresh = await acceptFirstTurn(provider, { ...command, commandId: randomUUID() });
    expect(NATIVE_CHAT_PREFIX + fresh.id).not.toBe(session.id);
    await expect(acceptFirstTurn(provider, command)).rejects.toThrow('Native turn unavailable');
  });

  it.each(['before', 'after', 'after stop'])(
    'loses the output response %s commit',
    async (when) => {
      let armed = false;
      const controller = new AbortController();
      const first = await acceptFirstTurn(
        {
          ...provider,
          withTransaction: async (body) => {
            if (!armed) return provider.withTransaction(body);
            armed = false;
            await provider.withTransaction(async (tx) => {
              await body(tx);
              if (when === 'before') throw new Error('connection lost');
            });
            if (when === 'after stop') controller.abort();
            throw new Error('connection lost');
          },
        },
        command,
      );
      if (first.duplicate) throw new Error('Expected fresh acceptance');
      armed = true;
      const result = await first.append(output(), controller.signal);
      expect(armed).toBe(false);
      if (when === 'before') {
        expect(result).toEqual({ status: 'unknown' });
        expect(await counts()).toEqual(accepted);
      } else {
        expect(result).toEqual({ status: 'committed', seq: 1 });
        expect(await counts()).toEqual({ ...accepted, records: 2 });
      }
    },
  );

  it('persists a real Native child reply once and replays the original receipt', async () => {
    const teacher = { ...getBuiltInAgent('default-1')!, allowedActions: [] };
    let calls = 0;
    stream.mockImplementation((_params, source) => {
      const director = source === 'pi-chat-director';
      const call = director && ++calls === 1;
      return {
        fullStream: (async function* () {
          if (director)
            yield {
              type: 'tool-call',
              toolCallId: randomUUID(),
              toolName: call ? 'call_agent' : 'cue_user',
              input: call ? { agentId: teacher.id, instruction: 'Explain' } : {},
            };
          else yield { type: 'text-delta', text: 'Visible answer' };
          yield {
            type: 'finish',
            finishReason: director ? 'tool-calls' : 'stop',
            totalUsage: { inputTokens: 0, outputTokens: 0 },
          };
        })(),
        usage: new Promise(() => {}),
      };
    });
    const first = await acceptFirstTurn(provider, command);
    if (first.duplicate) throw new Error('Expected new turn');
    const last = await executeNativeTurn(
      {
        agents: [teacher],
        session: { sessionType: 'qa' },
        messages: [
          {
            id: command.commandId,
            role: 'user',
            parts: [{ type: 'text', text: command.question }],
          },
        ],
        storeState: {
          stage: courseDocument(command.stageId).stage,
          scenes: [],
          currentSceneId: null,
          mode: 'autonomous',
          whiteboardOpen: false,
        },
        languageModel: { provider: 'test.provider', modelId: 'offline' } as never,
        thinkingConfig: { mode: 'disabled', enabled: false },
      },
      {
        acceptedSeq: first.acceptedSeq,
        append: first.append,
        stop: new AbortController().signal,
        timeoutMs: 10000,
      },
    );
    const [session] = await provider.runtimeStore.listSessions(command.stageId, command.learnerKey);
    const page = await readNativeChatPage(db, {
      ...command,
      sessionId: session.id,
      afterSeq: null,
      limit: 64,
    });
    expect(page?.throughSeq).toBe(last);
    expect(page?.records[0].payload).toMatchObject({
      type: 'accepted',
      question: command.question,
    });
    const events = page!.records
      .slice(1)
      .flatMap((r) => (r.payload as { events: unknown[] }).events);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'Visible answer' }),
    );
    expect(events.at(-1)).toMatchObject({ type: 'generated' });
    await expect(first.append(output(), new AbortController().signal)).resolves.toEqual({
      status: 'revoked',
    });
    await expect(acceptFirstTurn(provider, command)).resolves.toEqual(receipt(first.id));
    expect(await counts()).toEqual({ ...accepted, records: last + 1 });
  });
});
