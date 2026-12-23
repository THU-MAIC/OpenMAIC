import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { readNativeChatPage } from '@/lib/persistence/native-chat-log';
import * as ownerTransactions from '@/lib/persistence/owner-transaction';
import { CommandKeyReusedError } from '@/lib/persistence/runtime-commands';
import { claimOwner } from '@/lib/persistence/owner-claims';
import {
  getServerPersistenceProvider,
  type ServerPersistenceProvider,
} from '@/lib/persistence/server-provider';
import { acceptFirstTurn } from '@/lib/server/native-chat/first-turn';
import { controlTurn, inspectTurn, superviseTurn } from '@/lib/server/native-chat/turn-control';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

const contractUrl = process.env.PG_CONTRACT_URL;
const schema = 'turn_control_' + randomUUID().replaceAll('-', '');
const author = 'user:author';
const BLOCKED =
  'SELECT 1 FROM pg_locks WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1';

type Command = Parameters<typeof controlTurn>[2];
const signal = () => new AbortController().signal;
const base = { turnSeq: 0, controlSeq: 0, controllerId: 'A' };
const ctl = (o: object) => ({ commandId: randomUUID(), ...base, position: null, ...o }) as Command;
const handoff = (o: object = {}) =>
  ({ commandId: randomUUID(), ...base, controllerId: 'B', type: 'continue', ...o }) as Command;
const output = (text = 'hi') => ({
  id: randomUUID(),
  events: [
    { type: 'text' as const, messageId: 'm', offset: 0, text },
    { type: 'generated' as const, sessionClosed: false, teachingAgentFailedOrEmpty: false },
  ],
});

describe.skipIf(!contractUrl)('Native turn control on PostgreSQL', () => {
  let admin: Pool;
  let db: Pool;
  let provider: ServerPersistenceProvider;
  let command: Parameters<typeof acceptFirstTurn>[1];
  let scope: Parameters<typeof controlTurn>[1];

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
      controllerId: 'A',
    };
    await storeFor(db, author).saveDocument(courseDocument(command.stageId));
  });

  const control = (next: Command, at = scope) => controlTurn(provider, at, next);
  const inspect = (at = scope) => inspectTurn(provider, at);

  async function start(leaseMs?: number) {
    const first = await acceptFirstTurn(provider, command, leaseMs);
    if (first.duplicate) throw new Error('Expected fresh acceptance');
    scope = { stageId: command.stageId, learnerKey: command.learnerKey, instanceId: first.id };
    return first;
  }

  // Holds the first command's transactions open until PostgreSQL reports the second one waiting.
  const run = ownerTransactions.runOwnerTransaction;
  async function race<T>(first: Command, second: () => Promise<T>) {
    let observedWait = false;
    const ready = Promise.withResolvers<void>();
    const spy = vi
      .spyOn(ownerTransactions, 'runOwnerTransaction')
      .mockImplementationOnce((source, actor, body, options) =>
        run(
          source,
          actor,
          async (tx) => {
            const value = await body(tx);
            ready.resolve();
            await expect.poll(async () => (await tx.db.query(BLOCKED)).rows.length).toBe(1);
            observedWait = true;
            return value;
          },
          options,
        ),
      );
    try {
      const results = await Promise.allSettled([
        control(first).finally(() => ready.resolve()),
        ready.promise.then(second),
      ]);
      expect(observedWait).toBe(true);
      expect(results[0].status).toBe('fulfilled');
      return results;
    } finally {
      spy.mockRestore();
    }
  }

  it('inspects the committed stop after waiting for the session lock', async () => {
    await start();
    const [, read] = await race(ctl({ type: 'stop' }), () => inspect());
    expect(read).toMatchObject({
      status: 'fulfilled',
      value: { status: 'stopped', controlSeq: 1 },
    });
  });

  it.each([
    [
      'session learnerKey',
      `UPDATE runtime_sessions SET data = jsonb_set(data, '{learnerKey}', '"anon:other"') WHERE id = $1`,
    ],
    [
      'tail record seq',
      `UPDATE runtime_records SET data = jsonb_set(data, '{seq}', to_jsonb(seq + 1))
     WHERE session_id = $1 AND seq = 0`,
    ],
  ])('rejects a %s that disagrees with its SQL column', async (_, tamper) => {
    await start();
    await inspect();
    await db.query(tamper, ['native-conversation:' + scope.instanceId]);
    await expect(inspect()).rejects.toThrow(/Invalid Native chat (session|record)/);
  });

  it.each(['same', 'changed'])('races a replace with the %s intent on one key', async (mode) => {
    const first = await start();
    const replace = ctl({ type: 'replace', question: 'When?' });
    const other = mode === 'same' ? replace : ({ ...replace, question: 'Where?' } as Command);
    const settled = await race(replace, () => control(other));
    if (mode === 'changed') {
      const lost = settled[1];
      expect(lost.status === 'rejected' && lost.reason).toBeInstanceOf(CommandKeyReusedError);
    }
    const won = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const [fresh, duplicate] = won.sort((a, b) => +a.duplicate - +b.duplicate);
    expect(fresh.writer?.acceptedSeq).toBe(1);
    expect(duplicate).toEqual(
      mode === 'same' ? { id: scope.instanceId, seq: fresh.seq, duplicate: true } : undefined,
    );
    expect(await inspect()).toMatchObject({ turnSeq: fresh.seq - 1, controlSeq: fresh.seq - 1 });
    await expect(first.heartbeat()).resolves.toBe(false);
    await expect(first.append(output(), signal())).resolves.toEqual({ status: 'revoked' });
  });

  it.each([true, false])('serializes stop and handoff (stop first: %s)', async (stopFirst) => {
    await start();
    const commands = [ctl({ type: 'stop' }), handoff()];
    if (!stopFirst) commands.reverse();
    const settled = await race(commands[0], () => control(commands[1]));
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(settled[0].status).toBe('fulfilled');
    const state = stopFirst ? { status: 'stopped', controllerId: 'A' } : { controllerId: 'B' };
    expect(await inspect()).toMatchObject({ ...state, controlSeq: 1 });
    await expect(control({ ...commands[1], commandId: randomUUID() })).rejects.toThrow();
  });

  it('replays a lost replacement receipt on another page without transferring control', async () => {
    await start();
    const replace = ctl({ type: 'replace', question: 'When?' });
    const spy = vi
      .spyOn(ownerTransactions, 'runOwnerTransaction')
      .mockImplementationOnce(async (...args) => {
        await run(...args);
        throw new Error('lost acknowledgement');
      });
    try {
      await expect(control(replace)).rejects.toThrow('lost acknowledgement');
    } finally {
      spy.mockRestore();
    }
    const other = { ...replace, controllerId: 'B' };
    const retry = await control(other);
    expect(retry).toEqual({ id: scope.instanceId, seq: 2, duplicate: true });
    const current = { turnSeq: retry.seq - 1, controlSeq: retry.seq - 1 };
    expect(await inspect()).toMatchObject({ ...current, controllerId: 'A' });
    await expect(control(ctl({ ...current, type: 'stop', controllerId: 'B' }))).rejects.toThrow(
      'Native turn unavailable',
    );
    await control(ctl({ ...current, type: 'stop' }));
  });

  it('validates progress and stop cutoffs against generated UTF-16 text', async () => {
    const first = await start();
    const appended = await first.append(output('a😀b'), signal());
    expect(appended).toEqual({ status: 'committed', seq: 1 });
    const at = (offset: number, event = 0, seq = 1) => ({ seq, event, offset });
    for (const type of ['progress', 'stop'])
      for (const position of [at(2), at(5), at(0, 1), at(0, 0, 2)])
        await expect(control(ctl({ type, position }))).rejects.toThrow();
    await control(ctl({ type: 'progress', position: at(1) }));
    const progressed = { status: 'generated', turnSeq: 0, controlSeq: 0, position: at(1) };
    expect(await inspect()).toMatchObject(progressed);
    await expect(control(ctl({ type: 'stop', position: at(0) }))).rejects.toThrow();
    const stop = await control(ctl({ type: 'stop', position: at(3) }));
    const stopped = { status: 'stopped', turnSeq: 0, controlSeq: stop.seq - 1, position: at(3) };
    expect(await inspect()).toMatchObject(stopped);
  });

  it('interrupts once on claim and resumes only through an explicit continue', async () => {
    const first = await start();
    const account = { ...scope, learnerKey: 'user:alice' };
    await claimOwner(scope.learnerKey, account.learnerKey, { provider });
    const interrupted = await inspect(account);
    expect(interrupted).toMatchObject({ status: 'interrupted', controllerId: 'A' });
    expect(await inspect(account)).toEqual(interrupted);
    await expect(first.heartbeat()).resolves.toBe(false);
    await expect(first.append(output(), signal())).resolves.toEqual({ status: 'revoked' });
    await expect(control(ctl({ type: 'stop' }))).rejects.toThrow();
    const { turnSeq, controlSeq } = interrupted;
    const resume = handoff({ turnSeq, controlSeq });
    const resumed = await control(resume, account);
    expect(resumed.writer?.acceptedSeq).toBe(2);
    expect(await control({ ...resume, controllerId: 'A' }, account)).toEqual({
      id: scope.instanceId,
      seq: resumed.seq,
      duplicate: true,
    });
    const running = { status: 'running', controllerId: 'B', controlSeq: resumed.seq - 1 };
    expect(await inspect(account)).toMatchObject(running);
    const [session] = await provider.runtimeStore.listSessions(scope.stageId, account.learnerKey);
    const read = { ...account, sessionId: session.id, afterSeq: null, limit: 64 };
    const records = (await readNativeChatPage(db, read))!.records;
    const marks = records.filter((r) => (r.payload as { type?: string }).type === 'interrupted');
    expect(marks).toHaveLength(1);
  });

  it('freezes the old execution cutoff on resume but accepts new output', async () => {
    const first = await start();
    const text = { type: 'text' as const, messageId: 'm', offset: 0, text: 'ShownHidden' };
    await first.append({ id: randomUUID(), events: [text] }, signal());
    const position = { seq: 1, event: 0, offset: 5 };
    await control(ctl({ type: 'progress', position }));
    const account = { ...scope, learnerKey: 'user:resume' };
    await claimOwner(scope.learnerKey, account.learnerKey, { provider });
    const { controlSeq } = await inspect(account);
    const resumed = await control(handoff({ controlSeq }), account);
    const current = { controllerId: 'B', controlSeq: resumed.seq - 1 };
    const replace = ctl({
      ...current,
      type: 'replace',
      question: 'Next?',
      position: { ...position, offset: 11 },
    });
    await expect(control(replace, account)).rejects.toThrow('Native turn unavailable');
    await expect(
      control(ctl({ ...current, type: 'progress', position: { ...position, offset: 6 } }), account),
    ).rejects.toThrow('Native turn unavailable');
    await control(ctl({ ...current, type: 'progress', position }), account);
    const fresh = await resumed.writer!.append(output(), signal());
    if (fresh.status !== 'committed') throw new Error('Expected resumed output');
    await control(ctl({ ...replace, position: { seq: fresh.seq, event: 0, offset: 2 } }), account);
  });

  it.each(['course', 'session', 'claimed session'])(
    'revokes writers and refuses retries on %s deletion',
    async (target) => {
      const first = await start();
      const replace = ctl({ type: 'replace', question: 'When?' });
      const writer = (await control(replace)).writer!;
      if (target === 'claimed session') {
        const learnerKey = 'user:' + randomUUID();
        await claimOwner(scope.learnerKey, learnerKey, { provider });
        scope = { ...scope, learnerKey };
        expect(await control(replace)).toMatchObject({ duplicate: true, id: scope.instanceId });
      }
      if (target === 'course') await storeFor(db, author).deleteDocument(scope.stageId);
      else {
        const [session] = await provider.runtimeStore.listSessions(scope.stageId, scope.learnerKey);
        await provider.runtimeStore.deleteSession(session.id);
        expect(
          (
            await db.query(
              'SELECT 1 FROM runtime_commands WHERE resource_id=$1 AND idempotency_key=$2',
              [scope.instanceId, replace.commandId],
            )
          ).rows,
        ).toHaveLength(1);
      }
      await expect(control(replace)).rejects.toThrow();
      await expect(writer.heartbeat()).resolves.toBe(false);
      for (const late of [writer, first])
        await expect(late.append(output(), signal())).resolves.toEqual({ status: 'revoked' });
    },
  );

  it('looks up receipts before reserving capacity and rolls back a refused replacement', async () => {
    const reserveGeneration = vi.fn(async () => {
      throw new Error('full');
    });
    const full = { ...provider, reserveGeneration };
    await expect(acceptFirstTurn(full, command)).rejects.toThrow('full');
    const writer = await start();
    await expect(acceptFirstTurn(full, command)).resolves.toMatchObject({ duplicate: true });
    const replace = ctl({ type: 'replace', question: 'Next?' });
    await expect(controlTurn(full, scope, replace)).rejects.toThrow('full');
    expect(await writer.heartbeat()).toBe(true);
    const receipt = await control(replace);
    expect(await controlTurn(full, scope, replace)).toEqual({
      id: scope.instanceId,
      duplicate: true,
      seq: receipt.seq,
    });
    expect(reserveGeneration).toHaveBeenCalledTimes(2);
  });

  it('does not cancel successful teardown when a heartbeat follows the final group', async () => {
    const first = await start(1500);
    const result = await superviseTurn(first, signal(), async (stop) => {
      const committed = await first.append(output(), stop);
      await new Promise((resolve) => setTimeout(resolve, 600));
      return committed;
    });
    expect(result.status).toBe('committed');
    expect((await inspect()).status).toBe('generated');
  });

  it('keeps execution through handoff and progress but rejects the old controller', async () => {
    const first = await start();
    const transfer = await control(handoff());
    expect(transfer.writer).toBeUndefined();
    await expect(control(ctl({ type: 'stop', controlSeq: transfer.seq - 1 }))).rejects.toThrow();
    expect(await first.heartbeat()).toBe(true);
    const { activeAt } = await inspect();
    const current = { controlSeq: transfer.seq - 1, controllerId: 'B' };
    await control(ctl({ ...current, type: 'progress' }));
    expect((await inspect()).activeAt).toBe(activeAt);
    const written = await first.append(output(), signal());
    if (written.status !== 'committed') throw new Error('Expected output after handoff');
    await control(
      ctl({ ...current, type: 'leave', position: { seq: written.seq, event: 0, offset: 2 } }),
    );
    expect((await inspect()).status).toBe('stopped');
  });

  it('uses the time after waiting for the lock and interrupts only once', async () => {
    const first = await start(400);
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM runtime_sessions WHERE stage_id=$1 FOR UPDATE', [
        command.stageId,
      ]);
      const beat = first.heartbeat();
      await expect.poll(async () => (await client.query(BLOCKED)).rows.length).toBe(1);
      await client.query('SELECT pg_sleep(0.45)');
      await client.query('COMMIT');
      expect(await beat).toBe(false);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await expect(control(handoff())).rejects.toThrow();
    const interrupted = await inspect();
    expect(interrupted).toMatchObject({ status: 'interrupted', controlSeq: 1 });
    const resumed = await control(handoff({ controlSeq: 1 }));
    expect(await resumed.writer!.append(output(), signal())).toEqual({
      status: 'committed',
      seq: 3,
    });
  });

  it.each(['interrupted', 'stopped'])(
    'requires the saved cutoff for a new page replacing the %s turn',
    async (status) => {
      const first = await start();
      const text = {
        type: 'text' as const,
        messageId: 'm',
        offset: 0,
        text: 'visible plus buffered',
      };
      expect(await first.append({ id: randomUUID(), events: [text] }, signal())).toMatchObject({
        status: 'committed',
        seq: 1,
      });
      const position = { seq: 1, event: 0, offset: 7 };
      await control(ctl({ type: 'progress', position }));
      const next = ctl({ type: 'replace', controllerId: 'B', question: 'Next?', position });
      await expect(control(next)).rejects.toThrow();
      if (status === 'stopped') await control(ctl({ type: 'stop', position }));
      const account = { ...scope, learnerKey: 'user:b' };
      await claimOwner(scope.learnerKey, account.learnerKey, { provider });
      const state = await inspect(account);
      expect(state.status).toBe(status);
      await expect(control(next, account)).rejects.toThrow();
      const current = { ...next, controlSeq: state.controlSeq };
      for (const offset of [6, 8]) {
        await expect(
          control({ ...current, position: { ...position, offset } } as Command, account),
        ).rejects.toThrow();
      }
      expect((await control(current, account)).writer).toBeDefined();
    },
  );

  it.each(['blocked', 'unsettled'])(
    'distinguishes delegation from the %s child tool',
    async (mode) => {
      const first = await start();
      const attempt = {
        stepKey: { runId: 'child', stepSeq: 0 },
        attemptSeq: 1,
        toolCallId: 't',
        toolName: 'other',
      };
      const events = [
        {
          ...attempt,
          stepKey: { runId: 'director', stepSeq: 0 },
          toolName: 'call_agent',
          type: 'tool_start' as const,
        },
        { ...attempt, type: 'tool_start' as const },
      ];
      const group = {
        id: randomUUID(),
        events:
          mode === 'blocked' ? [...events, { ...attempt, type: 'tool_blocked' as const }] : events,
      };
      expect(await first.append(group, signal())).toMatchObject({ status: 'committed' });
      const account = { ...scope, learnerKey: 'user:alice' };
      await claimOwner(scope.learnerKey, account.learnerKey, { provider });
      const { controlSeq } = await inspect(account);
      const resume = control(handoff({ controlSeq }), account);
      if (mode === 'blocked') expect((await resume).writer).toBeDefined();
      else {
        await expect(resume).rejects.toThrow();
        const next = ctl({ type: 'replace', controllerId: 'B', question: 'Next?', controlSeq });
        const fresh = await control(next, account);
        expect(fresh.writer).toBeDefined();
        expect(await control(next, account)).toEqual({
          id: scope.instanceId,
          seq: fresh.seq,
          duplicate: true,
        });
        expect(await inspect(account)).toMatchObject({ controllerId: 'B', turnSeq: fresh.seq - 1 });
        await expect(
          control(
            ctl({ type: 'stop', turnSeq: fresh.seq - 1, controlSeq: fresh.seq - 1 }),
            account,
          ),
        ).rejects.toThrow();
        expect(await first.append(output(), signal())).toEqual({ status: 'revoked' });
      }
    },
  );
  it.each([false, true])(
    'rolls back an expired stop and interrupts only its own execution (resumed: %s)',
    async (resume) => {
      const leaseMs = 100;
      await start(leaseMs);
      const expire = () => db.query('SELECT pg_sleep($1)', [(leaseMs + 10) / 1000]);
      const next = handoff({ controlSeq: 1 });
      const snapshot = async () => {
        const log = await db.query(
          `SELECT seq::int, data#>>'{payload,type}' AS type FROM runtime_records
           WHERE session_id=$1 ORDER BY seq`,
          ['native-conversation:' + scope.instanceId],
        );
        const keys = await db.query(
          `SELECT idempotency_key AS key, seq::int FROM runtime_commands
           WHERE owner_id=$1 ORDER BY seq`,
          [scope.learnerKey],
        );
        return { log: log.rows, keys: keys.rows };
      };
      const log = [{ seq: 0, type: 'accepted' }];
      const keys = [{ key: command.commandId, seq: 1 }];
      let rechecked = false;
      const delayed: ServerPersistenceProvider = {
        ...provider,
        withTransaction: (body) =>
          provider.withTransaction(async (tx) => {
            // Pin the recheck connection before it locks. Another connection can resume first.
            expect(await snapshot()).toEqual({ log, keys });
            if (resume) {
              expect(await inspect()).toMatchObject({ status: 'interrupted', controlSeq: 1 });
              expect((await control(next)).writer).toBeDefined();
              await expire();
            }
            const result = await body(tx);
            rechecked = true;
            return result;
          }),
      };
      await expire();
      await expect(controlTurn(delayed, scope, ctl({ type: 'stop' }))).rejects.toThrow(
        'Native turn unavailable',
      );
      expect(rechecked).toBe(true);
      log.push({ seq: 1, type: 'interrupted' });
      if (resume) {
        log.push({ seq: 2, type: 'continue' });
        keys.push({ key: next.commandId, seq: 3 });
      }
      // Inspect itself can write an interruption. Check committed rows first.
      expect(await snapshot()).toEqual({ log, keys });
      expect(await inspect()).toMatchObject({
        status: 'interrupted',
        turnSeq: 0,
        controlSeq: resume ? 3 : 1,
      });
    },
  );

  const commandRows = async (key: string) =>
    (
      await db.query(
        'SELECT action, resource_id AS id, seq::int FROM runtime_commands WHERE idempotency_key=$1',
        [key],
      )
    ).rows;
  const effects = async () =>
    (
      await db.query(
        `SELECT r.session_id, r.data#>>'{payload,type}' AS type FROM runtime_records r
           JOIN runtime_sessions s ON s.id = r.session_id
          WHERE s.stage_id = $1 AND r.data#>>'{payload,type}' <> 'accepted'
          ORDER BY r.session_id, r.seq`,
        [scope.stageId],
      )
    ).rows;

  it('lets one session win a key raced as stop across two sessions of the owner', async () => {
    const a = await start();
    const b = await acceptFirstTurn(provider, { ...command, commandId: randomUUID() });
    if (b.duplicate) throw new Error('Expected fresh acceptance');
    const other = { ...scope, instanceId: b.id };
    const stop = ctl({ type: 'stop' });
    const [won, lost] = await race(stop, () => control(stop, other));
    expect(won).toEqual({ status: 'fulfilled', value: { id: a.id, seq: 2, duplicate: false } });
    expect(lost.status === 'rejected' && lost.reason).toBeInstanceOf(CommandKeyReusedError);
    expect(await commandRows(stop.commandId)).toEqual([{ action: 'stop', id: a.id, seq: 2 }]);
    expect(await effects()).toEqual([{ session_id: expect.stringContaining(a.id), type: 'stop' }]);
    expect(await inspect()).toMatchObject({ status: 'stopped' });
    expect(await inspect(other)).toMatchObject({ status: 'running', controlSeq: 0 });
    await expect(a.heartbeat()).resolves.toBe(false);
    await expect(b.heartbeat()).resolves.toBe(true);
    await expect(control(stop)).resolves.toEqual({ id: a.id, seq: 2, duplicate: true });
    await expect(control(stop, other)).rejects.toThrow(CommandKeyReusedError);
  });

  it('distinguishes stop from leave racing on the same key and cutoff', async () => {
    const first = await start();
    const stop = ctl({ type: 'stop' });
    const leave = ctl({ type: 'leave', commandId: stop.commandId });
    const [, lost] = await race(stop, () => control(leave));
    expect(lost.status === 'rejected' && lost.reason).toBeInstanceOf(CommandKeyReusedError);
    expect(await commandRows(stop.commandId)).toEqual([{ action: 'stop', id: first.id, seq: 2 }]);
    expect((await effects()).map((r) => r.type)).toEqual(['stop']);
  });

  it('refuses a start key for later actions and an action key for a later start', async () => {
    const first = await start();
    const before = await inspect();
    for (const reused of [
      ctl({ type: 'stop', commandId: command.commandId }),
      ctl({ type: 'replace', question: 'When?', commandId: command.commandId }),
    ])
      await expect(control(reused)).rejects.toThrow(CommandKeyReusedError);
    expect(await inspect()).toEqual(before);
    expect(await effects()).toEqual([]);
    const replace = ctl({ type: 'replace', question: 'When?' });
    const fresh = await control(replace);
    await expect(
      acceptFirstTurn(provider, { ...command, commandId: replace.commandId }),
    ).rejects.toThrow(CommandKeyReusedError);
    const sessions = await db.query('SELECT 1 FROM runtime_sessions WHERE stage_id=$1', [
      scope.stageId,
    ]);
    expect(sessions.rows).toHaveLength(1);
    expect(await commandRows(command.commandId)).toEqual([
      { action: 'start', id: first.id, seq: 1 },
    ]);
    expect(await commandRows(replace.commandId)).toEqual([
      { action: 'replace', id: first.id, seq: fresh.seq },
    ]);
    expect((await effects()).map((r) => r.type)).toEqual(['replace']);
    await expect(first.heartbeat()).resolves.toBe(false);
    await expect(fresh.writer!.heartbeat()).resolves.toBe(true);
  });
  it('replays creation across pages without transferring control', async () => {
    const first = await start();
    expect(await acceptFirstTurn(provider, { ...command, controllerId: 'B' })).toEqual({
      id: first.id,
      duplicate: true,
      seq: 1,
    });
    expect(await inspect()).toMatchObject({ controllerId: 'A', controlSeq: 0 });
    await expect(control(ctl({ type: 'stop', controllerId: 'B' }))).rejects.toThrow(
      'Native turn unavailable',
    );
    expect(await control(ctl({ type: 'stop' }))).toMatchObject({ duplicate: false, seq: 2 });
  });
});
