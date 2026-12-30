import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { A, B, control, owner, stream, useClassroomWrite } from './classroom-write-fixture';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';
import { framesUntil } from './_kernel';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { startClassroomTurn } from '@/lib/server/native-chat/admission';
import type { ClassroomChatStreamFrame as Frame } from '@/runtime/contract/generated/sdk';

describe.skipIf(!process.env.PG_CONTRACT_URL)('Native classroom commands over Runtime HTTP', () => {
  const app = useClassroomWrite('kernel_classroom_write');
  const snapshot = (id: string) => app.peer.getClassroomChatSnapshot({ id });
  const events = async (id: string, afterSeq = 0) =>
    framesUntil<Frame>(
      await app.peer.streamClassroomChatEvents({ id, afterSeq }),
      (f) => f.type === 'caught_up',
    );
  async function generated(id: string) {
    await expect.poll(async () => (await snapshot(id)).status, { timeout: 7500 }).toBe('generated');
    return snapshot(id);
  }

  const respond = (part?: object, finishReason = 'tool-calls') =>
    stream.mockImplementationOnce(() => ({
      fullStream: (async function* () {
        if (part) yield part;
        yield { type: 'finish', finishReason, totalUsage: { inputTokens: 0, outputTokens: 0 } };
      })(),
      usage: new Promise(() => {}),
    }));
  const tool = (toolName: string, input: object) =>
    respond({ type: 'tool-call', toolName, input, toolCallId: randomUUID() });

  it.each(['cue', 'close', 'empty', 'partial', 'automatic'] as const)(
    'recovers the %s outcome even when attaching just before completion',
    async (ending) => {
      const { input } = await app.course();
      const agentId = 'default-1';
      tool('call_agent', { agentId, instruction: 'Explain' });
      respond(
        ending === 'empty' ? undefined : { type: 'text-delta', text: 'Same answer' },
        ending === 'partial' ? 'length' : 'stop',
      );
      if (ending === 'close') tool('close_session', { endReason: 'back_to_lesson' });
      else if (ending === 'automatic') respond({ type: 'text-delta', text: 'Private' }, 'stop');
      else tool('cue_user', { prompt: 'Private', options: [' A ', 'A', '', 'B'] });

      const {
        resource: { id },
      } = await app.client.startClassroomChat(input());
      const turn = await generated(id);
      const expected =
        ending === 'close'
          ? { kind: 'soft_close', endReason: 'back_to_lesson' }
          : ending === 'empty'
            ? { kind: 'no_response' }
            : {
                kind: 'wait',
                fromAgentId: agentId,
                ...(ending === 'automatic' ? {} : { options: ['A', 'B'] }),
              };
      expect(turn.outcome).toEqual({
        ...expected,
        seq: turn.seq,
        event: expect.any(Number),
        teachingAgentFailedOrEmpty: ending === 'partial' || ending === 'empty',
      });
      const frames = await events(id, turn.seq - 1);
      expect(frames).toMatchObject([
        { type: 'turn', seq: turn.seq, fragments: [], outcome: turn.outcome },
        { type: 'caught_up', seq: turn.seq },
      ]);
      expect(await events(id, turn.seq)).toEqual([
        { type: 'caught_up', from: turn.seq, seq: turn.seq },
      ]);
      expect(JSON.stringify([turn, await events(id)])).not.toMatch(
        /Private|directorState|toolCallId/,
      );
    },
  );

  it.each(['enabled', 'disabled', 'unknown target'])(
    'projects only an authorized spotlight (%s)',
    async (mode) => {
      vi.stubEnv('OPENMAIC_ENABLE_PI_NATIVE_CHILD_SPOTLIGHT', String(mode !== 'disabled'));
      try {
        const { courseId, selection, input } = await app.course();
        const doc = courseDocument(courseId);
        Object.assign(doc.scenes[0].content.canvas, {
          elements: [
            {
              id: 'target',
              type: 'text',
              left: 10,
              top: 10,
              width: 200,
              height: 40,
              rotate: 0,
              content: '<p>Example</p>',
              defaultFontName: 'Arial',
              defaultColor: '#333333',
            },
          ],
        });
        await storeFor(app.kernel.pool, owner).saveDocument(doc);
        // Read the authorized slide before delegating. The child focuses it before speaking.
        tool('read_scene', { sceneId: selection.sceneId });
        tool('call_agent', { agentId: 'default-1', instruction: 'Explain' });
        tool('spotlight', {
          elementId: mode === 'unknown target' ? 'missing' : 'target',
          dimOpacity: 0.4,
        });
        respond({ type: 'text-delta', text: 'Look here' }, 'stop');
        tool('cue_user', {});
        const {
          resource: { id },
        } = await app.client.startClassroomChat(input());
        const turn = await generated(id);
        const spot = turn.actions?.find((a) => a.kind === 'spotlight');
        if (mode !== 'enabled') {
          expect(spot).toBeUndefined();
          expect(JSON.stringify(await events(id))).not.toContain('spotlight');
          return;
        }
        expect(spot).toEqual({
          seq: expect.any(Number),
          event: expect.any(Number),
          kind: 'spotlight',
          sceneId: selection.sceneId,
          elementId: 'target',
          dimOpacity: 0.4,
        });
        expect(spot!.seq).toBeLessThan(turn.fragments[0].seq);
        expect((await events(id, spot!.seq - 1))[0]).toMatchObject({
          actions: [spot],
          fragments: [],
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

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
    expect(moved.outcome).toEqual(first.outcome);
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
    expect(clipped).not.toHaveProperty('outcome');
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
    expect(result.outcome).toMatchObject({ kind: 'wait', fromAgentId: 'default-1' });
    expect((await events(id)).at(-2)).toMatchObject({ outcome: result.outcome });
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

  it('runs three answers after a reader disconnect and replaces only the requested turn', async () => {
    const { input, selection } = await app.course();
    const { client } = app;
    const gate = Promise.withResolvers<void>();
    const hold = () => ({
      fullStream: (async function* () {
        await gate.promise;
      })(),
      usage: gate.promise,
    });
    stream.mockImplementationOnce(hold).mockImplementationOnce(hold).mockImplementationOnce(hold);
    try {
      const first = input();
      const start = await client.startClassroomChat(first);
      const { id } = start.resource;
      await expect.poll(() => stream.mock.calls.length).toBe(1);
      await events(id);
      const second = await client.startClassroomChat(input('other'));
      await expect.poll(() => stream.mock.calls.length).toBe(2);
      const third = await client.startClassroomChat(input('third'));
      await expect.poll(() => stream.mock.calls.length).toBe(3);
      const signal = (index: number): AbortSignal => stream.mock.calls[index][0].abortSignal;
      for (const i of [0, 1, 2]) expect(signal(i).aborted).toBe(false);
      const original = await snapshot(id);
      expect(original.status).toBe('running');
      expect(await client.startClassroomChat(first)).toEqual({ ...start, duplicate: true });
      const ask = {
        id,
        idempotencyKey: randomUUID(),
        body: { ...control(original), position: null, question: 'next', selection },
      };
      const accepted = await client.askClassroomChat(ask);
      expect(accepted.duplicate).toBe(false);
      expect(await client.askClassroomChat(ask)).toEqual({ ...accepted, duplicate: true });
      expect(await generated(id)).toMatchObject({ question: 'next', turnSeq: accepted.seq });
      expect(signal(0).aborted).toBe(true);
      for (const [i, receipt] of [second, third].entries()) {
        const other = await snapshot(receipt.resource.id);
        expect(other.status).toBe('running');
        expect(signal(i + 1).aborted).toBe(false);
        await client.stopClassroomChat({
          id: other.id,
          idempotencyKey: randomUUID(),
          body: { ...control(other), position: null },
        });
        await expect.poll(() => signal(i + 1).aborted).toBe(true);
      }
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
