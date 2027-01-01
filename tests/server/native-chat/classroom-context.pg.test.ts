import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
import {
  configurePersistenceHooks,
  resetPersistenceHooksForTests,
} from '@/lib/server/persistence-hooks/registry';
import { admitClassroomCommand } from '@/lib/server/native-chat/run-classroom';
import { startClassroomTurn, controlClassroomTurn } from '@/lib/server/native-chat/admission';
import { classroomState } from '@/lib/server/native-chat/classroom-context';

import type { WhiteboardPreview } from '@/lib/chat/pi/whiteboard-preview';
import * as fold from '@/lib/whiteboard/runtime/fold';
import { sha256Canonical } from '@/lib/whiteboard/runtime/validate';
import { createWhiteboardRuntimeService } from '@/lib/whiteboard/runtime/store';
import { publishWhiteboardEdit } from '@/lib/server/native-chat/publish-whiteboard';
import { classroomReader, type Delivery } from '@/lib/server/native-chat/read';
import type { TurnEvent } from '@/lib/server/native-chat/events';
import { inspectTurn } from '@/lib/server/native-chat/turn-control';
import {
  interrupt,
  lockedTurn,
  TurnConflict,
  Unavailable,
  type Provider,
} from '@/lib/server/native-chat/turn-log';
import type { Selection } from '@/lib/server/native-chat/turn-material';

import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

const stream = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/llm', () => ({ streamLLM: stream }));

const url = process.env.PG_CONTRACT_URL;
const schema = 'classroom_context_' + randomUUID().replaceAll('-', '');
const author = 'user:author';
const principal = {
  ownerId: 'user:student',
  kind: 'user' as const,
  channel: 'web',
  roles: new Set<string>(),
  assurance: 'verified' as const,
};
const preview = vi.hoisted(() => vi.fn<WhiteboardPreview>());
vi.mock('@/lib/server/render-service', () => ({
  getRenderServiceCapability: async () => ({ enabled: true }),
}));
vi.mock('@/lib/chat/pi/whiteboard-preview', () => ({ createWhiteboardPreview: () => preview }));
vi.mock('@/lib/server/resolve-model', () => ({
  resolveModel: async () => ({
    model: { provider: 'test.provider', modelId: 'offline' },
    modelInfo: { capabilities: { vision: true } },
    providerId: 'test',
    apiKey: 'offline',
  }),
}));
vi.mock('@/lib/server/web-search-config', () => ({
  resolveClassroomWebSearchConfig: async () => undefined,
}));
vi.mock('@/lib/server/web-fetch-config', () => ({ resolveWebFetchCapability: async () => null }));

const SECRETS = ['ZANSWER', 'ZANALYSIS', 'ZCOMMENT', 'Correct answer', 'Reference analysis'];
const ANSWERED = 'has NOT submitted';

function quizScene(stageId: string, id: string, order: number) {
  return {
    id: `${stageId}-${id}`,
    stageId,
    type: 'quiz' as const,
    title: 'Quiz ' + id,
    order,
    content: {
      type: 'quiz' as const,
      questions: [
        {
          id: 'q1',
          type: 'single' as const,
          question: `Stem ${id}?`,
          options: [
            { value: 'A', label: 'one' },
            { value: 'B', label: 'two' },
          ],
          answer: ['ZANSWER'],
          analysis: 'ZANALYSIS',
          hasAnswer: true,
          points: 1,
        },
        {
          id: 'q2',
          type: 'short_answer' as const,
          question: `Open ${id}?`,
          commentPrompt: 'ZCOMMENT',
        },
      ],
    },
  };
}

const discussion = (id: string, topic: string, agentId?: string) => ({
  id,
  type: 'discussion',
  topic,
  prompt: 'Ask for a counterexample.',
  ...(agentId ? { agentId } : {}),
});

function course(stageId: string, actions: unknown[]) {
  const doc = courseDocument(stageId) as ReturnType<typeof courseDocument> & {
    scenes: Array<Record<string, unknown>>;
  };
  Object.assign(doc.scenes[0], { actions });
  doc.scenes.push(quizScene(stageId, 'here', 1), quizScene(stageId, 'there', 2));
  return doc as never;
}

let prompts: { source: string; text: string }[] = [];
// Director: optional read_scene calls, one child, then hand back. Children speak once.
function script(...reads: string[]) {
  let step = 0;
  prompts = [];
  stream.mockImplementation((params: unknown, source: string) => {
    prompts.push({ source, text: JSON.stringify(params) ?? '' });
    const director = source === 'pi-chat-director';
    const plan = [
      ...reads.map((sceneId) => ({ toolName: 'read_scene', input: { sceneId } })),
      { toolName: 'call_agent', input: { agentId: 'default-1', instruction: 'Go' } },
      { toolName: 'cue_user', input: { prompt: 'Your turn?' } },
    ];
    const call = director ? plan[Math.min(step++, plan.length - 1)] : undefined;
    return {
      fullStream: (async function* () {
        if (call) yield { type: 'tool-call', toolCallId: randomUUID(), ...call };
        else yield { type: 'text-delta', text: 'Hello learners' };
        yield {
          type: 'finish',
          finishReason: call ? 'tool-calls' : 'stop',
          totalUsage: { inputTokens: 0, outputTokens: 0 },
        };
      })(),
      usage: new Promise(() => {}),
    };
  });
}
const sent = (director: boolean) =>
  prompts
    .filter((p) => (p.source === 'pi-chat-director') === director)
    .map((p) => p.text)
    .join('\n');

describe.skipIf(!url)('Native classroom context', () => {
  let admin: Pool, db: Pool, provider: Provider, stageId: string, selection: Selection;
  const start = (question: string, sel: Selection = selection, commandId = randomUUID()) =>
    startClassroomTurn(provider, principal, {
      stageId,
      commandId,
      controllerId: 'page',
      question,
      selection: sel,
    });
  const host = (command: Parameters<typeof admitClassroomCommand>[2]) =>
    admitClassroomCommand(provider, principal, command, {
      shutdown: new AbortController().signal,
      workspaceId: null,
      timeoutMs: 15000,
    });
  const launch = (question: string, sel: Selection, commandId = randomUUID()) =>
    host({ start: { stageId, commandId, controllerId: 'page', question, selection: sel } });
  const opening = () => ({ ...selection, discussionActionId: 'd1' });
  const scope = (instanceId: string) => ({ stageId, learnerKey: principal.ownerId, instanceId });
  const records = async (instanceId: string) =>
    (
      await db.query<{ seq: number; payload: Record<string, unknown> }>(
        "SELECT seq::int, data->'payload' AS payload FROM runtime_records WHERE session_id=$1 ORDER BY seq",
        [NATIVE_CHAT_PREFIX + instanceId],
      )
    ).rows;
  const halt = (instanceId: string) =>
    provider.withTransaction(async (tx) => interrupt(tx, await lockedTurn(tx, scope(instanceId))));

  beforeAll(async () => {
    vi.stubEnv('ASSET_S3_BUCKET', '');
    configurePersistenceHooks({
      name: 'test',
      library: { name: 'listed', list: async () => [stageId] },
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
    preview.mockReset();
    stageId = randomUUID();
    selection = { sceneId: stageId + '-scene', agents: [{ source: 'builtin', id: 'default-1' }] };
    await storeFor(db, author).saveDocument(
      course(stageId, [discussion('d1', 'ZTOPIC', 'default-1')]),
    );
  });

  it('opens a discussion from the current course without a learner message', async () => {
    const commandId = randomUUID();
    const { receipt: a, run } = await launch('', opening(), commandId);
    script();
    await run!();
    expect(sent(true)).toContain('ZTOPIC');
    expect(sent(true)).toContain('Ask for a counterexample.');
    expect(sent(true)).toContain(String.raw`initiator (\"default-1\")`);
    expect(sent(true)).not.toContain('<latest_user_message>');
    const log = await records(a.id);
    expect(log[0].payload).toMatchObject({ question: '', selection: { discussionActionId: 'd1' } });
    expect(log.at(-1)!.payload.events).toContainEqual(
      expect.objectContaining({ type: 'generated' }),
    );

    const again = await start('', opening(), commandId);
    expect(again).toMatchObject({ id: a.id, duplicate: true, material: undefined });
    await expect(
      start('', { ...opening(), discussionActionId: 'd2' }, commandId),
    ).rejects.toThrow();
  });

  it('rejects invalid openings before commit and leaves the previous turn intact', async () => {
    const a = await start('Why?');
    if (!a.material) throw Error('expected a new execution');
    expect(a.material.session).toEqual({ sessionType: 'qa' });
    const before = await inspectTurn(provider, scope(a.id));
    const authored = async (actions: unknown[]) => {
      await storeFor(db, author).saveDocument(course(stageId, actions));
      await expect(start('', opening())).rejects.toThrow(Unavailable);
    };
    await authored([]);
    await authored([discussion('d1', 'X'), discussion('d1', 'Y')]);
    await authored([{ id: 'd1', type: 'speech', text: 'Hi' }]);
    await authored([discussion('d1', 'X', 'default-2')]);
    await authored([discussion('d1', '  ')]);
    await storeFor(db, author).saveDocument(course(stageId, [discussion('d1', 'X')]));
    await expect(start('Hi', opening())).rejects.toThrow('Invalid Native first turn');
    await expect(start('', selection)).rejects.toThrow('Invalid Native first turn');
    const replace = {
      type: 'replace' as const,
      commandId: randomUUID(),
      controllerId: 'page',
      turnSeq: 0,
      controlSeq: 0,
      position: null,
      question: 'Next?',
      selection: opening(),
    };
    await expect(controlClassroomTurn(provider, principal, a.id, replace)).rejects.toThrow(
      Unavailable,
    );
    expect(await inspectTurn(provider, scope(a.id))).toEqual(before);
    expect((await start('', opening())).material?.session.triggerAgentId).toBeUndefined();
  });

  it('interrupts a discussion mid-sentence and continues against the edited course', async () => {
    const { receipt: a, run } = await launch('', opening());
    script();
    await run!();
    const log = await records(a.id);
    const events = (r: (typeof log)[number]) => (r.payload.events ?? []) as { type: string }[];
    const output = log.find((r) => events(r).some((e) => e.type === 'text'))!;
    const event = events(output).findIndex((e) => e.type === 'text');

    // Half a sentence was shown, then the learner interjected.
    const b = await host({
      instanceId: a.id,
      control: {
        type: 'replace',
        commandId: randomUUID(),
        controllerId: 'page',
        turnSeq: 0,
        controlSeq: 0,
        position: { seq: output.seq, event, offset: 5 },
        question: 'Wait?',
        selection,
      },
    });
    script();
    await b.run!();
    for (const director of [true, false]) {
      const first = prompts.find((p) => (p.source === 'pi-chat-director') === director)!.text;
      expect(first).toContain('Hello');
      expect(first).toContain('Wait?');
      expect(first).not.toContain('Hello learners');
      expect(first).not.toContain('ZTOPIC');
    }

    // A fresh discussion is interrupted, edited, deleted and restored.
    const c = await start('', opening());
    if (!c.material) throw Error('expected a new execution');
    await halt(c.id);
    const state = await inspectTurn(provider, scope(c.id));
    const resume = {
      type: 'continue' as const,
      commandId: randomUUID(),
      controllerId: 'page',
      turnSeq: state.turnSeq,
      controlSeq: state.controlSeq,
    };
    await storeFor(db, author).saveDocument(course(stageId, []));
    await expect(controlClassroomTurn(provider, principal, c.id, resume)).rejects.toThrow(
      Unavailable,
    );
    expect(await inspectTurn(provider, scope(c.id))).toEqual(state);
    await storeFor(db, author).saveDocument(course(stageId, [discussion('d1', 'ZEDITED')]));
    const d = await host({ instanceId: c.id, control: resume });
    script();
    await d.run!();
    expect(sent(true)).toContain('ZEDITED');
    expect(sent(true)).not.toContain('ZTOPIC');
  });

  it('finishes a slide turn despite malformed questions and options on another page', async () => {
    const doc = courseDocument(stageId);
    const quiz = quizScene(stageId, 'other', 1);
    const [choice, open] = quiz.content.questions;
    // Stored quizzes only require an array at the questions boundary.
    Object.assign(quiz.content, {
      questions: [
        null,
        { ...open, options: {} },
        {
          ...choice,
          options: [null, { value: 'X', label: { analysis: 'ZANALYSIS' } }, ...choice.options!],
        },
      ],
    });
    await storeFor(db, author).saveDocument({ ...doc, scenes: [...doc.scenes, quiz] });
    script(quiz.id);
    const { receipt, run } = await launch('Explain this slide.', selection);
    await run!();
    expect((await inspectTurn(provider, scope(receipt.id))).status).toBe('generated');
    for (const prompt of [sent(true), sent(false)]) {
      expect(prompt).toContain('Open other?');
      expect(prompt).toContain('Stem other?');
      expect(prompt).toContain('A. one | B. two');
      expect(prompt).toContain('whether the student has submitted is unknown');
      for (const marker of [...SECRETS, ANSWERED, 'X. ']) expect(prompt).not.toContain(marker);
    }
  });

  it('gives quiz stems and options only, without claiming a submission state', async () => {
    selection = { ...selection, sceneId: stageId + '-here' };
    const a = await start('Help with the quiz?');
    if (!a.material) throw Error('expected a new execution');
    script(stageId + '-here', stageId + '-there');
    const { run } = await launch('Help with the quiz?', selection);
    await run!();
    const director = sent(true);
    const child = sent(false);
    // Quiz text reaches prompts only as read_scene evidence, for this page and another.
    for (const stem of ['Stem here?', 'Stem there?', 'Open there?'])
      expect(director).toContain(stem);
    expect(child).toContain('Stem there?');
    for (const text of [director, child]) {
      expect(text).toContain('A. one');
      expect(text).toContain('whether the student has submitted is unknown');
      expect(text).toContain('Do NOT reveal the correct answer');
    }
    for (const marker of [...SECRETS, ANSWERED]) expect(director + child).not.toContain(marker);
    // The document itself, and so the client and the legacy path, are unchanged.
    const quiz = a.material.document.scenes[1].content as { questions: { analysis?: string }[] };
    expect(quiz.questions[0].analysis).toBe('ZANALYSIS');
    const forged = JSON.parse(JSON.stringify(classroomState(a.material)));
    expect(Object.getOwnPropertySymbols(forged)).toEqual([]);
  });
  describe('private whiteboard', () => {
    const events = async (id: string) =>
      (await records(id)).flatMap(
        ({ payload }) => (payload.events as TurnEvent[] | undefined) ?? [],
      );
    const board = () =>
      createWhiteboardRuntimeService({
        store: provider.runtimeStore,
        resolveLearnerKey: () => principal.ownerId,
      });
    const externalEdit = () =>
      board().append({
        stageId,
        expectedLastSeq: null,
        payload: {
          payloadVersion: 1,
          operationId: randomUUID(),
          operation: {
            kind: 'element_added',
            element: {
              id: 'outside',
              type: 'text',
              left: 10,
              top: 50,
              width: 300,
              height: 40,
              rotate: 0,
              content: '<p>EXTERNAL</p>',
              defaultFontName: 'Arial',
              defaultColor: '#333333',
            },
          },
        },
      });
    const call = (toolName: string, input: Record<string, unknown> = {}) => ({
      type: 'tool-call',
      toolName,
      toolCallId: randomUUID(),
      input,
    });
    const delegate = (agentId = 'default-1') =>
      call('call_agent', { agentId, instruction: 'Explain' });
    const draw = () => call('wb_draw_text', { content: 'ZPRIVATE', x: 20, y: 40 });
    function play(...steps: (ReturnType<typeof call>[] | string)[]) {
      prompts = [];
      stream.mockImplementation((params, source) => {
        prompts.push({ source, text: JSON.stringify(params.messages) });
        const step = steps.shift();
        if (!step) throw new Error('Unexpected model request');
        return {
          fullStream: (async function* () {
            if (typeof step === 'string') yield { type: 'text-delta', text: step };
            else yield* step;
            yield {
              type: 'finish',
              finishReason: typeof step === 'string' ? 'stop' : 'tool-calls',
              totalUsage: { inputTokens: 0, outputTokens: 0 },
            };
          })(),
          usage: new Promise(() => {}),
        };
      });
    }

    const replace = (id: string, f: { seq: number; event: number }, offset: number) =>
      host({
        instanceId: id,
        control: {
          type: 'replace',
          commandId: randomUUID(),
          controllerId: 'page',
          turnSeq: 0,
          controlSeq: 0,
          selection,
          question: 'Next?',
          position: { seq: f.seq - 1, event: f.event, offset },
        },
      });

    it('keeps an earlier scene read when a displayed reply also used private tools', async () => {
      const {
        receipt: { id },
        run,
      } = await launch('Draw', selection);
      play(
        [call('read_scene', { sceneId: 'missing' })],
        [delegate()],
        [call('wb_read')],
        'Visible',
        [call('cue_user')],
      );
      await run!();
      const reader = classroomReader(provider, scope(id));
      const snap = await reader.snapshot(await reader.current(), new AbortController().signal);
      const f = snap.fragments.find((f) => f.text === 'Visible')!;
      const next = await replace(id, f, f.text.length);
      script();
      await next.run!();
      for (const director of [true, false]) {
        expect(sent(director)).toContain('read_scene → error');
        expect(sent(director)).not.toMatch(/ZPRIVATE|wb_(?:read|draw_text) →/);
      }
    });

    it.each(['ambiguous', 'inactive'] as const)(
      'answers without using an %s board',
      async (reason) => {
        const now = new Date().toISOString();
        const count = reason === 'ambiguous' ? 2 : 1;
        for (let i = 0; i < count; i++) {
          await provider.runtimeStore.createSession({
            id: randomUUID(),
            stageId,
            learnerKey: principal.ownerId,
            kind: 'whiteboard',
            status: reason === 'ambiguous' ? 'active' : 'archived',
            createdAt: now,
            updatedAt: now,
          });
        }
        const {
          receipt: { id },
          run,
        } = await launch('Explain', selection);
        script();
        await run!();
        expect((await inspectTurn(provider, scope(id))).status).toBe('generated');
        expect((await events(id)).some((e) => e.type.startsWith('whiteboard_'))).toBe(false);
        expect(preview).not.toHaveBeenCalled();
        const sessions = (
          await provider.runtimeStore.listSessions(stageId, principal.ownerId)
        ).filter((s) => s.kind === 'whiteboard');
        expect(sessions).toHaveLength(count);
        for (const session of sessions)
          expect(await provider.runtimeStore.listRecords(session.id)).toHaveLength(0);
      },
    );

    it('keeps a read-only rehearsal pinned when another page draws after wb_read', async () => {
      let childRequests = 0;
      preview.mockImplementation(async (_, context) => {
        if (context.actor === 'child' && ++childRequests === 2) await externalEdit();
        return undefined;
      });
      const {
        receipt: { id },
        run,
      } = await launch('Look again', selection);
      play([delegate()], [call('wb_read')], [call('wb_read')], 'Explanation', [call('cue_user')]);
      await run!();
      const log = await events(id);
      expect(log.filter((e) => e.type.startsWith('whiteboard_'))).toEqual([
        {
          type: 'whiteboard_base',
          basePin: null,
          sessionId: null,
          lastSeq: null,
          digest: await sha256Canonical(null),
        },
      ]);
      expect(log.filter((e) => e.type === 'tool_start' && e.toolName === 'wb_read')).toHaveLength(
        2,
      );
      expect((await board().read(stageId)).lastSeq).toBe(0);
      for (const director of [true, false]) expect(sent(director)).not.toContain('EXTERNAL');
    });

    it('shares rehearsals across roles but keeps drawing data out of playback and the next turn', async () => {
      selection.agents.push({ source: 'builtin', id: 'default-2' });
      const key = randomUUID();
      const {
        receipt: { id },
        run,
      } = await launch('Draw', selection, key);
      play(
        [delegate()],
        'Seen TAIL',
        [delegate()],
        [call('wb_open'), draw()],
        'HIDDEN',
        [delegate('default-2')],
        [call('wb_read'), call('wb_clear')],
        'ZSECOND',
        [call('cue_user')],
      );
      await run!();
      const log = await events(id);
      expect(log[0]).toMatchObject({ type: 'whiteboard_base', sessionId: null, lastSeq: null });
      expect(log.filter((e) => e.type === 'whiteboard_panel')).toMatchObject([{ effect: 'open' }]);
      const edits = log.filter((e) => e.type === 'whiteboard_edit');
      expect(edits.map((e) => e.payload.operation.kind)).toEqual([
        'element_added',
        'elements_cleared',
      ]);
      for (const edit of edits) {
        const { runId, stepSeq, attemptSeq, toolCallId } = edit.attempt;
        const pair = log.filter(
          (e) =>
            (e.type === 'tool_start' || e.type === 'tool_end') &&
            e.stepKey.runId === runId &&
            e.stepKey.stepSeq === stepSeq &&
            e.attemptSeq === attemptSeq &&
            e.toolCallId === toolCallId,
        );
        expect(pair).toMatchObject([
          { type: 'tool_start', rehearsal: true },
          { type: 'tool_end', outcome: 'ok' },
        ]);
        expect(log.indexOf(edit)).toBeGreaterThan(log.indexOf(pair[0]));
        expect(log.indexOf(edit)).toBeLessThan(log.indexOf(pair[1]));
      }
      expect(sent(true)).toContain('ZPRIVATE');
      expect(prompts.filter((p) => p.source === 'pi-chat-native-child')[3].text).toContain(
        'ZPRIVATE',
      );
      expect(sent(false)).not.toContain('committedSeq');
      expect(sent(true)).toContain('private_rehearsal');
      expect(sent(true)).toContain(String.raw`whiteboardPanel\":\"unknown`);
      expect((await board().read(stageId)).lastSeq).toBeNull();
      expect(await launch('Draw', selection, key)).toEqual({
        receipt: { id, seq: 1, duplicate: true },
      });
      const reader = classroomReader(provider, scope(id));
      const tail = await reader.current();
      const snap = await reader.snapshot(tail, new AbortController().signal);
      const frames: unknown[] = [];
      await reader.follow(
        0,
        tail,
        new AbortController().signal,
      )((d) => {
        frames.push(d.frame);
        return true;
      });
      expect(snap.status).toBe('generated');
      expect(JSON.stringify(frames)).toContain('Seen');
      expect(snap.actions?.map((a) => a.kind)).toEqual(
        log.filter((e) => e.type.startsWith('whiteboard_')).map((e) => e.type),
      );
      expect(JSON.stringify([snap, frames])).not.toMatch(
        /ZPRIVATE|operationId|basePin|sessionId|wb_draw/,
      );
      const f = snap.fragments.find((f) => f.text.startsWith('Seen'))!;
      const hidden = snap.fragments.find((f) => f.text === 'HIDDEN')!;
      await expect(replace(id, hidden, 0)).rejects.toThrow(TurnConflict);
      const next = await replace(id, f, 4);
      script();
      await next.run!();
      for (const director of [true, false]) {
        expect(sent(director)).toContain('Seen');
        expect(sent(director)).not.toMatch(/ZPRIVATE|HIDDEN|ZSECOND|Seen TAIL/);
      }
    });
    it('previews the private state for both models and never reuses it for another execution', async () => {
      const image = Buffer.from('private preview').toString('base64');
      preview.mockImplementation(async (state) => {
        if (!JSON.stringify(state?.whiteboard).includes('ZPRIVATE')) return;
        return {
          image: { type: 'image', mimeType: 'image/png', data: image },
          bytes: 15,
          notes: [],
        };
      });
      const {
        receipt: { id },
        run,
      } = await launch('Draw', selection);
      play([delegate()], [draw()], 'Explanation', [call('cue_user')]);
      await run!();
      for (const director of [true, false]) expect(sent(director)).toContain(image);
      expect(JSON.stringify(await records(id))).not.toContain(image);
      expect((await board().read(stageId)).lastSeq).toBeNull();

      const next = await launch('What is on the board?', selection);
      script();
      await next.run!();
      for (const director of [true, false]) {
        expect(sent(director)).not.toContain(image);
        expect(sent(director)).not.toContain('ZPRIVATE');
      }
    });

    async function claimAnonymousEdits() {
      const { claimOwner } = await import('@/lib/persistence/owner-claims');
      const persistence = await getServerPersistenceProvider(schema, () => db);
      const ownerId = 'anon:' + randomUUID();
      const {
        receipt: { id },
        run,
      } = await admitClassroomCommand(
        persistence,
        { ...principal, ownerId, kind: 'anonymous', assurance: 'minted' },
        {
          start: {
            stageId,
            commandId: randomUUID(),
            controllerId: 'anon-page',
            question: 'Draw',
            selection,
          },
        },
        { shutdown: new AbortController().signal, workspaceId: null, timeoutMs: 15000 },
      );
      const edit = call('wb_edit_code', { operation: 'replace_lines', content: 'y = 3' });
      preview.mockImplementation(async (state) => {
        const code = state?.whiteboard?.elements[0];
        if (state?.lastSeq === 0 && code?.type === 'code') {
          Object.assign(edit.input, { elementId: code.id, lineIds: [code.lines[1].id] });
        }
        return undefined;
      });
      play(
        [delegate()],
        [call('wb_draw_code', { language: 'python', code: 'x = 1\ny = 2', x: 10, y: 20 })],
        [edit],
        'Finished',
        [call('cue_user')],
      );
      await run!();
      const frames = [0, 1].map(
        (seq) => preview.mock.calls.find(([s]) => s?.lastSeq === seq)?.[0]?.whiteboard,
      );
      expect(frames.map((f) => f?.elements)).toMatchObject([
        [{ type: 'code', lines: [{ content: 'x = 1' }, { content: 'y = 2' }] }],
        [{ type: 'code', lines: [{ content: 'x = 1' }, { content: 'y = 3' }] }],
      ]);
      const log = await records(id);
      const edits = log.flatMap(({ seq, payload }) =>
        ((payload.events as TurnEvent[] | undefined) ?? []).flatMap((e, event) =>
          e.type === 'whiteboard_edit' ? [{ source: { seq, event }, payload: e.payload }] : [],
        ),
      );
      expect(edits.map(({ payload }) => payload.operation.kind)).toEqual([
        'element_added',
        'code_lines_edited',
      ]);
      const before = await inspectTurn(provider, { ...scope(id), learnerKey: ownerId });
      expect(before).toMatchObject({ anonymous: true, status: 'generated' });
      expect((await events(id))[0]).toMatchObject({ type: 'whiteboard_base', sessionId: null });
      await claimOwner(ownerId, principal.ownerId, { provider: persistence });
      // The same page token yields a different controller ID after the owner changes.
      const controllerId = 'signed-in-page';
      await expect(
        publishWhiteboardEdit(provider, principal, {
          stageId,
          instanceId: id,
          commandId: randomUUID(),
          controllerId,
          turnSeq: before.turnSeq,
          controlSeq: before.controlSeq,
          ...edits[0]!.source,
        }),
      ).rejects.toBeInstanceOf(TurnConflict);
      async function takeOver() {
        const transfer = await host({
          instanceId: id,
          control: {
            type: 'continue',
            controllerId,
            commandId: randomUUID(),
            turnSeq: before.turnSeq,
            controlSeq: before.controlSeq,
          },
        });
        expect(transfer.run).toBeUndefined();
        const current = await inspectTurn(provider, scope(id));
        expect(current).toMatchObject({
          controllerId,
          executionId: before.executionId,
          status: 'generated',
        });
        expect(current.controlSeq).toBeGreaterThan(before.controlSeq);
        return current;
      }
      return { id, edits, frames, takeOver };
    }

    it('preserves existing account content when a claimed anonymous edit was rehearsed without a board', async () => {
      const { state } = await externalEdit();
      const original = await provider.runtimeStore.listRecords(state.sessionId!);
      expect(original).toHaveLength(1);
      const { id, edits, takeOver } = await claimAnonymousEdits();
      const { controllerId, turnSeq, controlSeq } = await takeOver();
      const commandId = randomUUID();
      await expect(
        publishWhiteboardEdit(provider, principal, {
          stageId,
          instanceId: id,
          controllerId,
          turnSeq,
          controlSeq,
          commandId,
          ...edits[0]!.source,
        }),
      ).rejects.toBeInstanceOf(TurnConflict);
      expect(await board().read(stageId)).toEqual(state);
      expect(await provider.runtimeStore.listRecords(state.sessionId!)).toEqual(original);
      expect(
        (await records(id)).some(({ payload }) => payload.type === 'whiteboard_published'),
      ).toBe(false);
      expect(
        (await db.query('SELECT 1 FROM runtime_commands WHERE idempotency_key=$1', [commandId]))
          .rows,
      ).toHaveLength(0);
    });

    it('publishes dependent code edits once after an anonymous turn is claimed and taken over', async () => {
      const { whiteboardRuntimeSessionId } = await import('@/lib/whiteboard/runtime/store');
      const { id, edits, frames, takeOver } = await claimAnonymousEdits();
      const reader = classroomReader(provider, scope(id));
      const signal = new AbortController().signal;
      const initial = await reader.current();
      const pending: Delivery[] = [];
      const follow = reader.follow(initial.seq + 1, initial, signal);
      const collect = (d: Delivery) => {
        pending.push(d);
        return true;
      };
      await follow(collect);
      const { controllerId, turnSeq, controlSeq, executionId } = await takeOver();
      expect((await board().read(stageId)).sessionId).toBeNull();

      await follow(collect);
      expect(pending.map((d) => d.frame.type)).toEqual(['caught_up', 'turn']);
      const sessionId = whiteboardRuntimeSessionId(stageId, principal.ownerId);
      for (const [boardSeq, { source, payload }] of edits.entries()) {
        const command = {
          stageId,
          instanceId: id,
          controllerId,
          turnSeq,
          controlSeq,
          ...source,
          commandId: randomUUID(),
        };
        const receipt = await publishWhiteboardEdit(provider, principal, command);
        const saved = (await records(id)).at(-1)!;
        expect(receipt).toEqual({ id, seq: saved.seq + 1, duplicate: false });
        const state = await board().read(stageId);
        expect(state).toMatchObject({ sessionId, lastSeq: boardSeq });
        // A first stroke after sign-in derives the board ID from the new owner.
        expect(state.whiteboard?.elements).toEqual(frames[boardSeq]!.elements);
        expect(saved.payload).toMatchObject({
          type: 'whiteboard_published',
          executionId,
          source,
          operationId: payload.operationId,
          sessionId,
          boardSeq,
          digest: await sha256Canonical(state.whiteboard),
        });
        expect(await publishWhiteboardEdit(provider, principal, command)).toEqual({
          ...receipt,
          duplicate: true,
        });
        expect(
          await publishWhiteboardEdit(provider, principal, { ...command, commandId: randomUUID() }),
        ).toEqual(receipt);
        if (boardSeq === 0) {
          // A handoff is no longer the last public frame once an edit commits.
          expect((await reader.deliver(pending[1], signal, async () => {})).done).toBe(false);
        }
        await controlClassroomTurn(provider, principal, id, {
          type: 'progress',
          controllerId,
          turnSeq,
          controlSeq,
          commandId: randomUUID(),
          position: null,
          frame: {
            kind: 'displayed',
            publicationSeq: receipt.seq,
            digest: await sha256Canonical(state.whiteboard),
          },
        });
      }
      // Each publication and confirmation updates the original source, in order.
      await follow(collect);
      expect(pending).toHaveLength(2 + edits.length * 2);
      for (const [i, { source }] of edits.entries()) {
        const published = pending[2 + i * 2].frame;
        const action = { kind: 'whiteboard_edit', seq: source.seq + 1, event: source.event };
        if (published.type !== 'turn') throw Error('Missing publication frame');
        const publication = { publicationSeq: published.seq };
        expect(published).toMatchObject({ type: 'turn', actions: [{ ...action, publication }] });
        expect(pending[3 + i * 2].frame).toMatchObject({
          type: 'turn',
          actions: [{ ...action, publication: { ...publication, confirmation: 'displayed' } }],
        });
      }
      for (const [i, d] of pending.entries()) {
        expect((await reader.deliver(d, signal, async () => {})).done).toBe(
          i === pending.length - 1,
        );
      }
      const snap = await reader.snapshot(await reader.current(), signal);
      expect(snap.position).toBeNull();
      expect(await provider.runtimeStore.listRecords(sessionId)).toMatchObject(
        edits.map(({ payload }, seq) => ({ seq, id: payload.operationId, payload })),
      );
      expect(
        (await records(id)).filter(({ payload }) => payload.type === 'whiteboard_published'),
      ).toHaveLength(2);

      const f = snap.fragments.find((f) => f.text === 'Finished')!;
      const next = await host({
        instanceId: id,
        control: {
          type: 'replace',
          commandId: randomUUID(),
          controllerId,
          turnSeq,
          controlSeq,
          selection,
          question: 'Next?',
          position: { seq: f.seq - 1, event: f.event, offset: f.text.length },
        },
      });
      script();
      await next.run!();
      for (const director of [true, false]) {
        expect(sent(director)).toContain('Finished');
        expect(sent(director)).not.toContain('whiteboard_published');
      }
    });

    it('rejects a large edit before recording it and can still rehearse a smaller one', async () => {
      const {
        receipt: { id },
        run,
      } = await launch('Sketch', selection);
      play(
        [delegate()],
        [call('wb_draw_code', { language: 'python', code: 'x'.repeat(33000), x: 10, y: 20 })],
        [draw()],
        'Finished',
        [call('cue_user')],
      );
      await run!();
      expect(sent(false)).toContain('nothing was written');
      const edits = (await events(id)).filter((e) => e.type === 'whiteboard_edit');
      expect(edits).toHaveLength(1);
      expect(JSON.stringify(edits)).toContain('ZPRIVATE');
      expect((await board().read(stageId)).lastSeq).toBeNull();
    });
    it('drops a stalled private attempt and pins the current board on explicit continue', async () => {
      const {
        receipt: { id },
        run,
      } = await launch('Draw', selection);
      play([delegate()], [draw()], 'Not delivered', [call('cue_user')]);
      const release = Promise.withResolvers<void>();
      const apply = fold.applyWhiteboardRuntimeOperation;
      const stalled = vi
        .spyOn(fold, 'applyWhiteboardRuntimeOperation')
        .mockImplementationOnce(async (...args) => {
          await release.promise;
          return apply(...args);
        });
      const old = run!().catch((e: unknown) => e);
      try {
        await expect
          .poll(
            async () =>
              (await events(id)).some(
                (e) => e.type === 'tool_start' && e.toolName === 'wb_draw_text',
              ),
            { timeout: 5000 },
          )
          .toBe(true);
        expect((await inspectTurn(provider, scope(id))).pendingTools).toEqual([]);
        await halt(id);
        const { state } = await externalEdit();
        const { turnSeq, controlSeq } = await inspectTurn(provider, scope(id));
        const next = await host({
          instanceId: id,
          control: {
            type: 'continue',
            controllerId: 'other',
            commandId: randomUUID(),
            turnSeq,
            controlSeq,
          },
        });
        release.resolve();
        expect(await old).toBeInstanceOf(Error);
        play([delegate()], [call('wb_read')], 'Explanation', [call('cue_user')]);
        await next.run!();
        expect((await inspectTurn(provider, scope(id))).status).toBe('generated');
        const log = await events(id);
        expect(log.filter((e) => e.type === 'whiteboard_edit')).toEqual([]);
        expect(log.filter((e) => e.type === 'whiteboard_base')).toEqual([
          expect.objectContaining({ lastSeq: null }),
          {
            type: 'whiteboard_base',
            basePin: expect.any(String),
            sessionId: state.sessionId,
            lastSeq: 0,
            digest: await sha256Canonical(state.whiteboard),
          },
        ]);
        for (const director of [true, false]) {
          expect(sent(director)).toContain('EXTERNAL');
          expect(sent(director)).not.toContain('ZPRIVATE');
          expect(sent(director)).not.toContain(state.sessionId);
        }
        expect(await board().read(stageId)).toEqual(state);
      } finally {
        release.resolve();
        stalled.mockRestore();
        await old;
      }
    });
    it.each(['whiteboard_base', 'whiteboard_edit'])(
      'stops generation if the writer loses %s',
      async (type) => {
        const {
          receipt: { id },
          run,
        } = await launch('Draw', selection);
        play([delegate()], [draw()], 'Do not announce success', [call('cue_user')]);
        // Reject the actual log write, leaving independent reads and interruption available.
        await db.query(`ALTER TABLE runtime_records ADD CONSTRAINT refuse_board
        CHECK (NOT (data->'payload'->'events' @> '[{"type":"${type}"}]'::jsonb)) NOT VALID`);
        try {
          await expect(run!()).rejects.toThrow();
          expect((await inspectTurn(provider, scope(id))).status).toBe('interrupted');
          expect(prompts.map((p) => p.source)).toEqual(
            type === 'whiteboard_base' ? [] : ['pi-chat-director', 'pi-chat-native-child'],
          );
          expect((await events(id)).some((e) => e.type === type || e.type === 'generated')).toBe(
            false,
          );
          expect((await board().read(stageId)).lastSeq).toBeNull();
        } finally {
          await db.query('ALTER TABLE runtime_records DROP CONSTRAINT refuse_board');
        }
      },
    );
  });
});
