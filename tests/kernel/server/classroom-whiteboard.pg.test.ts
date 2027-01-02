import { createHash, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as sse from '@/runtime/server/sse';
import { A, B, control, owner, useClassroomWrite } from './classroom-write-fixture';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { startClassroomTurn } from '@/lib/server/native-chat/admission';
import { boardPrefix } from '@/lib/server/native-chat/publication-board';
import type { TurnEvent } from '@/lib/server/native-chat/events';
import type { Provider } from '@/lib/server/native-chat/turn-log';
import type { Selection } from '@/lib/server/native-chat/turn-material';
import { createWhiteboardRuntimeService } from '@/lib/whiteboard/runtime/store';
import type { WhiteboardRuntimePayloadV1 } from '@/lib/whiteboard/runtime/types';
import { sha256Canonical } from '@/lib/whiteboard/runtime/validate';
import { readFrames, type ClassroomChatStreamFrame } from '@/runtime/contract/generated/sdk';

const principal = {
  ownerId: owner,
  kind: 'user' as const,
  channel: 'web',
  roles: new Set<string>(),
  assurance: 'verified' as const,
};

type Source = { seq: number; event: number };
type Page = ReturnType<typeof control>;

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

describe.skipIf(!process.env.PG_CONTRACT_URL)('classroom whiteboard over HTTP', () => {
  const app = useClassroomWrite('classroom_whiteboard');
  let provider: Provider, stageId: string, selection: Selection;

  beforeEach(async () => {
    provider = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const course = await app.course();
    stageId = course.courseId;
    selection = course.selection;
  });

  const board = () =>
    createWhiteboardRuntimeService({
      store: provider.runtimeStore,
      resolveLearnerKey: () => owner,
    });
  const snapshot = (id: string) => app.peer.getClassroomChatSnapshot({ id });
  const frameAt = (id: string, seq: number) =>
    app.peer.getClassroomWhiteboardFrame({ id, frameSeq: String(seq) });

  // Use the real writer, with deterministic output batches and no model scheduling.
  async function draw(finish: boolean, ...payloads: WhiteboardRuntimePayloadV1[]) {
    const writer = await startClassroomTurn(provider, principal, {
      stageId,
      commandId: randomUUID(),
      controllerId: createHash('sha256')
        .update(owner + '\0' + A)
        .digest('base64url'),
      question: 'Draw',
      selection,
    });
    if (writer.duplicate) throw Error('Expected a new turn');
    const now = await board().read(stageId);
    const base: TurnEvent = {
      type: 'whiteboard_base',
      basePin: now.sessionId ? await boardPrefix(provider.pool, now.sessionId) : null,
      sessionId: now.sessionId,
      lastSeq: now.lastSeq,
      digest: await sha256Canonical(now.whiteboard),
    };
    const append = async (...events: TurnEvent[]) => {
      const saved = await writer.append({ id: randomUUID(), events }, new AbortController().signal);
      if (saved.status !== 'committed') throw Error(saved.status);
      return saved.seq + 1;
    };
    const runId = randomUUID();
    const attempt = (stepSeq: number, toolName: string) => ({
      runId,
      stepSeq,
      attemptSeq: 0,
      toolCallId: randomUUID(),
      toolName,
    });
    const edit = (payload: WhiteboardRuntimePayloadV1, stepSeq: number): TurnEvent => ({
      type: 'whiteboard_edit',
      attempt: attempt(stepSeq, 'wb_draw_text'),
      payload,
    });

    const sources: Source[] = [];
    for (const [stepSeq, payload] of payloads.entries()) {
      const seq = await append(...(stepSeq ? [] : [base]), edit(payload, stepSeq));
      sources.push({ seq, event: stepSeq ? 0 : 1 });
    }
    if (finish)
      await append({ type: 'generated', sessionClosed: false, teachingAgentFailedOrEmpty: false });
    return {
      id: writer.id,
      sources,
      base,
      edit,
      attempt,
      interrupt: writer.interruptIfCurrent,
      append,
    };
  }

  const publish = (id: string, source: Source, page: Page) =>
    app.client.publishClassroomWhiteboard({
      id,
      idempotencyKey: randomUUID(),
      body: { ...page, source },
    });
  const confirm = (
    id: string,
    frame: { publicationSeq: number; digest: string; kind: 'displayed' | 'prepared' },
    page: Page,
  ) =>
    app.client.progressClassroomChat({
      id,
      idempotencyKey: randomUUID(),
      body: { ...page, position: null, frame },
    });

  // Reads until the server closes the stream. A stream left open fails on the timeout.
  async function readToEnd(id: string, afterSeq: number) {
    const frames = [];
    const response = await app.peer.streamClassroomChatEvents(
      { id, afterSeq },
      { signal: AbortSignal.timeout(8000) },
    );
    for await (const frame of readFrames<ClassroomChatStreamFrame>(response)) frames.push(frame);
    return frames;
  }
  const actionsIn = (frames: Awaited<ReturnType<typeof readToEnd>>) =>
    frames.flatMap((frame) => (frame.type === 'turn' ? (frame.actions ?? []) : []));

  // Pause after the opening frame (backlog) or caught_up (live). The controller
  // can now seal the old output before the server delivers its first edit.
  async function slowRead(id: string, from: number, advance: () => Promise<void>) {
    const { sseBody } = sse;
    const gate = Promise.withResolvers<void>();
    const slow = vi.spyOn(sse, 'sseBody').mockImplementationOnce((frames, signal, onCancel) => {
      async function* paused() {
        for await (const item of frames) {
          yield item;
          await gate.promise;
        }
      }
      return sseBody(paused(), signal, onCancel);
    });
    try {
      const response = await app.peer.streamClassroomChatEvents(
        { id, afterSeq: from },
        { signal: AbortSignal.timeout(10000) },
      );
      const seen: ClassroomChatStreamFrame[] = [];
      for await (const frame of readFrames<ClassroomChatStreamFrame>(response)) {
        seen.push(frame);
        if (seen.length === 1) {
          expect(frame.type).toBe(from ? 'caught_up' : 'turn_started');
          await advance();
          gate.resolve();
        }
      }
      return seen;
    } finally {
      gate.resolve();
      slow.mockRestore();
    }
  }

  describe.each(['backlog', 'live'] as const)('slow %s reader', (phase) => {
    for (const kind of ['displayed', 'prepared'] as const) {
      it.each(['stop', 'replace', 'restart', 'takeover'] as const)(
        `keeps the edit before its text on %s (${kind})`,
        async (change) => {
          const { id, base, edit, attempt, append, interrupt } = await draw(false);
          const from = await append(base);
          const page = control(await snapshot(id));
          const source = { seq: from + 1, event: 0 };
          const position = { seq: from + 3, event: 0, offset: 'After X'.length };
          const agentId = 'default-1';
          const messageId = randomUUID();
          async function output() {
            await append(edit(added('X'), 0));
            await append({
              type: 'agent_start',
              data: { agentId, agentName: 'Teacher', messageId },
            });
            await append(
              { type: 'text', agentId, messageId, text: 'After X CUT', offset: 0 },
              edit(added('Y'), 1),
              { type: 'whiteboard_panel', effect: 'open', attempt: attempt(2, 'wb_open') },
              {
                type: 'action',
                sceneId: selection.sceneId,
                data: {
                  actionId: 'private',
                  actionName: 'spotlight',
                  agentId,
                  messageId,
                  params: { elementId: 'target', extra: 'private' },
                },
              },
            );
            if (change !== 'restart')
              await append({
                type: 'generated',
                sessionClosed: false,
                teachingAgentFailedOrEmpty: false,
                agentHadContent: true,
                cue: { options: ['More', 'Done'] },
              });
          }
          if (phase === 'backlog') await output();
          const initial = await snapshot(id);
          const frames = await slowRead(id, phase === 'live' ? from : 0, async () => {
            if (phase === 'live') await output();
            const { seq: publicationSeq } = await publish(id, source, page);
            const { digest } = await frameAt(id, publicationSeq);
            await confirm(id, { publicationSeq, digest, kind }, page);
            const input = { id, idempotencyKey: randomUUID(), body: { ...page, position } };
            if (change === 'stop') await app.client.stopClassroomChat(input);
            else if (change === 'replace')
              await app.client.askClassroomChat({
                ...input,
                body: { ...input.body, selection, question: 'Next' },
              });
            else {
              await app.client.progressClassroomChat(input);
              if (change === 'restart') await interrupt();
              await app.client.resumeClassroomChat({
                id,
                idempotencyKey: randomUUID(),
                body: control(await snapshot(id), B),
              });
            }
          });

          const turns = frames.filter((f) => f.type === 'turn');
          const raw = { kind: 'whiteboard_edit', ...source };
          const takeover = change === 'takeover';
          const publicationSeq = change === 'restart' ? 6 : 7;
          const publication = { publicationSeq };
          const confirmed = { ...raw, publication: { ...publication, confirmation: kind } };
          expect(frames.filter((f) => f.type === 'caught_up')).toEqual([
            { type: 'caught_up', from: phase === 'live' ? from : 0, seq: initial.seq },
          ]);
          const firstText = turns.findIndex((f) => f.fragments.length > 0);
          expect(turns[firstText]).toMatchObject({
            seq: position.seq,
            phase,
            fragments: [{ text: takeover ? 'After X CUT' : 'After X' }],
          });
          expect(turns.slice(0, firstText).find((f) => f.seq === source.seq)).toMatchObject({
            phase,
            actions: [raw],
          });
          const updates = turns.flatMap((f) =>
            (f.actions ?? [])
              .filter((a) => a.kind === 'whiteboard_edit' && a.seq === source.seq)
              .map((action) => [f.seq, action]),
          );
          expect(updates).toEqual([
            [source.seq, raw],
            [publicationSeq, { ...raw, publication }],
            [publicationSeq + 1, confirmed],
          ]);
          const tail = [
            { kind: 'whiteboard_edit', seq: position.seq, event: 1 },
            { kind: 'whiteboard_panel', seq: position.seq, event: 2, effect: 'open' },
            {
              kind: 'spotlight',
              seq: position.seq,
              event: 3,
              sceneId: selection.sceneId,
              elementId: 'target',
            },
          ];
          expect(actionsIn(frames).filter((a) => a.seq === position.seq)).toEqual(
            takeover ? tail : [],
          );
          if (!takeover) expect(JSON.stringify(frames)).not.toContain('CUT');
          const final = await snapshot(id);
          // The marker has neither actions nor text. It still needs the same delivery cutoff.
          const outcomes = turns.flatMap((f) => (f.outcome ? [f.outcome] : []));
          expect(outcomes).toEqual(final.outcome ? [final.outcome] : []);
          expect(final.outcome?.kind === 'wait' ? final.outcome.options : undefined).toEqual(
            takeover ? ['More', 'Done'] : undefined,
          );
          expect(final.actions?.filter((a) => a.kind === 'spotlight') ?? []).toEqual(
            takeover ? [tail[2]] : [],
          );
          expect(final.status).toBe(change === 'stop' ? 'stopped' : 'generated');
          expect(frames.at(-1)).toMatchObject({ seq: final.seq, status: final.status });
          if (change === 'replace') {
            expect(final).toMatchObject({ kind: 'question', question: 'Next' });
            expect(frames).toContainEqual(expect.objectContaining({ previousPosition: position }));
          } else {
            expect(final.position).toEqual(position);
            expect(final.actions).toContainEqual(confirmed);
          }
        },
      );
    }
  });

  it('keeps only the edit before the text cutoff within one output batch', async () => {
    const { id, base, append, edit } = await draw(false);
    const from = await append(base);
    const agentId = 'default-1';
    const messageId = randomUUID();
    const seq = await append(
      { type: 'agent_start', data: { agentId, agentName: 'Teacher', messageId } },
      edit(added('X'), 0),
      { type: 'text', agentId, messageId, text: 'After X CUT', offset: 0 },
      edit(added('Y'), 1),
    );
    const page = control(await snapshot(id));
    const source = { seq, event: 1 };
    const { seq: publicationSeq } = await publish(id, source, page);
    const { digest } = await frameAt(id, publicationSeq);
    await confirm(id, { publicationSeq, digest, kind: 'displayed' }, page);
    await app.client.stopClassroomChat({
      id,
      idempotencyKey: randomUUID(),
      body: { ...page, position: { seq, event: 2, offset: 'After X'.length } },
    });
    const frames = await readToEnd(id, from);
    expect(frames[0]).toMatchObject({
      seq,
      fragments: [{ event: 2, text: 'After X' }],
      actions: [{ kind: 'whiteboard_edit', ...source }],
    });
  });

  it('distinguishes a changed board from stale control and other publication conflicts', async () => {
    const {
      id,
      sources: [first, second],
    } = await draw(true, added('A'), added('B'));
    const original = await snapshot(id);
    const page = control(original);
    const conflict = { status: 409, code: 'RUN_STATE_CONFLICT' };
    await expect(publish(id, second, page)).rejects.toMatchObject({
      ...conflict,
      reason: undefined,
    });

    const other = await draw(true, added('Outside'));
    await publish(other.id, other.sources[0], control(await snapshot(other.id)));
    const saved = await board().read(stageId);
    await expect(publish(id, first, page)).rejects.toMatchObject({
      ...conflict,
      reason: 'board_base_changed',
    });
    expect(await snapshot(id)).toEqual(original);
    await app.peer.resumeClassroomChat({
      id,
      idempotencyKey: randomUUID(),
      body: control(original, B),
    });
    const moved = await snapshot(id);
    // A current token with only the old control version must also stop writing.
    expect(moved.turnSeq).toBe(original.turnSeq);
    expect(moved.controlSeq).toBeGreaterThan(original.controlSeq);
    for (const stale of [page, control(moved), control(original, B)]) {
      await expect(publish(id, first, stale)).rejects.toMatchObject({
        ...conflict,
        reason: 'stale_control',
      });
    }
    await expect(publish(id, first, control(moved, B))).rejects.toMatchObject({
      ...conflict,
      reason: 'board_base_changed',
    });
    expect(await board().read(stageId)).toEqual(saved);
    await app.peer.askClassroomChat({
      id,
      idempotencyKey: randomUUID(),
      body: { ...control(moved, B), position: null, selection, question: 'Explain again' },
    });
    const next = await snapshot(id);
    expect(next).toMatchObject({ kind: 'question', question: 'Explain again' });
    expect(next.turnSeq).toBeGreaterThan(moved.turnSeq);
    // Keep the current token and control version, but submit the previous turn.
    await expect(
      publish(id, first, { ...control(next, B), turnSeq: moved.turnSeq }),
    ).rejects.toMatchObject({
      ...conflict,
      reason: 'stale_control',
    });
    expect(await board().read(stageId)).toEqual(saved);
  });

  it('replays a publication and its confirmation after the generated stream has ended', async () => {
    await board().append({ stageId, expectedLastSeq: null, payload: added('Base') });
    const before = (await board().read(stageId)).whiteboard;
    const {
      id,
      sources: [source],
    } = await draw(true, added('A'));

    const base = { kind: 'whiteboard_base', seq: 2, event: 0 };
    const edit = { kind: 'whiteboard_edit', ...source };
    const initial = await readToEnd(id, 0);
    expect(initial).toMatchObject([
      { type: 'turn_started', seq: 1 },
      { type: 'turn', seq: 2 },
      { type: 'turn', seq: 3, status: 'generated' },
      { type: 'caught_up', seq: 3 },
    ]);
    expect(actionsIn(initial)).toEqual([base, edit]);

    await expect(frameAt(id, Number.MAX_SAFE_INTEGER + 1)).rejects.toMatchObject({ status: 404 });
    await expect(frameAt(id, 3)).rejects.toMatchObject({ status: 409 });
    const page = control(await snapshot(id));
    await expect(
      publish(id, { ...source, seq: Number.MAX_SAFE_INTEGER + 1 }, page),
    ).rejects.toMatchObject({ status: 400 });
    const { seq: publicationSeq } = await publish(id, source, page);
    expect(publicationSeq).toBe(4);
    const pending = { ...edit, publication: { publicationSeq } };
    const replay = await readToEnd(id, 3);
    expect(replay).toMatchObject([
      { type: 'turn', seq: 4, phase: 'backlog', status: 'generated', fragments: [] },
      { type: 'caught_up', seq: 4 },
    ]);
    expect(actionsIn(replay)).toEqual([pending]);
    const published = await snapshot(id);
    expect(published).toMatchObject({ status: 'generated', seq: 4 });
    expect(published.actions).toEqual([base, pending]);

    // The base stays pinned to the board before the edit.
    const after = (await board().read(stageId)).whiteboard;
    expect(after).toMatchObject({ elements: [{ id: 'el-base' }, { id: 'el-a' }] });
    expect(await frameAt(id, base.seq)).toEqual({
      kind: 'base',
      whiteboard: before,
      digest: await sha256Canonical(before),
    });
    const frame = await frameAt(id, publicationSeq);
    expect(frame).toEqual({
      kind: 'publication',
      whiteboard: after,
      digest: await sha256Canonical(after),
    });

    await confirm(id, { publicationSeq, digest: frame.digest, kind: 'displayed' }, page);
    const displayed = { ...edit, publication: { publicationSeq, confirmation: 'displayed' } };
    expect(await snapshot(id)).toEqual({ ...published, seq: 5, actions: [base, displayed] });
    const confirmed = await readToEnd(id, 4);
    expect(confirmed).toMatchObject([
      { type: 'turn', seq: 5, phase: 'backlog' },
      { type: 'caught_up', seq: 5 },
    ]);
    expect(actionsIn(confirmed)).toEqual([displayed]);
  }, 30000);

  for (const kind of ['displayed', 'prepared'] as const) {
    it.each(['wait', 'soft_close'] as const)(
      `keeps %s through publication, ${kind} confirmation and takeover after EOF, then clears it on stop`,
      async (ending) => {
        const {
          id,
          sources: [source],
          append,
        } = await draw(false, added('A'));
        const close = ending === 'soft_close';
        // The Director requires visible speech before it can close the session.
        const text = 'We can return to the lesson now.';
        let position = null;
        if (close) {
          const speaker = { agentId: 'default-1', messageId: randomUUID() };
          const line = await append(
            { type: 'agent_start', data: { ...speaker, agentName: 'Teacher' } },
            { type: 'text', ...speaker, text, offset: 0 },
            { type: 'agent_end', data: speaker },
          );
          position = { seq: line, event: 1, offset: text.length };
        }
        const seq = await append({
          type: 'generated',
          sessionClosed: close,
          teachingAgentFailedOrEmpty: false,
          agentHadContent: true,
          ...(close ? { endReason: 'back_to_lesson' } : { cue: { options: ['More', 'Done'] } }),
        });
        const outcome = {
          seq,
          event: 0,
          kind: ending,
          teachingAgentFailedOrEmpty: false,
          ...(close ? { endReason: 'back_to_lesson' } : { options: ['More', 'Done'] }),
        };

        // Close the original connection before any controller command.
        const initial = await readToEnd(id, 0);
        expect(initial.at(-2)).toMatchObject({ type: 'turn', seq, fragments: [], outcome });
        expect(initial.at(-1)).toMatchObject({ type: 'caught_up', seq });
        const generated = await snapshot(id);
        expect(generated.outcome).toEqual(outcome);
        if (position) {
          const line = { seq: position.seq, event: position.event, text };
          expect(generated.fragments).toMatchObject([line]);
          expect(initial.at(-3)).toMatchObject({ type: 'turn', fragments: [line] });
        }
        const page = control(generated);
        const { seq: publicationSeq } = await publish(id, source, page);
        expect((await snapshot(id)).outcome).toEqual(outcome);
        const { digest } = await frameAt(id, publicationSeq);
        const confirmed = await confirm(id, { publicationSeq, digest, kind }, page);
        const ready = await snapshot(id);
        expect(ready.outcome).toEqual(outcome);

        const takeover = await app.peer.resumeClassroomChat({
          id,
          idempotencyKey: randomUUID(),
          body: control(ready, B),
        });
        const moved = await snapshot(id);
        expect(moved).toEqual({ ...ready, seq: takeover.seq, controlSeq: takeover.seq });
        const edit = { kind: 'whiteboard_edit', ...source, publication: { publicationSeq } };
        const committed = { ...edit, publication: { publicationSeq, confirmation: kind } };
        // Resume from the last applied frame. Later deltas must not reissue the outcome.
        const changes = await readToEnd(id, seq);
        expect(changes).toMatchObject([
          { type: 'turn', seq: publicationSeq, actions: [edit] },
          { type: 'turn', seq: confirmed.seq, actions: [committed] },
          { type: 'turn', seq: takeover.seq, controlSeq: takeover.seq, status: 'generated' },
          { type: 'caught_up', seq: takeover.seq },
        ]);
        expect(changes.every((f) => !('outcome' in f))).toBe(true);

        const stop = await app.peer.stopClassroomChat({
          id,
          idempotencyKey: randomUUID(),
          body: { ...control(moved, B), position },
        });
        const stopped = await snapshot(id);
        expect(stopped.position).toEqual(position);
        expect(stopped.fragments).toEqual(generated.fragments);
        expect(stopped).toMatchObject({ status: 'stopped', seq: stop.seq });
        expect(stopped).not.toHaveProperty('outcome');
        expect(stopped.actions).toContainEqual(committed);
        expect(await readToEnd(id, moved.seq)).toMatchObject([
          { type: 'turn', seq: stop.seq, status: 'stopped' },
          { type: 'caught_up', seq: stop.seq },
        ]);
        const replay = await readToEnd(id, 0);
        expect(replay.every((f) => !('outcome' in f))).toBe(true);
        expect(actionsIn(replay)).toContainEqual(committed);
      },
    );
  }

  it('stops with only the base and committed edit, without confirming it', async () => {
    const {
      id,
      sources: [a],
      append,
      attempt,
    } = await draw(false, added('A'), added('B'));
    await append({
      type: 'whiteboard_panel',
      effect: 'open',
      attempt: attempt(2, 'wb_open'),
    });
    const page = control(await snapshot(id));
    const { seq: publicationSeq } = await publish(id, a, page);
    await app.client.stopClassroomChat({
      id,
      idempotencyKey: randomUUID(),
      body: { ...page, position: null },
    });
    const stopped = await snapshot(id);
    const expected = [
      { kind: 'whiteboard_base', seq: 2, event: 0 },
      { kind: 'whiteboard_edit', ...a, publication: { publicationSeq } },
    ];
    expect(stopped.actions).toEqual(expected);
    expect(actionsIn(await readToEnd(id, 1))).toEqual(expected);
    const { digest } = await frameAt(id, publicationSeq);
    await expect(
      confirm(id, { publicationSeq, digest, kind: 'displayed' }, control(stopped)),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('continues an interrupted turn with pending A and without unpublished B', async () => {
    const {
      id,
      sources: [a, b],
      interrupt,
    } = await draw(false, added('A'), added('B'));
    const { seq: publicationSeq } = await publish(id, a, control(await snapshot(id)));
    const pending = { kind: 'whiteboard_edit', ...a, publication: { publicationSeq } };
    const frame = await frameAt(id, publicationSeq);
    expect(frame).toMatchObject({
      kind: 'publication',
      whiteboard: { elements: [{ id: 'el-a', content: '<p>A</p>' }] },
    });

    await interrupt();
    const interrupted = await snapshot(id);
    expect(await frameAt(id, 2)).toMatchObject({ kind: 'base', whiteboard: null });
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted).not.toHaveProperty('outcome');
    const resumed = await app.client.resumeClassroomChat({
      id,
      idempotencyKey: randomUUID(),
      body: control(interrupted, B),
    });
    await expect.poll(async () => (await snapshot(id)).status, { timeout: 5000 }).toBe('generated');

    // The new execution starts from the board that already contains A.
    const base = { kind: 'whiteboard_base', seq: resumed.seq + 1, event: 0 };
    const continued = await snapshot(id);
    expect(continued.actions).toEqual([pending, base]);
    expect(continued.fragments.map(({ text }) => text).join('')).toBe('A🍎hidden');
    expect(await frameAt(id, base.seq)).toEqual({ ...frame, kind: 'base' });
    // B sits at seq 3, so only a cursor before it can show that B was discarded.
    expect(b.seq).toBe(3);
    const replay = await readToEnd(id, 1);
    expect(actionsIn(replay)).toEqual([pending, base]);
    expect(continued.seq).toBeGreaterThan(resumed.seq);
    expect(continued.outcome).toEqual({
      kind: 'wait',
      seq: continued.seq,
      event: expect.any(Number),
      fromAgentId: 'default-1',
      teachingAgentFailedOrEmpty: false,
    });
    for (const frames of [replay, await readToEnd(id, resumed.seq)]) {
      const results = frames.flatMap((f) => (f.type === 'turn' && f.outcome ? [f.outcome] : []));
      expect(results).toEqual([continued.outcome]);
    }

    const page = control(continued, B);
    expect(await frameAt(id, publicationSeq)).toEqual(frame);
    await confirm(id, { publicationSeq, digest: frame.digest, kind: 'prepared' }, page);
    const prepared = { ...pending, publication: { publicationSeq, confirmation: 'prepared' } };
    const confirmed = await snapshot(id);
    expect(confirmed.actions).toEqual([prepared, base]);
    expect(confirmed.outcome).toEqual(continued.outcome);
    expect(actionsIn(await readToEnd(id, 1))).toEqual([pending, base, prepared]);

    // Confirmation cannot restore an edit from a discarded execution.
    await expect(publish(id, b, page)).rejects.toMatchObject({ status: 409 });
    expect((await board().read(stageId)).whiteboard).toEqual(frame.whiteboard);
  }, 30000);
});
