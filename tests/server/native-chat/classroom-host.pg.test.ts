import { randomUUID } from 'node:crypto';
import { APICallError, RetryError } from 'ai';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import * as courses from '@/lib/server/courses/access';
import {
  configurePersistenceHooks,
  resetPersistenceHooksForTests,
} from '@/lib/server/persistence-hooks/registry';
import {
  ClassroomCapacityError,
  createClassroomHost,
} from '@/lib/server/native-chat/classroom-host';
import { inspectTurn } from '@/lib/server/native-chat/turn-control';
import type { Provider } from '@/lib/server/native-chat/turn-log';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

const stream = vi.hoisted(() => vi.fn());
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

const url = process.env.PG_CONTRACT_URL;
const schema = 'classroom_host_' + randomUUID().replaceAll('-', '');
const principal = {
  ownerId: 'user:student',
  kind: 'user' as const,
  channel: 'web',
  roles: new Set<string>(),
  assurance: 'verified' as const,
};

describe.skipIf(!url)('Native classroom host', () => {
  let admin: Pool, db: Pool, provider: Provider, stageId: string;
  let host: ReturnType<typeof createClassroomHost>;
  let gate: ReturnType<typeof Promise.withResolvers<void>>;
  const list = vi.fn<() => Promise<string[]>>();
  const submit = (command: Parameters<typeof host.submit>[2]) =>
    host.submit(provider, principal, command, { workspaceId: null, timeoutMs: 15000 });
  const start = (question = 'Why?', commandId = randomUUID()) => ({
    start: {
      stageId,
      commandId,
      controllerId: 'page',
      question,
      selection: {
        sceneId: stageId + '-scene',
        agents: [{ source: 'builtin' as const, id: 'default-1' }],
      },
    },
  });
  const committed = async (commandId: string) => {
    const { rows } = await db.query<{ resource_id: string }>(
      'SELECT resource_id FROM runtime_commands WHERE idempotency_key = $1',
      [commandId],
    );
    return rows[0]?.resource_id;
  };
  const inspect = (instanceId: string) =>
    inspectTurn(provider, { stageId, learnerKey: principal.ownerId, instanceId });
  const generated = (id: string) =>
    expect.poll(async () => (await inspect(id)).status, { timeout: 5000 }).toBe('generated');

  beforeAll(async () => {
    vi.stubEnv('ASSET_S3_BUCKET', '');
    configurePersistenceHooks({ name: 'test', library: { name: 'listed', list } });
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
    host = createClassroomHost(1, 500);
    stageId = randomUUID();
    await storeFor(db, 'user:author').saveDocument(courseDocument(stageId));
    list.mockReset().mockResolvedValue([stageId]);
    gate = Promise.withResolvers<void>();
    let callChild = true;
    stream.mockReset().mockImplementation((_: unknown, source: string) => ({
      fullStream: (async function* () {
        await gate.promise;
        const director = source === 'pi-chat-director';
        if (director) {
          const call = callChild
            ? { toolName: 'call_agent', input: { agentId: 'default-1', instruction: 'Go' } }
            : { toolName: 'cue_user', input: { prompt: 'Your turn?' } };
          callChild = !callChild;
          yield { type: 'tool-call', toolCallId: randomUUID(), ...call };
        } else yield { type: 'text-delta', text: 'Hello learners' };
        yield {
          type: 'finish',
          finishReason: director ? 'tool-calls' : 'stop',
          totalUsage: { inputTokens: 0, outputTokens: 0 },
        };
      })(),
      usage: new Promise(() => {}),
    }));
  });
  afterEach(async () => {
    gate.resolve();
    await host.close();
    vi.restoreAllMocks();
  });

  it('admits just one competing first turn, replays its receipt and refuses to cut it off at capacity', async () => {
    const inputs = [start(), start()];
    const attempts = await Promise.allSettled(inputs.map(submit));
    const winner = attempts.findIndex((a) => a.status === 'fulfilled');
    const accepted = attempts[winner];
    if (accepted?.status !== 'fulfilled') throw Error('Expected one accepted turn');
    expect(attempts[1 - winner]).toMatchObject({
      status: 'rejected',
      reason: expect.any(ClassroomCapacityError),
    });
    const { id } = accepted.value;
    await expect.poll(() => stream.mock.calls.length).toBe(1);
    expect(await submit(inputs[winner])).toEqual({ ...accepted.value, duplicate: true });
    const before = await inspect(id);
    const next = {
      instanceId: id,
      control: {
        type: 'replace' as const,
        controllerId: 'page',
        commandId: randomUUID(),
        turnSeq: 0,
        controlSeq: 0,
        position: null,
        question: 'Next?',
        selection: inputs[winner].start.selection,
      },
    };
    await expect(submit(next)).rejects.toThrow(ClassroomCapacityError);
    expect(await inspect(id)).toMatchObject({
      status: 'running',
      executionId: before.executionId,
      controlSeq: 0,
      position: null,
    });
    expect(stream).toHaveBeenCalledTimes(1);
    gate.resolve();
    await generated(id);
    expect(await submit(next)).toMatchObject({ id, duplicate: false });
    await generated(id);
  });

  const control = async (instanceId: string, type: 'stop' | 'leave' | 'replace') => {
    const { turnSeq, controlSeq } = await inspect(instanceId);
    const base = {
      turnSeq,
      controlSeq,
      controllerId: 'page',
      commandId: randomUUID(),
      position: null,
    };
    return {
      instanceId,
      control:
        type === 'replace'
          ? { ...base, type, question: 'Next?', selection: start().start.selection }
          : { ...base, type },
    };
  };
  const running = async (id: string, n: number): Promise<AbortSignal> => {
    await expect.poll(() => stream.mock.calls.length).toBe(n);
    // Wait for the initial lifecycle batch to commit. An in-flight append
    // would detect the stop even without local cancellation.
    const { executionId } = await inspect(id);
    await expect
      .poll(
        async () =>
          (
            await db.query(
              "SELECT 1 FROM runtime_records WHERE data->'payload'->>'executionId'=$1 AND data->'payload'->>'type'='output' LIMIT 1",
              [executionId],
            )
          ).rowCount,
        { timeout: 3000 },
      )
      .toBe(1);
    return stream.mock.calls[n - 1][0].abortSignal;
  };

  it.each(['stop', 'leave'] as const)(
    'releases a silent local execution on %s before the heartbeat',
    async (type) => {
      const warn = vi.spyOn(console, 'warn');
      const { id } = await submit(start());
      const signal = await running(id, 1);
      const command = await control(id, type);
      await submit(command);
      expect((await inspect(id)).status).toBe('stopped');
      await expect.poll(() => signal.aborted, { timeout: 2000 }).toBe(true);
      const next = start('B');
      const b = await vi.waitFor(() => submit(next), { timeout: 2000 });
      const live = await running(b.id, 2);
      expect((await submit(command)).duplicate).toBe(true);
      expect(live.aborted).toBe(false);
      expect((await inspect(b.id)).status).toBe('running');
      expect(warn.mock.calls.flat().join(' ')).not.toContain('NativeClassroomHost');
    },
  );

  it('cancels only the replaced execution after commit and permits a second replacement', async () => {
    await host.close();
    host = createClassroomHost(2, 500);
    const { id } = await submit(start());
    const a = await running(id, 1);
    const next = await control(id, 'replace');
    const bad = { ...next, control: { ...next.control, question: 'x'.repeat(65536) } };
    await expect(submit(bad)).rejects.toThrow('Native record too large');
    expect(a.aborted).toBe(false);
    await submit(next);
    const b = await running(id, 2);
    await expect.poll(() => a.aborted, { timeout: 2000 }).toBe(true);
    const third = await control(id, 'replace');
    await vi.waitFor(() => submit(third), { timeout: 2000 });
    const c = await running(id, 3);
    expect((await submit(next)).duplicate).toBe(true);
    expect(b.aborted).toBe(true);
    expect(c.aborted).toBe(false);
    expect((await inspect(id)).status).toBe('running');
  });

  it.each([
    [401, 'AI_APICallError'],
    [429, 'AI_APICallError'],
    [undefined, 'TypeError'],
  ] as const)('logs only safe Director diagnostics for %s (%s)', async (statusCode, errorClass) => {
    const warn = vi.spyOn(console, 'warn');
    stream.mockImplementationOnce(() => {
      if (statusCode === undefined) throw new TypeError('PRIVATE_network');
      const failure = new APICallError({
        message: 'PRIVATE_message',
        url: 'https://provider.invalid/private',
        requestBodyValues: { prompt: 'PRIVATE_request' },
        statusCode,
      });
      if (statusCode === 429)
        throw new RetryError({
          message: 'PRIVATE_retry',
          reason: 'maxRetriesExceeded',
          errors: [new TypeError('PRIVATE_first'), failure],
        });
      throw failure;
    });
    const { id } = await submit(start());
    const { executionId } = await inspect(id);
    const line = () => warn.mock.calls.flat().find((entry) => String(entry).includes(executionId));
    await expect.poll(line, { timeout: 3000 }).toContain('NativeClassroomHost');
    expect(line()).toContain(JSON.stringify({ executionId, errorClass, httpStatus: statusCode }));
    expect(line()).not.toMatch(/PRIVATE_|provider\.invalid|requestBodyValues|\bat .*:\d+:\d+/);
    expect((await inspect(id)).status).toBe('interrupted');
  });

  it.each(['Error', 'DocumentNotFoundError'])(
    'logs the execution and safe class for %s',
    async (errorClass) => {
      const warn = vi.spyOn(console, 'warn');
      if (errorClass === 'Error') {
        stream.mockImplementationOnce(() => {
          throw Object.assign(new Error('PRIVATE_message'), { name: 'PRIVATE_name' });
        });
      }
      const { id } = await submit(start());
      const { executionId } = await inspect(id);
      if (errorClass === 'DocumentNotFoundError') {
        await running(id, 1);
        list.mockResolvedValue([]);
        gate.resolve();
      }
      const line = () =>
        warn.mock.calls.flat().find((entry) => String(entry).includes(executionId));
      await expect.poll(line, { timeout: 3000 }).toContain('NativeClassroomHost');
      expect(line()).toContain(JSON.stringify({ executionId, errorClass }));
      expect(line()).not.toContain('PRIVATE_');
      expect((await inspect(id)).status).toBe('interrupted');
    },
  );

  it('frees the slot on rollback and after a durable but undelivered command', async () => {
    const command = start();
    // The size check runs after reservation, inside the command transaction.
    await expect(submit(start('x'.repeat(65536), command.start.commandId))).rejects.toThrow(
      'Native record too large',
    );
    const failure = new Error('Library unavailable after commit');
    list.mockImplementation(async () => {
      if (await committed(command.start.commandId)) throw failure;
      return [stageId];
    });
    await expect(submit(command)).rejects.toThrow(failure);
    list.mockResolvedValue([stageId]);
    const replay = await submit(command);
    expect(replay.duplicate).toBe(true);
    expect((await inspect(replay.id)).status).toBe('interrupted');
    expect(stream).not.toHaveBeenCalled();
    gate.resolve();
    await generated((await submit(start())).id);
  });

  it('starts concurrent retries only once and interrupts silent work on close', async () => {
    const command = start();
    const receipts = await Promise.all([submit(command), submit(command)]);
    const { id } = receipts[0];
    expect(receipts).toContainEqual({ id, seq: 1, duplicate: false });
    expect(receipts).toContainEqual({ id, seq: 1, duplicate: true });
    await expect.poll(() => stream.mock.calls.length).toBe(1);
    await Promise.all([host.close(), host.close()]);
    expect((await inspect(id)).status).toBe('interrupted');
    await expect(submit(start())).rejects.toMatchObject({ name: 'AbortError' });
  });

  // Stall just the lookup after the command becomes visible from another
  // connection. Further requests can still reach the library.
  function stallDelivery(timeoutMs = 15000) {
    const command = start();
    const authorization = vi.spyOn(courses, 'authorizeCourseRead');
    const entered = Promise.withResolvers<{
      id: string;
      late: ReturnType<typeof courses.authorizeCourseRead>;
    }>();
    const release = Promise.withResolvers<void>();
    list.mockImplementation(async () => {
      const id = await committed(command.start.commandId);
      if (id) {
        list.mockResolvedValue([stageId]);
        const late = authorization.mock.results.at(-1);
        if (late?.type !== 'return') throw Error('Expected the pending access check');
        entered.resolve({ id, late: late.value });
        await release.promise;
      }
      return [stageId];
    });
    const result = host.submit(provider, principal, command, { workspaceId: null, timeoutMs });
    const blocked = Promise.race([
      entered.promise,
      result.then(() => {
        throw Error('Expected a stalled delivery');
      }),
    ]);
    return { command, result, blocked, release: release.resolve };
  }

  it('releases capacity on timeout while the committed turn still awaits the library', async () => {
    const { command, result, blocked, release } = stallDelivery(1500);
    try {
      const { id, late } = await blocked;
      const outcome = result.catch((error: unknown) => error);
      const next = start('B');
      await expect(submit(next)).rejects.toThrow(ClassroomCapacityError);
      await expect
        .poll(async () => (await inspect(id)).status, { timeout: 4000 })
        .toBe('interrupted');
      expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      expect(await submit(command)).toEqual({ id, seq: 1, duplicate: true });
      expect(stream).not.toHaveBeenCalled();
      gate.resolve();
      const b = await submit(next);
      await generated(b.id);
      const calls = stream.mock.calls.length;
      release();
      await expect(late).resolves.toEqual({ owned: false });
      expect((await inspect(id)).status).toBe('interrupted');
      expect(stream).toHaveBeenCalledTimes(calls);
    } finally {
      release();
    }
  });

  it('bounds close during a stalled delivery and never launches the late execution', async () => {
    const { result, blocked, release } = stallDelivery();
    try {
      const { id, late } = await blocked;
      const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
      let closed = false;
      const closing = host.close().then(() => {
        closed = true;
      });
      await expect.poll(() => closed, { timeout: 2000 }).toBe(true);
      await closing;
      await rejected;
      release();
      await expect(late).resolves.toEqual({ owned: false });
      expect((await inspect(id)).status).toBe('interrupted');
    } finally {
      release();
    }
    expect(stream).not.toHaveBeenCalled();
  });
});
