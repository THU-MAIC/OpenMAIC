import { publishWhiteboardEdit } from '@/lib/server/native-chat/publish-whiteboard';
import { sha256Canonical } from '@/lib/whiteboard/runtime/validate';
import * as courses from '@/lib/server/courses/access';
import { DocumentNotFoundError } from '@openmaic/storage';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as log from '@/lib/persistence/native-chat-log';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { startAgentEventNotifyBus } from '@/lib/server/agent-runtime/event-notify-bus';
import { startClassroomTurn, controlClassroomTurn } from '@/lib/server/native-chat/admission';
import type { TurnEvent } from '@/lib/server/native-chat/events';
import type { TurnExecution } from '@/lib/server/native-chat/execute-turn';
import { inspectTurn } from '@/lib/server/native-chat/turn-control';
import type { Selection } from '@/lib/server/native-chat/turn-material';
import {
  readFrames,
  type ClassroomChatStreamFrame as Frame,
} from '@/runtime/contract/generated/sdk';
import {
  getClassroomChatSnapshot,
  streamClassroomChatEvents,
} from '@/runtime/handlers/classroom-chats';
import * as http from '@/runtime/server/http';
import * as sse from '@/runtime/server/sse';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';
import { bootKernel, type Kernel } from './_kernel';

const principal = {
  ownerId: 'user:reader',
  roles: new Set<string>(),
  kind: 'user' as const,
  assurance: 'verified' as const,
};
const first = 'default-1',
  second = 'default-2';
const open = (agentId = first) => ({
  type: 'agent_start' as const,
  data: { agentId, agentName: 'PRIVATE', messageId: agentId },
});
const say = (text: string, offset = 0, agentId = first) => ({
  type: 'text' as const,
  messageId: agentId,
  agentId,
  text,
  offset,
});
async function append(writer: Pick<TurnExecution, 'append'>, ...events: TurnEvent[]) {
  const result = await writer.append({ id: randomUUID(), events }, new AbortController().signal);
  if (result.status !== 'committed') throw Error(result.status);
  return result.seq;
}
const caught = (frame: Frame) => frame.type === 'caught_up';

// Unlike framesUntil, wait for the server to close the response.
async function throughEnd(response: Response) {
  const frames: Frame[] = [];
  for await (const frame of readFrames<Frame>(response)) frames.push(frame);
  return frames;
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('Native classroom reads over Runtime HTTP', () => {
  let kernel: Kernel;
  beforeAll(async () => {
    // Expose only the reads to this test listener.
    const { createRuntimeRequestListener } = http;
    vi.spyOn(http, 'createRuntimeRequestListener').mockImplementation((options, ...rest) =>
      createRuntimeRequestListener(
        {
          ...options,
          handlers: { ...options.handlers, getClassroomChatSnapshot, streamClassroomChatEvents },
        },
        ...rest,
      ),
    );
    kernel = await bootKernel('kernel_classroom_read');
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await kernel?.close();
  });

  async function start(
    discussion = false,
    leaseMs = 600000,
    author = principal.ownerId,
    stageId = randomUUID(),
  ) {
    const provider = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const document = courseDocument(stageId);
    const actions = [{ id: 'd', type: 'discussion' as const, topic: 'PRIVATE', agentId: first }];
    await storeFor(kernel.pool, author).saveDocument({
      ...document,
      scenes: [{ ...document.scenes[0], actions }],
    });
    const selection: Selection = {
      sceneId: document.scenes[0].id,
      agents: [first, second].map((id) => ({ source: 'builtin', id })),
    };
    const controllerId = 'PRIVATE';
    const input = {
      stageId,
      commandId: randomUUID(),
      controllerId,
      question: discussion ? '' : 'Q1',
      selection: discussion ? { ...selection, discussionActionId: 'd' } : selection,
    };
    const retry = () => startClassroomTurn(provider, principal, input, leaseMs);
    const writer = await retry();
    if (writer.duplicate || !writer.material) throw Error('Missing writer');
    const { id } = writer;
    const client = kernel.as(principal.ownerId);
    const stream = (afterSeq = 0) => client.streamClassroomChatEvents({ id, afterSeq });
    const snapshot = () => client.getClassroomChatSnapshot({ id });
    const control = async () => {
      const { turnSeq, controlSeq } = await inspectTurn(provider, {
        stageId,
        learnerKey: principal.ownerId,
        instanceId: id,
      });
      return { turnSeq, controlSeq, commandId: randomUUID(), controllerId };
    };
    return {
      writer,
      retry,
      stream,
      snapshot,
      control,
      selection,
      command: controlClassroomTurn.bind(null, provider, principal, id),
    };
  }

  it('ends a buffered shared-course stream on revocation and distinguishes an access check failure', async () => {
    const id = randomUUID();
    const authorize = courses.authorizeCourseRead;
    const access = vi.spyOn(courses, 'authorizeCourseRead').mockImplementation(authorize);
    const { sendSse } = sse;
    const paused = vi.spyOn(sse, 'sendSse').mockImplementationOnce((res, frames, signal) => {
      async function* revoke() {
        for await (const item of frames) {
          yield item;
          if (item.cursor !== 2) continue;
          access.mockRejectedValue(new DocumentNotFoundError(id, 'no such course'));
          vi.advanceTimersByTime(5000);
        }
      }
      return sendSse(res, revoke(), signal);
    });
    try {
      const { writer, snapshot, stream, command, control } = await start(
        false,
        600000,
        'user:teacher',
        id,
      );
      await append(writer, open(), say('A'));
      await append(writer, say('PRIVATE', 1));
      await command({ ...(await control()), type: 'continue' });
      access.mockClear();
      expect((await snapshot()).fragments).toHaveLength(2);
      expect(access).toHaveBeenCalledTimes(2);
      vi.useFakeTimers({ toFake: ['performance'] });
      access.mockClear();
      expect(await throughEnd(await stream())).toMatchObject([
        { type: 'turn_started' },
        { seq: 2, fragments: [{ text: 'A' }] },
      ]);
      // Opening covers the handoff scan too. Only the expired window checks again.
      expect(access).toHaveBeenCalledTimes(2);
      await expect(snapshot()).rejects.toMatchObject({ status: 404 });
      access.mockRejectedValue(new Error('PRIVATE access error'));
      await expect(snapshot()).rejects.toMatchObject({ status: 503 });
      await expect(stream()).rejects.toMatchObject({ status: 503 });
    } finally {
      vi.useRealTimers();
      access.mockRestore();
      paused.mockRestore();
    }
  });

  it('can reopen a chat on a linked course until the course is deleted', async () => {
    const stageId = randomUUID();
    const { writer, snapshot, stream } = await start(false, 600000, 'user:teacher', stageId);
    expect((await snapshot()).id).toBe(writer.id);
    await kernel.pool.query('UPDATE stage_meta SET deleted_at=now() WHERE stage_id=$1', [stageId]);
    await expect(snapshot()).rejects.toMatchObject({ status: 404 });
    await expect(stream()).rejects.toMatchObject({ status: 404 });
  });

  it('uses the receipt as the first public cursor and rejects a foreign or future read', async () => {
    const { writer, retry, stream, snapshot, command, control } = await start();
    const { id, seq } = writer;
    expect(seq).toBe(1);
    expect(await retry()).toMatchObject({ id, seq, duplicate: true });
    expect(await snapshot()).toMatchObject({ id, seq, turnSeq: seq, controlSeq: seq });
    const other = kernel.as('user:other');
    await expect(other.getClassroomChatSnapshot({ id })).rejects.toMatchObject({ status: 404 });
    await expect(other.streamClassroomChatEvents({ id })).rejects.toMatchObject({ status: 404 });
    await expect(stream(seq + 1)).rejects.toMatchObject({ status: 400 });
    await startAgentEventNotifyBus().connecting;
    const events = readFrames<Frame>(await stream());
    try {
      expect((await events.next()).value).toMatchObject({ type: 'turn_started', seq });
      expect((await events.next()).value).toMatchObject({ type: 'caught_up', seq });
      const then = performance.now();
      await command({ ...(await control()), type: 'stop', position: null });
      expect((await events.next()).value).toMatchObject({
        type: 'turn',
        phase: 'live',
        status: 'stopped',
        seq: seq + 1,
      });
      expect(performance.now() - then).toBeLessThan(4000);
      expect((await events.next()).done).toBe(true);
    } finally {
      await events.return();
    }
  });
  it('replays board coordinates and a trailing publication without exposing private drawing data', async () => {
    const stageId = randomUUID();
    const { writer, snapshot, stream, control } = await start(
      false,
      600000,
      principal.ownerId,
      stageId,
    );
    const operationId = randomUUID();
    const edit = await append(
      writer,
      {
        type: 'whiteboard_base',
        basePin: null,
        sessionId: null,
        lastSeq: null,
        digest: await sha256Canonical(null),
      },
      {
        type: 'whiteboard_edit',
        attempt: {
          runId: randomUUID(),
          stepSeq: 0,
          attemptSeq: 0,
          toolName: 'wb_draw_text',
          toolCallId: randomUUID(),
        },
        payload: {
          payloadVersion: 1,
          operationId,
          operation: {
            kind: 'element_added',
            element: {
              id: 'private-note',
              type: 'text',
              left: 10,
              top: 20,
              width: 300,
              height: 40,
              rotate: 0,
              content: '<p>PRIVATE_NOTE</p>',
              defaultFontName: 'Arial',
              defaultColor: '#333333',
            },
          },
        },
      },
    );
    await append(writer, open(), say('Visible'));
    await append(writer, {
      type: 'generated',
      sessionClosed: true,
      teachingAgentFailedOrEmpty: false,
    });
    const state = await snapshot();
    const base = { kind: 'whiteboard_base', seq: edit + 1, event: 0 };
    const action = { kind: 'whiteboard_edit', seq: edit + 1, event: 1 };
    expect(state.actions).toEqual([base, action]);
    expect(state).toMatchObject({
      status: 'generated',
      fragments: [{ text: 'Visible' }],
      position: null,
    });
    const frames = await throughEnd(await stream(1));
    expect(frames).toMatchObject([
      { type: 'turn', seq: edit + 1, fragments: [], actions: [base, action] },
      { type: 'turn', seq: edit + 2, fragments: [{ text: 'Visible' }] },
      { type: 'turn', status: 'generated', seq: edit + 3 },
      { type: 'caught_up', seq: state.seq },
    ]);
    const wire = JSON.stringify([state, frames]);
    expect(wire).not.toContain(operationId);
    expect(wire).not.toContain('PRIVATE_NOTE');

    // A trailing publication advances the log without acknowledging display.
    const provider = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const input = { ...(await control()), stageId, instanceId: writer.id, seq: edit, event: 1 };
    const receipt = await publishWhiteboardEdit(provider, principal, input);
    expect(receipt).toMatchObject({ seq: state.seq + 1, duplicate: false });
    expect(await publishWhiteboardEdit(provider, principal, input)).toEqual({
      ...receipt,
      duplicate: true,
    });
    const published = { ...action, publication: { publicationSeq: receipt.seq } };
    expect(await snapshot()).toEqual({ ...state, seq: receipt.seq, actions: [base, published] });
    expect(await throughEnd(await stream(state.seq))).toMatchObject([
      { type: 'turn', seq: receipt.seq, fragments: [], actions: [published] },
      { type: 'caught_up', from: state.seq, seq: receipt.seq },
    ]);
  });

  it('interrupts a silent writer once through the fallback poll', async () => {
    const { stream, snapshot } = await start(false, 1500);
    const frames = await throughEnd(await stream(1));
    expect(frames).toMatchObject([
      { type: 'caught_up', seq: 1 },
      { phase: 'live', seq: 2, status: 'interrupted' },
    ]);
    expect(await snapshot()).toMatchObject({ seq: 2, status: 'interrupted' });
  }, 20_000);
  it('refreshes a snapshot stopped during the scan and follows past a historical stop', async () => {
    const { writer, snapshot, stream, selection, command, control } = await start();
    const seq = await append(writer, open(), say('ACUT'));
    const position = { seq, event: 1, offset: 1 };
    const { readNativeChatPage } = log;
    const page = vi.spyOn(log, 'readNativeChatPage').mockImplementationOnce(async (db, input) => {
      const result = await readNativeChatPage(db, input);
      await command({ ...(await control()), type: 'stop', position });
      return result;
    });
    try {
      expect(await snapshot()).toMatchObject({
        seq: 3,
        status: 'stopped',
        fragments: [{ text: 'A' }],
      });
    } finally {
      page.mockRestore();
    }
    await command({
      ...(await control()),
      type: 'replace',
      position,
      selection,
      question: 'Again?',
    });
    await command({ ...(await control()), type: 'stop', position: null });
    expect(await throughEnd(await stream(2))).toMatchObject([
      { seq: 3, status: 'stopped' },
      { seq: 4, type: 'turn_started', question: 'Again?' },
      { seq: 5, status: 'stopped' },
      { type: 'caught_up', seq: 5, from: 2 },
    ]);
  });
  it('rechecks a stop committed during look-ahead over a control handoff', async () => {
    const { writer, stream, command, control } = await start();
    const seq = await append(writer, open(), say('ACUT'));
    await command({ ...(await control()), type: 'continue' });
    const { readNativeChatPage } = log;
    let stopped = false;
    const pages = vi.spyOn(log, 'readNativeChatPage').mockImplementation(async (db, input) => {
      const page = await readNativeChatPage(db, input);
      if (!stopped && input.afterSeq === seq && input.throughSeq === seq + 1) {
        stopped = true;
        await command({
          ...(await control()),
          type: 'stop',
          position: { seq, event: 1, offset: 1 },
        });
      }
      return page;
    });
    try {
      const frames = await throughEnd(await stream());
      expect(stopped).toBe(true);
      expect(frames[1]).toMatchObject({ fragments: [{ text: 'A' }] });
      expect(frames.at(-1)).toMatchObject({ phase: 'live', status: 'stopped' });
    } finally {
      pages.mockRestore();
    }
  });

  it.each([499, 500, 501, 1000])(
    'pins %i visible changes across private gaps and concurrent appends',
    async (count) => {
      const { writer, stream, snapshot } = await start();
      const visible = [1];
      await append(writer, open());
      for (let i = 0; i < count - 1; i++) {
        if (i % 61 === 0) expect(await writer.heartbeat()).toBe(true);
        visible.push(1 + (await append(writer, say('x', i))));
      }
      expect(await writer.heartbeat()).toBe(true);
      const tail = visible.at(-1)! + 1;
      const { readNativeChatPage } = log;
      let added = false;
      const pages = vi.spyOn(log, 'readNativeChatPage').mockImplementation(async (db, input) => {
        const page = await readNativeChatPage(db, input);
        if (!added && page && page.records.length > 1) {
          added = true;
          await append(writer, say('a', count - 1));
        }
        return page;
      });
      try {
        const seen: Frame[] = [];
        for await (const frame of readFrames<Frame>(await stream())) {
          seen.push(frame);
          if (frame.type === 'turn' && frame.phase === 'live') {
            if (frame.seq === tail + 2) break;
            expect(frame.seq).toEqual(tail + 1);
            pages.mockClear();
            await append(writer, say('b', count));
          }
        }
        expect(added).toBe(true);
        expect(seen.map((f) => ('phase' in f ? [f.phase, f.seq] : f))).toEqual([
          ...visible.map((seq) => ['backlog', seq]),
          { type: 'caught_up', from: 0, seq: tail },
          ['live', tail + 1],
          ['live', tail + 2],
        ]);
        const reads = pages.mock.calls.map(([, input]) => input.afterSeq);
        expect(reads).toContain(tail);
        expect(reads.every((seq) => seq !== null && seq >= tail - 1)).toBe(true);
        expect((await snapshot()).fragments.map((f) => f.text).join('')).toBe(
          'x'.repeat(count - 1) + 'ab',
        );
      } finally {
        pages.mockRestore();
      }
    },
    60000,
  );

  it('keeps unbound legacy actions private and does not invent a cue for older completions', async () => {
    const { writer, stream, snapshot } = await start();
    await append(
      writer,
      {
        type: 'action',
        data: {
          agentId: first,
          actionId: 'old',
          actionName: 'spotlight',
          params: { elementId: 'PRIVATE' },
        },
      },
      { type: 'cue_user', data: { prompt: 'PRIVATE' } },
      { type: 'generated', sessionClosed: false, teachingAgentFailedOrEmpty: false },
    );
    const state = await snapshot();
    expect(state.status).toBe('generated');
    expect(state.outcome).toBeUndefined();
    expect(state.actions).toBeUndefined();
    const frames = await throughEnd(await stream());
    expect(JSON.stringify(frames)).not.toMatch(/PRIVATE|spotlight|outcome/);
  });

  it('distinguishes normal completion from waiting even when the marker shares a text batch', async () => {
    const { writer, stream, snapshot } = await start();
    await append(writer, open(), say('Done'), {
      type: 'generated',
      sessionClosed: false,
      teachingAgentFailedOrEmpty: false,
      agentHadContent: true,
    });
    const outcome = { seq: 2, event: 2, kind: 'completed', teachingAgentFailedOrEmpty: false };
    expect((await snapshot()).outcome).toEqual(outcome);
    expect((await throughEnd(await stream(1)))[0]).toMatchObject({
      outcome,
      fragments: [{ text: 'Done' }],
    });
  });

  it('resumes a torn UTF-8 frame after the last complete SDK event', async () => {
    const { writer, stream } = await start();
    await append(writer, open(), say('🍎'));
    const body = (await stream()).body!.getReader();
    let bytes = Buffer.alloc(0);
    while (!bytes.includes('🍎')) {
      const part = await body.read();
      if (part.done) throw Error('Missing text');
      bytes = Buffer.concat([bytes, part.value]);
    }
    await body.cancel();
    const cut = bytes.indexOf('🍎') + 2;
    const complete: Frame[] = [];
    for await (const frame of readFrames<Frame>(new Response(bytes.subarray(0, cut))))
      complete.push(frame);
    expect(complete).toMatchObject([{ type: 'turn_started', seq: 1 }]);
    await append(writer, say('!', 2));
    await append(writer, {
      type: 'generated',
      sessionClosed: true,
      teachingAgentFailedOrEmpty: false,
    });
    const resumed = await throughEnd(await stream(1));
    expect(resumed).toMatchObject([
      { seq: 2, fragments: [{ text: '🍎' }] },
      { seq: 3, fragments: [{ text: '!' }] },
      { seq: 4, status: 'generated', fragments: [] },
      { type: 'caught_up', from: 1, seq: 4 },
    ]);
  });
  it('clips each execution and turn independently, including a stop during backpressure', async () => {
    const { writer, stream, snapshot, control, selection, command } = await start(true);
    const position = (seq: number, offset = 1) => ({ seq, event: 1, offset });
    await append(writer, open(), say('A'));
    const apple = await append(writer, open(second), say('🍎CUT', 0, second));
    await command({ ...(await control()), type: 'progress', position: position(apple, 2) });
    await writer.interruptIfCurrent();
    const resumed = await command({ ...(await control()), type: 'continue' });
    const b = await append(resumed.writer!, open(second), say('BCUT', 0, second));
    const next = await command({
      ...(await control()),
      type: 'replace',
      question: 'Q2',
      selection,
      position: position(b),
    });
    const c = await append(next.writer!, open(), say('CCUT'));
    const last = await command({
      ...(await control()),
      type: 'replace',
      question: 'Q3',
      selection,
      position: position(c),
    });
    const firstBuffered = await append(last.writer!, open(), say('OK'));
    const d = await append(last.writer!, open(second), say('DCUT', 0, second));
    const controllerId = 'other-page';
    await command({ ...(await control()), type: 'continue', controllerId });
    expect(await snapshot()).toMatchObject({
      question: 'Q3',
      fragments: [{ text: 'OK' }, { text: 'DCUT' }],
    });
    // A handoff by itself keeps both buffered fragments. Pause the HTTP
    // writer between them: the later stop must invalidate that decision.
    const { sendSse } = sse;
    const slow = vi.spyOn(sse, 'sendSse').mockImplementationOnce((res, frames, signal) => {
      async function* paused() {
        for await (const item of frames) {
          yield item;
          if (item.cursor === firstBuffered + 1)
            await command({
              ...(await control()),
              type: 'stop',
              controllerId,
              position: position(d),
            });
        }
      }
      return sendSse(res, paused(), signal);
    });
    try {
      const seen = await throughEnd(await stream());
      expect(seen.filter(caught)).toEqual([{ type: 'caught_up', from: 0, seq: d + 2 }]);
      expect(seen.at(-1)).toMatchObject({ phase: 'live', status: 'stopped', seq: d + 3 });
      expect(seen.filter((f) => f.type === 'turn_started')).toMatchObject([
        { kind: 'discussion', discussionActionId: 'd', seq: 1, previousPosition: null },
        { question: 'Q2', previousPosition: position(b + 1) },
        { question: 'Q3', previousPosition: position(c + 1) },
      ]);
      const replay = await throughEnd(await stream(1));
      expect(replay.slice(-2)).toMatchObject([
        { phase: 'backlog', status: 'stopped', seq: d + 3 },
        { type: 'caught_up', from: 1, seq: d + 3 },
      ]);
      for (const batch of [seen, replay]) {
        expect(JSON.stringify(batch)).not.toMatch(/PRIVATE|CUT|executionId|controllerId/);
        expect(
          batch.flatMap((f) =>
            f.type === 'turn' ? f.fragments.map((t) => [t.agentId, t.text]) : [],
          ),
        ).toEqual([
          [first, 'A'],
          [second, '🍎'],
          [second, 'B'],
          [first, 'C'],
          [first, 'OK'],
          [second, 'D'],
        ]);
      }
      expect(await snapshot()).toMatchObject({
        status: 'stopped',
        position: position(d + 1),
        fragments: [
          { agentId: first, text: 'OK' },
          { agentId: second, text: 'D' },
        ],
      });
    } finally {
      slow.mockRestore();
    }
  });
});
