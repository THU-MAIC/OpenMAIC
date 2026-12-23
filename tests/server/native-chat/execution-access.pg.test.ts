import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentNotFoundError } from '@openmaic/storage';
import { NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  configurePersistenceHooks,
  resetPersistenceHooksForTests,
} from '@/lib/server/persistence-hooks/registry';
import { controlClassroomTurn } from '@/lib/server/native-chat/admission';
import { admitClassroomCommand } from '@/lib/server/native-chat/run-classroom';
import { inspectTurn } from '@/lib/server/native-chat/turn-control';
import type { Provider } from '@/lib/server/native-chat/turn-log';
import type { Selection } from '@/lib/server/native-chat/turn-material';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

const { stream, probe } = vi.hoisted(() => ({
  stream: vi.fn(),
  probe: { every: 0, outputOnly: false },
}));
vi.mock('@/lib/ai/llm', () => ({ streamLLM: stream }));
vi.mock('@/lib/server/resolve-model', () => ({
  resolveModel: async () => ({
    model: { provider: 'test.provider', modelId: 'offline' },
    providerId: 'test',
    apiKey: 'offline',
  }),
}));
vi.mock('@/lib/server/web-search-config', () => ({
  resolveClassroomWebSearchConfig: async () => undefined,
}));
vi.mock('@/lib/server/web-fetch-config', () => ({ resolveWebFetchCapability: async () => null }));
// Speed up the supervisor without changing the stored lease. In the output
// lock test only, suppress heartbeat writes so they cannot win the race to
// the lock. The independent authorization check must still run.
vi.mock('@/lib/server/native-chat/turn-control', async (load) => {
  const real = await load<typeof import('@/lib/server/native-chat/turn-control')>();
  return {
    ...real,
    superviseTurn: (writer, ...args) =>
      real.superviseTurn(
        probe.every
          ? {
              ...writer,
              leaseMs: probe.every * 3,
              heartbeat: probe.outputOnly ? async () => true : writer.heartbeat,
            }
          : writer,
        ...args,
      ),
  } satisfies typeof real;
});

const url = process.env.PG_CONTRACT_URL;
const schema = 'execution_access_' + randomUUID().replaceAll('-', '');
const author = 'user:author';
const principal = {
  ownerId: 'user:student',
  kind: 'user' as const,
  channel: 'web',
  roles: new Set<string>(),
  assurance: 'verified' as const,
};
const finish = (call: boolean) => ({
  type: 'finish',
  finishReason: call ? 'tool-calls' : 'stop',
  totalUsage: { inputTokens: 0, outputTokens: 0 },
});

// The director delegates once. The child speaks through `child`.
function script(child: (signal: AbortSignal) => AsyncGenerator<unknown>) {
  let step = 0;
  stream.mockImplementation((params: { abortSignal: AbortSignal }, source: string) => {
    if (source !== 'pi-chat-director')
      return { fullStream: child(params.abortSignal), usage: new Promise(() => {}) };
    const call =
      step++ === 0
        ? { toolName: 'call_agent', input: { agentId: 'default-1', instruction: 'Go' } }
        : { toolName: 'cue_user', input: { prompt: 'Your turn?' } };
    return {
      fullStream: (async function* () {
        yield { type: 'tool-call', toolCallId: randomUUID(), ...call };
        yield finish(true);
      })(),
      usage: new Promise(() => {}),
    };
  });
}
// Silent until stopped, like a provider that never answers.
const silent = (reached = Promise.withResolvers<void>()) => {
  script(async function* (signal) {
    reached.resolve();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  return reached.promise;
};

describe.skipIf(!url)('Native execution access', () => {
  let admin: Pool, db: Pool, provider: Provider, stageId: string, selection: Selection;
  let list: () => Promise<string[]>;
  let calls: number;
  const command = () => ({
    stageId,
    commandId: randomUUID(),
    controllerId: 'page',
    question: 'Why?',
    selection,
  });
  const host = () => ({
    shutdown: new AbortController().signal,
    workspaceId: null,
    timeoutMs: 60000,
  });
  const launch = () => admitClassroomCommand(provider, principal, { start: command() }, host());
  const replace = async (instanceId: string) => {
    const { turnSeq, controlSeq } = await inspectTurn(provider, scope(instanceId));
    return {
      type: 'replace' as const,
      commandId: randomUUID(),
      controllerId: 'page',
      turnSeq,
      controlSeq,
      position: null,
      question: 'Next?',
      selection,
    };
  };
  const scope = (instanceId: string) => ({ stageId, learnerKey: principal.ownerId, instanceId });
  const records = async (instanceId: string) =>
    (
      await db.query<{ seq: number; payload: { type: string; executionId?: string } }>(
        "SELECT seq::int, data->'payload' AS payload FROM runtime_records WHERE session_id=$1 ORDER BY seq",
        [NATIVE_CHAT_PREFIX + instanceId],
      )
    ).rows;
  const tail = async (instanceId: string) => (await records(instanceId)).at(-1)!.payload;
  // The first refused or failed check after `fail` resolves `seen`.
  const withdraw = (fail: () => Promise<string[]>) => {
    const seen = Promise.withResolvers<void>();
    list = async () => {
      seen.resolve();
      return fail();
    };
    return { seen: seen.promise };
  };

  beforeAll(async () => {
    vi.stubEnv('ASSET_S3_BUCKET', '');
    configurePersistenceHooks({
      name: 'test',
      library: {
        name: 'listed',
        list: async ({ principal: p }) => {
          expect(p.ownerId).toBe(principal.ownerId);
          calls++;
          return list();
        },
      },
    });
    admin = new Pool({ connectionString: url });
    await admin.query('CREATE SCHEMA ' + schema);
    db = new Pool({ connectionString: url, options: '-c search_path=' + schema });
    provider = await getServerPersistenceProvider(schema, () => db);
  });
  afterAll(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    resetPersistenceHooksForTests();
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    stageId = randomUUID();
    calls = 0;
    probe.every = 0;
    probe.outputOnly = false;
    list = async () => [stageId];
    selection = { sceneId: stageId + '-scene', agents: [{ source: 'builtin', id: 'default-1' }] };
    stream.mockReset();
    await storeFor(db, author).saveDocument(courseDocument(stageId));
  });

  it('rechecks a short answer before the first heartbeat', async () => {
    script(async function* () {
      list = async () => [];
      yield { type: 'text-delta', text: 'ZREVOKED' };
      yield finish(false);
    });
    const { receipt, run } = await launch();
    await expect(run!()).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(JSON.stringify(await records(receipt.id))).not.toContain('ZREVOKED');
    expect(await tail(receipt.id)).toMatchObject({ type: 'interrupted' });
  });

  it('checks at start and once per output group, not per token', async () => {
    script(async function* () {
      for (let i = 0; i < 300; i++) yield { type: 'text-delta', text: 't' + i + ' ' };
      yield finish(false);
    });
    const { receipt, run } = await launch();
    const before = calls;
    await run!();

    expect((await inspectTurn(provider, scope(receipt.id))).status).toBe('generated');
    const outputs = (await records(receipt.id)).filter((r) => r.payload.type === 'output');
    expect(outputs.length).toBeGreaterThan(1);
    expect(calls - before).toBe(1 + outputs.length);
  });

  it('stops a silent execution when the library drops the course', async () => {
    // Use a shorter tick to observe live renewals before withdrawal.
    probe.every = 50;
    const reached = silent();
    const { receipt, run } = await launch();
    const result = run!();
    result.catch(() => {});
    await reached;
    await expect.poll(async () => (await tail(receipt.id)).type).toBe('heartbeat');
    const before = calls;
    const { seen } = withdraw(async () => []);
    await seen;
    await expect(result).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(calls - before).toBeLessThanOrEqual(3);
    expect(await tail(receipt.id)).toMatchObject({
      type: 'interrupted',
      state: { status: 'interrupted' },
    });
  });

  it('keeps a host failure apart from a withdrawal', async () => {
    probe.every = 50;
    const reached = silent();
    const { receipt, run } = await launch();
    const result = run!();
    result.catch(() => {});
    await reached;
    const offline = Error('library offline');
    await withdraw(async () => {
      throw offline;
    }).seen;
    await expect(result).rejects.toBe(offline);
    expect(await tail(receipt.id)).toMatchObject({ type: 'interrupted' });
  });

  it.each(['output', 'heartbeat'])(
    'revokes a blocked %s before releasing the session lock',
    async (kind) => {
      probe.every = 250;
      probe.outputOnly = kind === 'output';
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const cancelled = Promise.withResolvers<void>();
      script(async function* (signal) {
        signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
        reached.resolve();
        await gate.promise;
        if (signal.aborted) return;
        yield { type: 'text-delta', text: 'ZSECRET' };
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        );
      });
      const { receipt, run } = await launch();
      const result = run!();
      let settled = false;
      result.catch(() => {}).finally(() => (settled = true));
      await reached.promise;
      // Drain child startup events first, so the blocked writer in the silent
      // case is a renewal, not the initial output group.
      if (kind === 'heartbeat')
        await expect.poll(async () => (await tail(receipt.id)).type).toBe('heartbeat');
      // Another session holds the row, like a slow control.
      const holder = await db.connect();
      let beats = 0;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM runtime_sessions WHERE id=$1 FOR UPDATE', [
          NATIVE_CHAT_PREFIX + receipt.id,
        ]);
        beats = (await records(receipt.id)).filter((r) => r.payload.type === 'heartbeat').length;
        if (kind === 'output') gate.resolve();
        // Wait for a writer blocked by this connection, not an unrelated lock.
        await expect
          .poll(
            async () =>
              (
                await holder.query(
                  'SELECT 1 FROM pg_locks WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1',
                )
              ).rowCount,
            { timeout: 4000 },
          )
          .toBe(1);
        const { seen } = withdraw(async () => []);
        await seen;
        await cancelled.promise;
        // The checks ran while the row was held, but cleanup must wait for it.
        expect(settled).toBe(false);
      } finally {
        gate.resolve();
        await holder.query('ROLLBACK');
        holder.release();
      }
      await expect(result).rejects.toBeInstanceOf(DocumentNotFoundError);
      const log = await records(receipt.id);
      expect(log.filter((r) => r.payload.type === 'heartbeat')).toHaveLength(beats);
      expect(JSON.stringify(log)).not.toContain('ZSECRET');
      expect(log.at(-1)!.payload).toMatchObject({ type: 'interrupted' });
    },
  );

  it('interrupts only its own execution after a successor took over', async () => {
    const reached = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    script(async function* () {
      reached.resolve();
      await release.promise;
      yield { type: 'text-delta', text: 'late' };
      yield finish(false);
    });
    const { receipt, run } = await launch();
    const result = run!();
    result.catch(() => {});
    await reached.promise;
    const successor = await controlClassroomTurn(
      provider,
      principal,
      receipt.id,
      await replace(receipt.id),
    );
    if (!successor.writer) throw Error('missing successor');
    const state = await inspectTurn(provider, scope(receipt.id));
    expect(state.status).toBe('running');
    list = async () => [];
    release.resolve();
    await expect(result).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(await inspectTurn(provider, scope(receipt.id))).toEqual(state);
    list = async () => [stageId];
    const group = {
      id: randomUUID(),
      events: [{ type: 'text' as const, messageId: 'm', offset: 0, text: 'next' }],
    };
    expect((await successor.writer.append(group, new AbortController().signal)).status).toBe(
      'committed',
    );
  });
});
