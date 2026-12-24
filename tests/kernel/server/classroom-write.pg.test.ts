import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { A, B, control, owner, stream, useClassroomWrite } from './classroom-write-fixture';
import { framesUntil } from './_kernel';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { startClassroomTurn } from '@/lib/server/native-chat/admission';
import type { ClassroomChatStreamFrame as Frame } from '@/runtime/contract/generated/sdk';

describe.skipIf(!process.env.PG_CONTRACT_URL)('Native classroom commands over Runtime HTTP', () => {
  const app = useClassroomWrite('kernel_classroom_write');
  const snapshot = (id: string) => app.peer.getClassroomChatSnapshot({ id });
  const events = async (id: string) =>
    framesUntil<Frame>(
      await app.peer.streamClassroomChatEvents({ id }),
      (f) => f.type === 'caught_up',
    );
  async function generated(id: string) {
    await expect.poll(async () => (await snapshot(id)).status, { timeout: 7500 }).toBe('generated');
    return snapshot(id);
  }

  it('aligns all five receipts with replay and clips at the public display position', async () => {
    const { client, peer } = app;
    const { input, selection } = await app.course();
    const start = await client.startClassroomChat(input());
    const { id } = start.resource;
    expect(start).toMatchObject({ seq: 1, duplicate: false, resource: { type: 'classroom_chat' } });
    const first = await generated(id);
    expect(first).toMatchObject({ turnSeq: 1, controlSeq: 1, position: null, question: 'Q1' });
    const { seq, event, text } = first.fragments[0];
    expect(text).toBe('A🍎hidden');
    const position = { seq, event, offset: 3 };
    const progress = { id, idempotencyKey: randomUUID(), body: { ...control(first), position } };
    const shown = await client.progressClassroomChat(progress);
    expect(await snapshot(id)).toMatchObject({
      seq: shown.seq,
      turnSeq: 1,
      controlSeq: 1,
      position,
    });
    const resume = await peer.resumeClassroomChat({
      id,
      idempotencyKey: randomUUID(),
      body: control(first, B),
    });
    const moved = await snapshot(id);
    expect(moved).toMatchObject({
      turnSeq: 1,
      controlSeq: resume.seq,
      status: 'generated',
      fragments: first.fragments,
    });
    expect(await client.progressClassroomChat(progress)).toEqual({ ...shown, duplicate: true });
    const stop = (token: string) =>
      client.stopClassroomChat({
        id,
        idempotencyKey: randomUUID(),
        body: { ...control(moved, token), position },
      });
    await expect(stop(A)).rejects.toMatchObject({ status: 409 });
    const stopped = await stop(B);
    const clipped = await snapshot(id);
    expect(clipped).toMatchObject({
      status: 'stopped',
      controlSeq: stopped.seq,
      fragments: [{ text: 'A🍎' }],
    });
    const ask = await client.askClassroomChat({
      id,
      idempotencyKey: randomUUID(),
      body: { ...control(clipped), position, selection, question: 'Q2' },
    });
    const last = await generated(id);
    expect(last).toMatchObject({ turnSeq: ask.seq, controlSeq: ask.seq, question: 'Q2' });
    const frames = await events(id);
    for (const receipt of [start, shown, resume, stopped, ask]) {
      expect(frames).toContainEqual(
        expect.objectContaining({
          seq: receipt.seq,
          type: receipt === start || receipt === ask ? 'turn_started' : 'turn',
        }),
      );
    }
    expect(frames.at(-1)).toMatchObject({ type: 'caught_up', seq: last.seq });
    expect(frames.filter((f) => f.type === 'turn_started').at(-1)).toMatchObject({
      previousPosition: position,
    });
    expect(JSON.stringify(frames.filter((f) => 'seq' in f && f.seq < ask.seq))).not.toContain(
      'hidden',
    );
  });

  it('opens a discussion from the course action without a learner question', async () => {
    const { courseId, selection } = await app.course();
    const req = {
      idempotencyKey: randomUUID(),
      body: {
        courseId,
        controllerToken: A,
        kind: 'discussion' as const,
        selection: { ...selection, discussionActionId: 'd1' },
      },
    };
    const start = await app.peer.startClassroomChat(req);
    const { id } = start.resource;
    const opening = { kind: 'discussion', sceneId: selection.sceneId, discussionActionId: 'd1' };
    const result = await generated(id);
    expect(result).toMatchObject(opening);
    expect(result).not.toHaveProperty('question');
    expect((await events(id))[0]).toMatchObject({ ...opening, type: 'turn_started', seq: 1 });
    expect(JSON.stringify(stream.mock.calls[0][0])).toContain('TopicXY');
    expect(await app.client.startClassroomChat(req)).toEqual({ ...start, duplicate: true });
  });

  it('races two listeners on one key without transferring control to the retrying page', async () => {
    const { input } = await app.course();
    const key = randomUUID();
    const [a, b] = await Promise.all([
      app.client.startClassroomChat(input('Q', A, key)),
      app.peer.startClassroomChat(input('Q', B, key)),
    ]);
    const [winner, retry, loser] = a.duplicate ? ([b, a, A] as const) : ([a, b, B] as const);
    expect(winner.duplicate).toBe(false);
    expect(retry).toEqual({ ...winner, duplicate: true });
    const { id } = winner.resource;
    const result = await generated(id);
    expect(stream).toHaveBeenCalledTimes(3);
    await expect(
      app.peer.stopClassroomChat({
        id,
        idempotencyKey: randomUUID(),
        body: { ...control(result, loser), position: null },
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(app.client.startClassroomChat(input('changed', A, key))).rejects.toMatchObject({
      status: 409,
    });
  });

  it('recovers a discarded 202 on another page without replaying the answer or granting control', async () => {
    const { input } = await app.course();
    const { body, idempotencyKey } = input();
    const response = await app.kernel.fetch(owner, '/v1/classroom-chats', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(202);
    expect(response.bodyUsed).toBe(false);
    await response.body!.cancel();
    const retry = await app.peer.startClassroomChat(input(body.question, B, idempotencyKey));
    expect(retry).toMatchObject({ duplicate: true, seq: 1, idempotencyKey });
    const { id } = retry.resource;
    const result = await generated(id);
    expect(stream).toHaveBeenCalledTimes(3);
    const stop = (token: string) =>
      app.peer.stopClassroomChat({
        id,
        idempotencyKey: randomUUID(),
        body: { ...control(result, token), position: null },
      });
    await expect(stop(B)).rejects.toMatchObject({ status: 409 });
    await expect(stop(A)).resolves.toMatchObject({ duplicate: false });
  });

  it('keeps both slots through a reader disconnect and a refused replacement, then accepts the same key', async () => {
    const { input, selection } = await app.course();
    const { client } = app;
    const gate = Promise.withResolvers<void>();
    const hold = () => ({
      fullStream: (async function* () {
        await gate.promise;
      })(),
      usage: gate.promise,
    });
    stream.mockImplementationOnce(hold).mockImplementationOnce(hold);
    try {
      const first = input();
      const start = await client.startClassroomChat(first);
      const { id } = start.resource;
      await expect.poll(() => stream.mock.calls.length).toBe(1);
      await events(id);
      const second = await client.startClassroomChat(input('other'));
      await expect.poll(() => stream.mock.calls.length).toBe(2);
      const original = await snapshot(id);
      expect(original.status).toBe('running');
      expect(await client.startClassroomChat(first)).toEqual({ ...start, duplicate: true });
      const ask = {
        id,
        idempotencyKey: randomUUID(),
        body: { ...control(original), position: null, question: 'next', selection },
      };
      const full = await app.kernel.fetch(owner, `/v1/classroom-chats/${id}/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': ask.idempotencyKey },
        body: JSON.stringify(ask.body),
      });
      expect(full.status).toBe(429);
      expect(full.headers.get('retry-after')).toBe('2');
      expect(await full.json()).toMatchObject({ error: { code: 'ACTIVE_RUN_LIMIT' } });
      // The live writer may append a private record while the replacement is refused.
      const current = await snapshot(id);
      expect(current.seq).toBeGreaterThanOrEqual(original.seq);
      expect(current).toEqual({ ...original, seq: current.seq });
      const signal = (index: number): AbortSignal => stream.mock.calls[index][0].abortSignal;
      expect(signal(0).aborted).toBe(false);
      const other = await snapshot(second.resource.id);
      await client.stopClassroomChat({
        id: other.id,
        idempotencyKey: randomUUID(),
        body: { ...control(other), position: null },
      });
      await expect.poll(() => signal(1).aborted).toBe(true);
      const accepted = await vi.waitFor(() => client.askClassroomChat(ask), { timeout: 3000 });
      expect(accepted.duplicate).toBe(false);
      expect(await client.askClassroomChat(ask)).toEqual({ ...accepted, duplicate: true });
      expect(await generated(id)).toMatchObject({ question: 'next', turnSeq: accepted.seq });
      expect(signal(0).aborted).toBe(true);
    } finally {
      gate.resolve();
    }
  });

  it('recovers an expired writer once and runs only on explicit resume', async () => {
    const { input, courseId, selection } = await app.course();
    const first = input('LEASE-QUESTION');
    // Admit without launching a worker, as if the process disappeared after commit.
    const provider = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const { id } = await startClassroomTurn(
      provider,
      { ownerId: owner, kind: 'user', roles: new Set(), assurance: 'verified' },
      {
        stageId: courseId,
        commandId: first.idempotencyKey,
        question: first.body.question,
        controllerId: 'lost',
        selection,
      },
      1500,
    );
    await expect
      .poll(async () => (await snapshot(id)).status, { timeout: 5000 })
      .toBe('interrupted');
    expect(await app.client.startClassroomChat(first)).toMatchObject({
      duplicate: true,
      resource: { id },
      seq: 1,
    });
    const result = await snapshot(id);
    expect(result.seq).toBe(2);
    expect(stream).not.toHaveBeenCalled();
    const resume = { id, idempotencyKey: randomUUID(), body: control(result, B) };
    const accepted = await app.peer.resumeClassroomChat(resume);
    expect(accepted.seq).toBe(3);
    expect(await generated(id)).toMatchObject({ turnSeq: 1, controlSeq: accepted.seq });
    expect(await app.client.resumeClassroomChat(resume)).toEqual({ ...accepted, duplicate: true });
    for (const [params] of stream.mock.calls.slice(0, 2))
      expect(JSON.stringify(params)).toContain(first.body.question);
  });
});
