import { randomUUID } from 'node:crypto';
import { DocumentNotFoundError } from '@openmaic/storage';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
import { CommandKeyReusedError } from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import * as courses from '@/lib/server/courses/access';
import { APP_RUNTIME_PAYLOAD_VALIDATORS } from '@/lib/runtime/payload-validators';
import { controlClassroomTurn, startClassroomTurn } from '@/lib/server/native-chat/admission';
import * as publication from '@/lib/server/native-chat/publication-board';
import { publishWhiteboardEdit } from '@/lib/server/native-chat/publish-whiteboard';
import { inspectTurn } from '@/lib/server/native-chat/turn-control';
import {
  appendLocked,
  clock,
  interrupt,
  lockedTurn,
  transactionStore,
  TurnConflict,
  type Provider,
} from '@/lib/server/native-chat/turn-log';
import type { Selection } from '@/lib/server/native-chat/turn-material';
import { readWhiteboardFrame } from '@/lib/server/native-chat/whiteboard-frame';
import { applyWhiteboardRuntimeOperation } from '@/lib/whiteboard/runtime/fold';
import {
  createWhiteboardRuntimeService,
  whiteboardRuntimeSessionId,
} from '@/lib/whiteboard/runtime/store';
import type { WhiteboardRuntimePayloadV1 } from '@/lib/whiteboard/runtime/types';
import { sha256Canonical } from '@/lib/whiteboard/runtime/validate';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

const url = process.env.PG_CONTRACT_URL;
const schema = 'whiteboard_publication_' + randomUUID().replaceAll('-', '');
const author = 'user:author';
const principal = {
  ownerId: 'user:student',
  kind: 'user' as const,
  channel: 'web',
  roles: new Set<string>(),
  assurance: 'verified' as const,
};
const WAITING =
  'SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))';
const NOTHING = { receipts: 0, published: 0, boards: 0, lastSeq: null };

type Input = Parameters<typeof publishWhiteboardEdit>[2];
type Edit = { id: string; seq: number; event: number; payload: WhiteboardRuntimePayloadV1 };
type Publication = Awaited<ReturnType<typeof publishWhiteboardEdit>>;

const text = (value: string) => ({ type: 'text', messageId: randomUUID(), text: value, offset: 0 });
const editEvent = (payload: WhiteboardRuntimePayloadV1, stepSeq = 0, runId = randomUUID()) => ({
  type: 'whiteboard_edit',
  attempt: { runId, stepSeq, attemptSeq: 0, toolCallId: randomUUID(), toolName: 'wb_draw_text' },
  payload,
});

const added = (content: string): WhiteboardRuntimePayloadV1 => ({
  payloadVersion: 1,
  operationId: randomUUID(),
  operation: {
    kind: 'element_added',
    element: {
      id: 'el-' + content.toLowerCase(),
      type: 'text',
      left: 10,
      top: 20,
      width: 300,
      height: 40,
      rotate: 0,
      content: `<p>${content}</p>`,
      defaultFontName: 'Arial',
      defaultColor: '#333333',
    },
  },
});

describe.skipIf(!url)('Native whiteboard publication', () => {
  let admin: Pool, db: Pool, provider: Provider, stageId: string, selection: Selection;
  const scope = (instanceId: string) => ({ stageId, learnerKey: principal.ownerId, instanceId });
  const start = (leaseMs = 600000) =>
    startClassroomTurn(
      provider,
      principal,
      { stageId, commandId: randomUUID(), controllerId: 'page', question: 'Draw', selection },
      leaseMs,
    );
  const halt = (instanceId: string) =>
    provider.withTransaction(async (tx) => interrupt(tx, await lockedTurn(tx, scope(instanceId))));
  const board = () =>
    createWhiteboardRuntimeService({
      store: provider.runtimeStore,
      resolveLearnerKey: () => principal.ownerId,
    });
  const createBoard = async (id: string, now = new Date().toISOString()) => {
    await provider.runtimeStore.createSession({
      id,
      stageId,
      learnerKey: principal.ownerId,
      kind: 'whiteboard',
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    return id;
  };
  const records = async (instanceId: string) =>
    (
      await db.query<{ seq: number; payload: Record<string, unknown> }>(
        "SELECT seq::int, data->'payload' AS payload FROM runtime_records WHERE session_id=$1 ORDER BY seq",
        [NATIVE_CHAT_PREFIX + instanceId],
      )
    ).rows;
  const publications = async (instanceId: string) =>
    (await records(instanceId)).filter((r) => r.payload.type === 'whiteboard_published');
  const tally = async (instanceId: string, ...keys: string[]) => ({
    receipts: (
      await db.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM runtime_commands WHERE idempotency_key = ANY($1)',
        [keys],
      )
    ).rows[0].n,
    published: (await publications(instanceId)).length,
    boards: (await provider.runtimeStore.listSessions(stageId, principal.ownerId)).filter(
      (s) => s.kind === 'whiteboard',
    ).length,
    lastSeq: (await board().read(stageId)).lastSeq,
  });

  // A trusted WB1 output of the current execution, written as its writer would.
  const write = (instanceId: string, events: unknown[]) =>
    provider.withTransaction(async (tx) => {
      const turn = await lockedTurn(tx, scope(instanceId));
      const saved = await appendLocked(tx, turn, randomUUID(), {
        type: 'output',
        executionId: turn.state.executionId,
        events,
      });
      return saved.seq;
    });
  // The base opens the execution's first output. Each later edit lands in its own output.
  async function rehearse(instanceId: string, ...payloads: WhiteboardRuntimePayloadV1[]) {
    const runId = randomUUID();
    const now = await board().read(stageId);
    const base = {
      type: 'whiteboard_base',
      sessionId: now.sessionId,
      basePin: now.sessionId === null ? null : await publication.boardPrefix(db, now.sessionId),
      lastSeq: now.lastSeq,
      digest: await sha256Canonical(now.whiteboard),
    };
    const edits: Edit[] = [];
    for (const [stepSeq, payload] of payloads.entries()) {
      const events = [...(stepSeq ? [] : [base]), editEvent(payload, stepSeq, runId)];
      const seq = await write(instanceId, events);
      edits.push({ id: instanceId, seq, event: events.length - 1, payload });
    }
    return edits;
  }
  const control = async (id: string) => {
    const { controllerId, turnSeq, controlSeq } = await inspectTurn(provider, scope(id));
    return { commandId: randomUUID(), controllerId, turnSeq, controlSeq };
  };
  const request = async (edit: Edit, override: Partial<Input> = {}): Promise<Input> => ({
    stageId,
    instanceId: edit.id,
    ...(await control(edit.id)),
    seq: edit.seq,
    event: edit.event,
    ...override,
  });
  const send = (input: Input) => publishWhiteboardEdit(provider, principal, input);
  const publish = async (edit: Edit, override: Partial<Input> = {}) =>
    send(await request(edit, override));
  const submit = (id: string, command: Parameters<typeof controlClassroomTurn>[3]) =>
    controlClassroomTurn(provider, principal, id, command);
  const confirmation = async (
    { id, seq }: Publication,
    kind: 'displayed' | 'prepared' = 'displayed',
  ) => {
    const record = (await publications(id)).find((r) => r.seq + 1 === seq)!;
    return {
      ...(await control(id)),
      type: 'progress' as const,
      position: (await inspectTurn(provider, scope(id))).position,
      frame: { kind, publicationSeq: seq, digest: record.payload.digest as string },
    };
  };
  const externalEdit = (expectedLastSeq: number | null) =>
    board().append({ stageId, expectedLastSeq, payload: added('OUTSIDE') });

  beforeAll(async () => {
    vi.stubEnv('ASSET_S3_BUCKET', '');
    admin = new Pool({ connectionString: url });
    await admin.query('CREATE SCHEMA ' + schema);
    db = new Pool({ connectionString: url, options: '-c search_path=' + schema });
    provider = await getServerPersistenceProvider(schema, () => db);
  });
  afterAll(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    vi.unstubAllEnvs();
  });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    stageId = randomUUID();
    selection = { sceneId: stageId + '-scene', agents: [{ source: 'builtin', id: 'default-1' }] };
    await storeFor(db, author).saveDocument(courseDocument(stageId));
  });

  it('publishes only the next edit, against the base and then the previous publication', async () => {
    const { id } = await start();
    const { executionId } = await inspectTurn(provider, scope(id));
    const [a, b] = await rehearse(id, added('A'), added('B'));
    const key = randomUUID();
    await expect(publish(b, { commandId: key })).rejects.toThrow(TurnConflict);
    expect(await tally(id, key)).toEqual(NOTHING);

    const first = await publish(a);
    expect(first).toEqual({ id, seq: expect.any(Number), duplicate: false });
    const state = await board().read(stageId);
    const predicted = whiteboardRuntimeSessionId(stageId, principal.ownerId);
    expect(state).toEqual({
      sessionId: predicted,
      lastSeq: 0,
      whiteboard: await applyWhiteboardRuntimeOperation(predicted, null, a.payload.operation),
    });
    expect((await records(id)).find((r) => r.seq === first.seq - 1)?.payload).toMatchObject({
      type: 'whiteboard_published',
      executionId,
      operationId: a.payload.operationId,
      source: { seq: a.seq, event: a.event },
      sessionId: predicted,
      boardSeq: 0,
      digest: await sha256Canonical(state.whiteboard),
    });

    await expect(publish(b, { commandId: key })).rejects.toThrow(TurnConflict);
    await submit(id, await confirmation(first));
    // Another page draws after the first publication. B was rehearsed without it.
    const outside = await externalEdit(0);
    await expect(publish(b, { commandId: key })).rejects.toMatchObject({
      reason: 'board_base_changed',
    });
    expect(await board().read(stageId)).toEqual(outside.state);
    expect(await tally(id, key)).toEqual({ receipts: 0, published: 1, boards: 1, lastSeq: 1 });
  });

  it('gates text and publication across batches and within one batch, but allows a safe stop', async () => {
    const { id } = await start();
    const [a] = await rehearse(id, added('A'));
    const second = editEvent(added('B'));
    const seq = await write(id, [text('ABC'), second, text('D')]);
    const b = { id, seq, event: 1, payload: second.payload };
    const between = { seq, event: 0, offset: 3 };
    const after = { seq, event: 2, offset: 0 };
    const advance = async (position: typeof between) =>
      submit(id, { ...(await control(id)), type: 'progress', position });

    // B in the target batch must not hide A in the preceding batch.
    await expect(advance({ ...between, offset: 0 })).rejects.toThrow(TurnConflict);
    const first = await confirmation(await publish(a));
    await expect(advance(between)).rejects.toThrow(TurnConflict);
    await expect(submit(id, { ...first, position: between })).rejects.toThrow(TurnConflict);
    await submit(id, first);
    await advance({ ...between, offset: 0 });
    await advance({ ...between, offset: 2 });
    await expect(publish(b)).rejects.toThrow(TurnConflict);
    await advance(between);
    await expect(advance(after)).rejects.toThrow(TurnConflict);
    await publish(b);
    await expect(advance(after)).rejects.toThrow(TurnConflict);
    await expect(
      submit(id, {
        ...(await control(id)),
        type: 'replace',
        position: after,
        question: 'Next?',
        selection,
      }),
    ).rejects.toThrow(TurnConflict);
    await submit(id, { ...(await control(id)), type: 'stop', position: after });
    expect(await inspectTurn(provider, scope(id))).toMatchObject({
      status: 'stopped',
      position: between,
    });
    expect(await publications(id)).toHaveLength(2);
  });

  it('requires the controlling page and exact frame, replaying a lost confirmation only once', async () => {
    const { id } = await start();
    const [a, b] = await rehearse(id, added('A'), added('B'));
    const first = await publish(a);
    const stale = await confirmation(first, 'prepared');
    await submit(id, { ...(await control(id)), type: 'continue', controllerId: 'other' });
    await expect(submit(id, stale)).rejects.toThrow(TurnConflict);
    const ack = await confirmation(first);
    await expect(submit(id, { ...ack, controllerId: 'page' })).rejects.toThrow(TurnConflict);
    await expect(
      submit(id, { ...ack, frame: { ...ack.frame, publicationSeq: first.seq - 1 } }),
    ).rejects.toThrow(TurnConflict);
    const wrong = { ...ack, frame: { ...ack.frame, digest: await sha256Canonical(null) } };
    await expect(submit(id, wrong)).rejects.toThrow(TurnConflict);
    await expect(publish(b)).rejects.toThrow(TurnConflict);
    const receipt = await submit(id, ack);
    await expect(submit(id, wrong)).rejects.toThrow(CommandKeyReusedError);
    const next = await publish(b);
    expect(await submit(id, ack)).toMatchObject({ duplicate: true, seq: receipt.seq });
    const seq = await write(id, [text('Done')]);
    const progress = {
      ...(await control(id)),
      type: 'progress' as const,
      position: { seq, event: 0, offset: 4 },
    };
    await expect(submit(id, progress)).rejects.toThrow(TurnConflict);
    await submit(id, await confirmation(next));
    await submit(id, progress);
    expect((await inspectTurn(provider, scope(id))).position).toEqual(progress.position);
  });

  it('unlocks playback for a prepared frame without reporting it as displayed', async () => {
    const { id } = await start();
    const [a] = await rehearse(id, added('A'));
    const payload = added('B');
    const seq = await write(id, [text('Done'), editEvent(payload)]);
    const ack = await confirmation(await publish(a), 'prepared');
    const { frame } = ack;
    await expect(
      submit(id, { ...ack, frame: { ...frame, kind: 'closed' as never } }),
    ).rejects.toThrow(TurnConflict);
    await expect(
      submit(id, { ...ack, frame: { ...frame, digest: await sha256Canonical(null) } }),
    ).rejects.toThrow(TurnConflict);
    await submit(id, ack);
    await expect(submit(id, { ...ack, frame: { ...frame, kind: 'displayed' } })).rejects.toThrow(
      CommandKeyReusedError,
    );
    const position = { seq, event: 0, offset: 4 };
    await submit(id, { ...(await control(id)), type: 'progress', position });
    const next = await confirmation(await publish({ id, seq, event: 1, payload }));
    await submit(id, next);
    const progress = (await records(id)).filter((r) => r.payload.type === 'progress');
    expect(progress.map((r) => r.payload)).toMatchObject([
      { command: { frame } },
      { command: { position } },
      { command: { frame: next.frame } },
    ]);
  });

  it('carries a pending publication through interruption without reviving the unpublished tail', async () => {
    const { id } = await start();
    const [a, old] = await rehearse(id, added('A'), added('OLD'));
    const first = await publish(a);
    await halt(id);
    await submit(id, { ...(await control(id)), type: 'continue', controllerId: 'new' });
    const [fresh] = await rehearse(id, added('NEW'));
    await expect(publish(fresh)).rejects.toThrow(TurnConflict);
    await submit(id, await confirmation(first));
    await expect(publish(old)).rejects.toThrow(TurnConflict);
    await publish(fresh);
    expect((await publications(id)).map((r) => r.payload.operationId)).toEqual([
      a.payload.operationId,
      fresh.payload.operationId,
    ]);
  });

  it('reads the exact frame after an outside append and rejects a recreated board', async () => {
    const { id } = await start();
    const [a] = await rehearse(id, added('A'));
    const receipt = await publish(a);
    const { sessionId, whiteboard } = await board().read(stageId);
    const read = () =>
      readWhiteboardFrame(provider, principal, {
        stageId,
        instanceId: id,
        frameSeq: receipt.seq,
      });
    await externalEdit(0);
    const frame = await read();
    expect(frame.whiteboard).toEqual(whiteboard);
    expect(frame.digest).toBe(await sha256Canonical(whiteboard));
    // Replace the board after the read snapshot but before delivery.
    const authorize = courses.authorizeCourseRead;
    vi.spyOn(courses, 'authorizeCourseRead')
      .mockImplementationOnce(authorize)
      .mockImplementationOnce(async (...args) => {
        await provider.runtimeStore.deleteSession(sessionId!);
        const outside = await externalEdit(null);
        expect(outside.state).toMatchObject({ sessionId, lastSeq: 0 });
        return authorize(...args);
      });
    await expect(read()).rejects.toThrow(TurnConflict);
    await expect(submit(id, await confirmation(receipt))).rejects.toThrow(TurnConflict);
    await submit(id, { ...(await control(id)), type: 'stop', position: null });
    expect((await inspectTurn(provider, scope(id))).status).toBe('stopped');
  });

  it('refuses a second stroke on a recreated board even when the first frame looks identical', async () => {
    const { id } = await start();
    const [a, b] = await rehearse(id, added('A'), added('B'));
    await submit(id, await confirmation(await publish(a)));
    const original = await board().read(stageId);
    await provider.runtimeStore.deleteSession(original.sessionId!);
    const replacement = await board().append({
      stageId,
      expectedLastSeq: null,
      payload: added('A'),
    });
    expect(replacement.state).toEqual(original);
    await expect(publish(b)).rejects.toThrow(TurnConflict);
    expect(await board().read(stageId)).toEqual(original);
  });

  it.each(['stop', 'replace', 'continue'] as const)(
    'revokes an edit of the earlier execution after %s',
    async (action) => {
      const { id } = await start();
      const [old] = await rehearse(id, added('OLD'));
      const stale = await request(old);
      const control = {
        commandId: randomUUID(),
        controllerId: 'page',
        turnSeq: stale.turnSeq,
        controlSeq: stale.controlSeq,
      };
      if (action === 'stop')
        await controlClassroomTurn(provider, principal, id, {
          ...control,
          type: 'stop',
          position: null,
        });
      if (action === 'replace')
        await controlClassroomTurn(provider, principal, id, {
          ...control,
          type: 'replace',
          position: null,
          question: 'Next?',
          selection,
        });
      if (action === 'continue') {
        await halt(id);
        const { controlSeq } = await inspectTurn(provider, scope(id));
        await controlClassroomTurn(provider, principal, id, {
          ...control,
          type: 'continue',
          controlSeq,
        });
      }
      await expect(send(stale)).rejects.toThrow(TurnConflict);
      // Current control values pointing at the old execution's edit.
      await expect(publish(old, { commandId: stale.commandId })).rejects.toThrow(TurnConflict);
      expect(await tally(id, stale.commandId)).toEqual(NOTHING);
      if (action !== 'stop') {
        const [next] = await rehearse(id, added('NEW'));
        await publish(next);
        const drawn = JSON.stringify((await board().read(stageId)).whiteboard);
        expect(drawn).toContain('NEW');
        expect(drawn).not.toContain('OLD');
      }
    },
  );

  it('withholds a committed receipt on revocation and replays it only after access returns', async () => {
    const { id } = await start();
    const [a] = await rehearse(id, added('A'));
    const r = await request(a);
    const authorize = courses.authorizeCourseRead;
    const access = vi.spyOn(courses, 'authorizeCourseRead').mockImplementation(async (...args) => {
      if ((await publications(id)).length) {
        await db.query('UPDATE stage_meta SET deleted_at=now() WHERE stage_id=$1', [stageId]);
      }
      return authorize(...args);
    });
    await expect(send(r)).rejects.toThrow(DocumentNotFoundError);
    access.mockRestore();
    const [committed] = await publications(id);
    await expect(send(r)).rejects.toThrow(DocumentNotFoundError);
    await db.query('UPDATE stage_meta SET deleted_at=NULL WHERE stage_id=$1', [stageId]);
    expect(await send(r)).toEqual({ id, seq: committed.seq + 1, duplicate: true });
    expect(await tally(id, r.commandId)).toEqual({
      receipts: 1,
      published: 1,
      boards: 1,
      lastSeq: 0,
    });
  });

  it('rejects a passive page even with the current turn and control versions', async () => {
    const { id } = await start();
    const [edit] = await rehearse(id, added('A'));
    const input = await request(edit, { controllerId: 'passive' });
    await expect(send(input)).rejects.toThrow(TurnConflict);
    expect(await tally(id, input.commandId)).toEqual(NOTHING);
  });

  it('rejects a stale control version even when the same page takes control', async () => {
    const { id } = await start();
    const [edit] = await rehearse(id, added('A'));
    const stale = await request(edit);
    await controlClassroomTurn(provider, principal, id, {
      type: 'continue',
      commandId: randomUUID(),
      controllerId: stale.controllerId,
      turnSeq: stale.turnSeq,
      controlSeq: stale.controlSeq,
    });
    await expect(send(stale)).rejects.toThrow(TurnConflict);
    expect(await tally(id, stale.commandId)).toEqual(NOTHING);
  });

  it.each(['empty', 'drawn'])(
    'refuses a first stroke on a recreated %s board identical to the rehearsal base',
    async (kind) => {
      const sessionId = whiteboardRuntimeSessionId(stageId, principal.ownerId);
      const createdAt = new Date(0).toISOString();
      await createBoard(sessionId, createdAt);
      if (kind === 'drawn') await externalEdit(null);
      const original = await board().read(stageId);
      const { id } = await start();
      const [edit] = await rehearse(id, added('A'));

      const base = () =>
        readWhiteboardFrame(provider, principal, {
          stageId,
          instanceId: id,
          frameSeq: edit.seq + 1,
        });
      const expected = {
        kind: 'base',
        whiteboard: original.whiteboard,
        digest: await sha256Canonical(original.whiteboard),
      };
      expect(await base()).toEqual(expected);
      await board().append({ stageId, expectedLastSeq: original.lastSeq, payload: added('LATER') });
      expect(await base()).toEqual(expected);
      await provider.runtimeStore.deleteSession(sessionId);
      // Only the record prefix changes for a drawn board, only the creation time for an empty one.
      await createBoard(sessionId, kind === 'drawn' ? createdAt : undefined);
      if (kind === 'drawn') await externalEdit(null);
      expect(await board().read(stageId)).toEqual(original);
      await expect(base()).rejects.toThrow(TurnConflict);
      const r = await request(edit);
      await expect(send(r)).rejects.toMatchObject({ reason: 'board_base_changed' });
      expect(await tally(id, r.commandId)).toEqual({
        ...NOTHING,
        boards: 1,
        lastSeq: original.lastSeq,
      });
    },
  );

  it('rejects a different board recreated with the same ID and sequence before preparation', async () => {
    const original = await externalEdit(null);
    const { id } = await start();
    const [edit] = await rehearse(id, added('A'));
    await provider.runtimeStore.deleteSession(original.state.sessionId!);
    const recreated = await board().append({
      stageId,
      expectedLastSeq: null,
      payload: added('RECREATED'),
    });
    expect(recreated.state).toMatchObject({
      sessionId: original.state.sessionId,
      lastSeq: original.state.lastSeq,
    });
    await expect(publish(edit)).rejects.toThrow(TurnConflict);
    expect(await board().read(stageId)).toEqual(recreated.state);
  });

  it('reports a board deleted after preparation without recreating it or recording a receipt', async () => {
    const before = await externalEdit(null);
    const { id } = await start();
    const [edit] = await rehearse(id, added('A'));
    const r = await request(edit);
    const prepare = publication.prepareBoardEdit;
    vi.spyOn(publication, 'prepareBoardEdit').mockImplementationOnce(async (...args) => {
      const ready = await prepare(...args);
      expect(ready.id).toBe(before.state.sessionId);
      await provider.runtimeStore.deleteSession(ready.id);
      return ready;
    });
    await expect(send(r)).rejects.toMatchObject({ reason: 'board_base_changed' });
    expect(await tally(id, r.commandId)).toEqual(NOTHING);
  });

  it('detects a different board recreated with the same ID and sequence after preparation', async () => {
    const original = await externalEdit(null);
    const { id } = await start();
    const [a] = await rehearse(id, added('A'));
    const r = await request(a);
    let checks = 0;
    const authorize = courses.authorizeCourseRead;
    vi.spyOn(courses, 'authorizeCourseRead').mockImplementation(async (...args) => {
      if (++checks === 2) {
        await provider.runtimeStore.deleteSession(original.state.sessionId!);
        await board().append({ stageId, expectedLastSeq: null, payload: added('RECREATED') });
      }
      return authorize(...args);
    });
    await expect(send(r)).rejects.toThrow(TurnConflict);
    const actual = await board().read(stageId);
    expect(actual.sessionId).toBe(original.state.sessionId);
    expect(JSON.stringify(actual.whiteboard)).toContain('RECREATED');
    expect(await tally(id, r.commandId)).toEqual({ ...NOTHING, boards: 1, lastSeq: 0 });
  });

  it.each([true, false])(
    'recovers a concurrent publication despite a changed base (same key: %s)',
    async (sameKey) => {
      await externalEdit(null);
      const { id } = await start();
      const [edit] = await rehearse(id, added('A'));
      const original = await request(edit);
      const winner = sameKey ? original : await request(edit);
      // Commit after the first candidate lookup but before it reads the board.
      const prepare = publication.prepareBoardEdit;
      let committed: number | undefined;
      vi.spyOn(publication, 'prepareBoardEdit').mockImplementationOnce(async (...args) => {
        committed = (await send(winner)).seq;
        return prepare(...args);
      });
      const receipt = await send(original);
      expect(receipt).toEqual({ id, seq: committed, duplicate: sameKey });
      expect(await tally(id, original.commandId, winner.commandId)).toEqual({
        receipts: sameKey ? 1 : 2,
        published: 1,
        boards: 1,
        lastSeq: 1,
      });
    },
  );

  it('lands one publication for racing keys, a lost response and a new page', async () => {
    const { id } = await start();
    const [a, b] = await rehearse(id, added('A'), added('B'));
    const r = await request(a);
    const other = { ...r, commandId: randomUUID() };
    const results = await Promise.all([send(r), send(r), send(other)]);
    const { seq } = results[0];
    expect(results.map((x) => x.seq)).toEqual([seq, seq, seq]);
    expect(results.filter((x) => x.duplicate)).toHaveLength(1);
    expect(await tally(id, r.commandId, other.commandId)).toEqual({
      receipts: 2,
      published: 1,
      boards: 1,
      lastSeq: 0,
    });
    await expect(publish(b, { commandId: r.commandId })).rejects.toThrow(CommandKeyReusedError);
    await submit(id, await confirmation(results[0]));
    await publish(b);

    const { turnSeq, controlSeq } = await inspectTurn(provider, scope(id));
    await controlClassroomTurn(provider, principal, id, {
      type: 'continue',
      controllerId: 'other',
      commandId: randomUUID(),
      turnSeq,
      controlSeq,
    });
    expect(await send(r)).toEqual({ id, seq, duplicate: true });
    await expect(send({ ...r, commandId: randomUUID() })).rejects.toThrow(TurnConflict);
    expect(await publish(a)).toEqual({ id, seq, duplicate: false });
    expect(await tally(id, r.commandId, other.commandId)).toEqual({
      receipts: 2,
      published: 2,
      boards: 1,
      lastSeq: 1,
    });
  });

  it.each([
    ['board record', 'runtime_records', `CHECK (session_id NOT LIKE 'whiteboard:%')`],
    [
      'chat publication',
      'runtime_records',
      `CHECK (data->'payload'->>'type' IS DISTINCT FROM 'whiteboard_published')`,
    ],
    ['final receipt', 'runtime_commands', `CHECK (action <> 'publish_whiteboard' OR seq IS NULL)`],
  ])('rolls back every write when the %s fails, then the key retries', async (_, table, check) => {
    const { id } = await start();
    const [a] = await rehearse(id, added('A'));
    const r = await request(a);
    await db.query(`ALTER TABLE ${table} ADD CONSTRAINT wb2_fault ${check} NOT VALID`);
    try {
      await expect(send(r)).rejects.toMatchObject({ code: '23514', constraint: 'wb2_fault' });
    } finally {
      await db.query(`ALTER TABLE ${table} DROP CONSTRAINT wb2_fault`);
    }
    expect(await tally(id, r.commandId)).toEqual(NOTHING);
    expect(await send(r)).toEqual({ id, seq: expect.any(Number), duplicate: false });
    expect(await tally(id, r.commandId)).toEqual({
      receipts: 1,
      published: 1,
      boards: 1,
      lastSeq: 0,
    });
  });

  it('lets one of two chats racing on a missing board place the first stroke', async () => {
    const chats = [await start(), await start()];
    const requests: Input[] = [];
    for (const [i, { id }] of chats.entries()) {
      const [edit] = await rehearse(id, added('C' + i));
      requests.push(await request(edit));
    }
    // Both reads must observe a missing session. Let the two INSERTs race
    // on its unique key only after both requested their table write lock.
    const { settled } = await provider.withTransaction(async (tx) => {
      await tx.query('LOCK TABLE runtime_sessions IN SHARE MODE');
      const settled = Promise.allSettled(requests.map(send));
      const inserts =
        WAITING +
        " AND relation='runtime_sessions'::regclass AND mode='RowExclusiveLock' AND NOT granted";
      await expect.poll(async () => (await tx.query<{ n: number }>(inserts)).rows[0].n).toBe(2);
      return { settled };
    });
    const results = await settled;
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const lost = results.findIndex((x) => x.status === 'rejected');
    expect(results[lost]).toMatchObject({ reason: expect.any(TurnConflict) });
    expect(await tally(chats[lost].id, requests[lost].commandId)).toEqual({
      receipts: 0,
      published: 0,
      boards: 1,
      lastSeq: 0,
    });
  });

  it('accepts the predicted empty board but neither another board nor two', async () => {
    const { id } = await start();
    const [a] = await rehearse(id, added('A'));
    const r = await request(a);
    const other = await createBoard(randomUUID());
    await expect(send(r)).rejects.toThrow(TurnConflict);
    expect(await tally(id, r.commandId)).toEqual({ ...NOTHING, boards: 1 });

    const predicted = await createBoard(whiteboardRuntimeSessionId(stageId, principal.ownerId));
    await expect(send(r)).rejects.toThrow(TurnConflict);
    expect(await provider.runtimeStore.listRecords(other)).toEqual([]);
    expect(await provider.runtimeStore.listRecords(predicted)).toEqual([]);

    await provider.runtimeStore.deleteSession(other);
    expect(await tally(id, r.commandId)).toEqual({ ...NOTHING, boards: 1 });
    await send(r);
    expect(await board().read(stageId)).toEqual({
      sessionId: predicted,
      lastSeq: 0,
      whiteboard: await applyWhiteboardRuntimeOperation(predicted, null, a.payload.operation),
    });
    expect(await tally(id, r.commandId)).toEqual({
      receipts: 1,
      published: 1,
      boards: 1,
      lastSeq: 0,
    });
  });

  it('rechecks the board after waiting for a concurrent writer on the session row', async () => {
    const { id } = await start();
    const [a, b] = await rehearse(id, added('A'), added('B'));
    await submit(id, await confirmation(await publish(a)));
    const r = await request(b);
    const sessionId = whiteboardRuntimeSessionId(stageId, principal.ownerId);
    const payload = added('OUTSIDE');
    const { pending } = await provider.withTransaction(async (tx) => {
      await tx.query('SELECT id FROM runtime_sessions WHERE id=$1 FOR UPDATE', [sessionId]);
      const pending = send(r).catch((error: unknown) => error);
      await expect.poll(async () => (await tx.query<{ n: number }>(WAITING)).rows[0].n).toBe(1);
      await transactionStore(tx, APP_RUNTIME_PAYLOAD_VALIDATORS).appendRecord(
        { id: payload.operationId, sessionId, createdAt: new Date().toISOString(), payload },
        { expectedLastSeq: 0 },
      );
      return { pending };
    });
    expect(await pending).toMatchObject({ reason: 'board_base_changed' });
    expect(await provider.runtimeStore.listRecords(sessionId)).toMatchObject([
      { payload: a.payload },
      { payload },
    ]);
    expect(await tally(id, r.commandId)).toEqual({
      receipts: 0,
      published: 1,
      boards: 1,
      lastSeq: 1,
    });
  });

  it('rolls back a stroke if the writer lease expires waiting for the board', async () => {
    const before = await externalEdit(null);
    const { id } = await start(2000);
    const [a] = await rehearse(id, added('A'));
    const r = await request(a);
    const { activeAt, leaseMs } = await inspectTurn(provider, scope(id));
    const { pending } = await provider.withTransaction(async (tx) => {
      await tx.query('SELECT id FROM runtime_sessions WHERE id=$1 FOR UPDATE', [
        before.state.sessionId,
      ]);
      const pending = send(r).catch((error: unknown) => error);
      await expect.poll(async () => (await tx.query<{ n: number }>(WAITING)).rows[0].n).toBe(1);
      await expect
        .poll(() => clock(tx), { timeout: 5000 })
        .toBeGreaterThanOrEqual(activeAt + leaseMs);
      return { pending };
    });
    const conflict = await pending;
    expect(conflict).toBeInstanceOf(TurnConflict);
    expect(conflict).not.toHaveProperty('reason');
    expect(await board().read(stageId)).toEqual(before.state);
    expect(await tally(id, r.commandId)).toEqual({ ...NOTHING, boards: 1, lastSeq: 0 });
  });

  it('decides on the control committed while it waited for the chat lock', async () => {
    const { id } = await start();
    const [a] = await rehearse(id, added('A'));
    const r = await request(a);
    const { pending } = await provider.withTransaction(async (tx) => {
      const turn = await lockedTurn(tx, scope(id));
      const pending = send(r).catch((error: unknown) => error);
      await expect.poll(async () => (await tx.query<{ n: number }>(WAITING)).rows[0].n).toBe(1);
      await interrupt(tx, turn);
      return { pending };
    });
    expect(await pending).toBeInstanceOf(TurnConflict);
    expect(await tally(id, r.commandId)).toEqual(NOTHING);
  });
});
