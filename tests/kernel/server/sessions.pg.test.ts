/**
 * The `sessions` resource over the Runtime's HTTP entry on PostgreSQL: that a
 * key applies its command once, whose conversations answer, that the log is
 * read from any position without a gap or a repeat, and how little of a reply
 * the notifications name. No agent runs: the store's own calls write what one
 * would.
 */
import { randomUUID } from 'node:crypto';
import { Value } from 'typebox/value';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ authorize: vi.fn(async () => {}) }));
vi.mock('@/lib/server/model-config/runtime', async (original) => ({
  ...(await original<typeof import('@/lib/server/model-config/runtime')>()),
  assertWorkspaceModelsAuthorized: mocks.authorize,
}));
// A title would arrive on its own time and move the logs below.
vi.mock('@/lib/server/agent-runtime/conversation-title-task', () => ({
  scheduleConversationTitle: () => {},
  recoverConversationTitle: () => {},
}));

import { SessionList, SessionSnapshot, SessionStreamFrame } from '@/runtime/contract';
import {
  readFrames,
  RuntimeApiError,
  type NotificationFrame,
  type RuntimeClient,
  type SessionEvent,
  type SessionStreamFrame as Frame,
} from '@/runtime/contract/generated/sdk';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { hashRequest } from '@/lib/persistence/runtime-commands';
import { getAgentSessionMaterialStore } from '@/lib/server/agent-runtime/session-materials';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { openRunStreamsOf } from '@/lib/server/generation/run/sse';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';

import { bootKernel, framesUntil, type Kernel } from './_kernel';

const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };
const CLAIM = { leaseTtlMs: 60_000, maxAttempts: 5 };

let serial = 0;
const owner = () => `talker-${(serial += 1)}`;
const newKey = () => `key-${(serial += 1)}`;
const caughtUp = (frame: { type: string }) => frame.type === 'caught_up';
const element = {
  kind: 'slide-element' as const,
  stageId: 'stage-sea',
  sceneId: 's1',
  elementId: 'e1',
  elementType: 'text',
  label: 'Text: Tides',
};
const isEvent = (frame: Frame): frame is SessionEvent => 'phase' in frame;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('sessions over the Runtime entry', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_sessions_test');
    await getAgentSessionMaterialStore();
  }, 60_000);
  beforeEach(() => vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true'));
  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.authorize.mockReset();
  });
  afterAll(() => kernel?.close());

  const create = async (client: RuntimeClient, text = 'Explain tides') =>
    (await client.createSession({ idempotencyKey: newKey(), body: { text } })).resource.id;
  const events = async (client: RuntimeClient, id: string, afterSeq?: number) =>
    (await framesUntil<Frame>(await client.streamSessionEvents({ id, afterSeq }), caughtUp)).filter(
      isEvent,
    );
  const count = async (ownerId: string) =>
    (
      await kernel.pool.query('SELECT count(*)::int AS n FROM agent_sessions WHERE owner_id = $1', [
        ownerId,
      ])
    ).rows[0].n as number;

  /** The agent takes its next turn on the conversation. */
  async function turn(id: string) {
    const store = await getAgentSessionStore();
    const worker = `worker-${(serial += 1)}`;
    const { attempt } = (await store.claimNextSession(worker, 4242, { ...CLAIM, sessionId: id }))!;
    const emit = (type: string, data: object) =>
      store.appendRunEvent(id, worker, { ts: Date.now(), attempt, type, data });
    await emit('session_start', { workerId: worker, pid: 4242, prompt: 'Explain tides' });
    return {
      emit,
      say: (text: string) =>
        emit('message_update', {
          message: { role: 'assistant', content: [{ type: 'text', text }] },
        }),
      end: async (
        status: 'succeeded' | 'failed' = 'succeeded',
        error?: string,
        errorCode?: string,
      ) => {
        await emit('session_end', { status, error, errorCode });
        await store.finishSession(id, worker, { status, error, expectedAttempt: attempt });
      },
    };
  }

  async function asked(client: RuntimeClient, multiSelect = false) {
    const id = await create(client);
    const { emit, end } = await turn(id);
    const options = [
      { id: 'a', label: 'Basic', recommended: true },
      { id: 'b', label: 'Advanced' },
    ];
    const question = { question: 'Which level?', options, ...(multiSelect ? { multiSelect } : {}) };
    const questionSeq = (await emit('user_question', question))!;
    await end();
    return { id, questionSeq, question };
  }

  it('is a feature only where the agent is enabled', async () => {
    expect((await kernel.local.getCapabilities()).features).toContain('sessions');
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'false');
    expect((await kernel.local.getCapabilities()).features).not.toContain('sessions');
    const refused = { status: 501, code: 'NOT_IMPLEMENTED' };
    expect(await refusal(kernel.local.listSessions())).toEqual(refused);
    expect(await refusal(create(kernel.local))).toEqual(refused);
  });

  it('starts a conversation, whose list entry, snapshot and log agree', async () => {
    const client = kernel.as(owner());
    const body = { text: `  ${'Tides '.repeat(100)}`, locale: 'en-US' };
    const receipt = await client.createSession({ idempotencyKey: 'create', body });
    const { id } = receipt.resource;
    expect(receipt).toEqual({
      idempotencyKey: 'create',
      duplicate: false,
      resource: { type: 'session', id: expect.any(String) },
      seq: 2,
    });

    const entry = {
      id,
      title: null,
      prompt: body.text.trim().slice(0, 300),
      status: 'queued',
      awaitingAnswer: false,
      courseId: expect.stringMatching(/^stage-/),
      existingCourse: false,
      createdAt: expect.any(Number),
      activityAt: expect.any(Number),
    };
    const list = await client.listSessions();
    expect(Value.Check(SessionList, list)).toBe(true);
    expect(list).toEqual({ sessions: [{ ...entry, seq: 1 }] });
    const snapshot = await client.getSessionSnapshot({ id });
    expect(Value.Check(SessionSnapshot, snapshot)).toBe(true);
    // No worker has said it is there, so none is free.
    expect(snapshot).toEqual({ ...entry, seq: 2, cancelRequested: false, queueWait: true });
    expect((await events(client, id)).map(({ seq, type }) => [seq, type])).toEqual([
      [1, 'session_updated'],
      [2, 'user_message'],
    ]);
    expect((await events(client, id, 1))[0]!.data).toMatchObject({ text: body.text.trim() });
  });

  it('applies a command once per key, whatever would refuse it by then', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const course = await client.createCourse({ idempotencyKey: newKey(), body: { name: 'Sea' } });
    const courseId = course.resource.id;
    const body = { text: 'Add a page', courseId };
    const start = () => client.createSession({ idempotencyKey: 'once', body });
    const receipts = await Promise.all(Array.from({ length: 5 }, start));
    expect(new Set(receipts.map(({ resource }) => resource.id)).size).toBe(1);
    expect(receipts.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
    expect(await count(ownerId)).toBe(1);
    const { id } = receipts[0]!.resource;
    expect((await client.getSessionSnapshot({ id })).courseId).toBe(courseId);

    const message = { id, idempotencyKey: 'send', body: { text: 'And a quiz' } };
    const sent = await client.sendSessionMessage(message);
    mocks.authorize.mockRejectedValue(new ModelAuthorizationError());
    await client.deleteCourse({ id: courseId, idempotencyKey: newKey() });
    expect(await start()).toEqual({ ...receipts[0], duplicate: true });
    expect(await client.sendSessionMessage(message)).toEqual({ ...sent, duplicate: true });
    const forbidden = { status: 403, code: 'PROVIDER_DISABLED' };
    expect(await refusal(create(client))).toEqual(forbidden);
    expect(await refusal(client.sendSessionMessage({ ...message, idempotencyKey: 'x' }))).toEqual(
      forbidden,
    );
    mocks.authorize.mockReset();
    // The refused key is free, and an accepted one is not another command's.
    expect((await client.sendSessionMessage({ ...message, idempotencyKey: 'x' })).duplicate).toBe(
      false,
    );
    expect(await refusal(client.cancelSession({ id, idempotencyKey: 'send' }))).toEqual({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  it('knows a start again that was recorded before element references could be sent', async () => {
    const [ownerId, idempotencyKey] = [owner(), newKey()];
    const start = () =>
      kernel.as(ownerId).createSession({ idempotencyKey, body: { text: 'Teach tides' } });
    const { resource } = await start();
    const recorded = { text: 'Teach tides', materialIds: [], courseRefs: [] };
    await kernel.pool.query(
      'UPDATE runtime_commands SET request_hash = $2 WHERE idempotency_key = $1',
      [idempotencyKey, hashRequest(['create', null, recorded])],
    );
    expect(await start()).toMatchObject({ duplicate: true, resource });
  });

  it('refuses what a conversation cannot be started with, and starts none', async () => {
    const [ownerId, other] = [owner(), owner()];
    const client = kernel.as(ownerId);
    const course = await kernel
      .as(other)
      .createCourse({ idempotencyKey: newKey(), body: { name: 'Deleted' } });
    await kernel.as(other).deleteCourse({ id: course.resource.id, idempotencyKey: newKey() });
    const start = (body: object) =>
      refusal(client.createSession({ idempotencyKey: 'k', body: { text: 'Hi', ...body } }));
    const missing = { status: 404, code: 'COURSE_NOT_FOUND' };
    expect(await start({ courseId: course.resource.id })).toEqual(missing);
    expect(await start({ courseId: 'stage-nowhere' })).toEqual(missing);
    expect(await start({ materialIds: ['mat-nowhere'] })).toEqual({
      status: 404,
      code: 'MATERIAL_NOT_FOUND',
    });
    expect(await start({ skill: 'nowhere' })).toEqual({ status: 400, code: 'UNKNOWN_SKILL' });
    const ref = (n: number) => ({ kind: 'course', stageId: `c${n}`, title: 'C' });
    for (const body of [
      { text: ' ' },
      { text: 'a\0b' },
      { courseRefs: [0, 1, 2, 3, 4, 5].map(ref) },
      { courseRefs: [{ ...ref(1), more: 1 }] },
      // An element is one of the course the conversation works on.
      { elementRefs: [element] },
      { elementRefs: [{ ...element, more: 1 }], courseId: 'stage-nowhere' },
    ]) {
      expect(await start(body)).toEqual({ status: 400, code: 'INVALID_REQUEST' });
    }
    expect(await count(ownerId)).toBe(0);
  });

  it('starts with what the first message holds, words or not, and is known by it', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const courseId = (
      await client.createCourse({ idempotencyKey: newKey(), body: { name: 'Sea' } })
    ).resource.id;
    for (const [id, name] of [
      ['mat-b', 'Tides.pdf'],
      ['mat-a', 'Moon.png'],
    ]) {
      await kernel.pool.query(
        `INSERT INTO owner_material (id, owner_id, kind, original_name, bytes, oss_key, status, created_at)
         VALUES ($1 || $2, $2, 'source', $3, 1, $1, 'ready', 1)`,
        [id, ownerId, name],
      );
    }
    const materialIds = [`mat-b${ownerId}`, `mat-a${ownerId}`];
    const start = async (body: object) => {
      const receipt = await client.createSession({
        idempotencyKey: newKey(),
        body: { text: ' ', ...body },
      });
      const { id } = receipt.resource;
      const { prompt, existingCourse } = await client.getSessionSnapshot({ id });
      const listed = (await client.listSessions()).sessions.find((session) => session.id === id)!;
      expect({ ...listed }).toMatchObject({ prompt, existingCourse });
      const message = (await events(client, id)).find(({ type }) => type === 'user_message')!;
      return { prompt, existingCourse, message: message.data };
    };

    expect(await start({ materialIds })).toMatchObject({
      prompt: 'Tides.pdf, Moon.png',
      existingCourse: false,
      message: { text: '', materials: [{ originalName: 'Tides.pdf' }, {}] },
    });
    expect(await start({ courseId, elementRefs: [element] })).toMatchObject({
      prompt: 'Text: Tides',
      existingCourse: true,
      message: { text: '', elementRefs: [element] },
    });
    // The words win, whatever comes with them.
    expect(
      await start({ courseId, text: 'Shorter', materialIds, elementRefs: [element] }),
    ).toMatchObject({
      prompt: 'Shorter',
      existingCourse: true,
      message: { text: 'Shorter', elementRefs: [element] },
    });
  });

  it('takes the same first message as any later one', async () => {
    const client = kernel.as(owner());
    const courseId = (
      await client.createCourse({ idempotencyKey: newKey(), body: { name: 'Sea' } })
    ).resource.id;
    const id = await create(client);
    const empty = { status: 400, code: 'INVALID_REQUEST' };
    const outcome = (call: Promise<unknown>) =>
      call.then(
        () => 'accepted',
        ({ status, code }: RuntimeApiError) => ({ status, code }),
      );
    for (const [body, expected] of [
      [{ text: ' ' }, empty],
      [{ text: ' ', courseRefs: [{ kind: 'course', stageId: 'c', title: 'C' }] }, empty],
      [{ text: ' ', elementRefs: [] }, empty],
      [{ text: ' ', elementRefs: [element] }, 'accepted'],
      [{ text: 'a\0b', elementRefs: [element] }, empty],
      [
        {
          text: 'Hi',
          elementRefs: Array.from({ length: 11 }, (_, n) => ({ ...element, elementId: `e${n}` })),
        },
        empty,
      ],
    ] as const) {
      const idempotencyKey = newKey();
      expect(
        await outcome(
          client.createSession({ idempotencyKey, body: { ...body, courseId } as never }),
        ),
      ).toEqual(expected);
      expect(
        await outcome(
          client.sendSessionMessage({ id, idempotencyKey: newKey(), body: body as never }),
        ),
      ).toEqual(expected);
    }
  });

  it('keeps what a conversation from before says of its course', async () => {
    const ownerId = owner();
    const store = await getAgentSessionStore();
    const old = async (existingCourse: boolean) =>
      (await store.createSession({ ownerId, prompt: 'Old', stageId: 'stage-old', existingCourse }))
        .id;
    const [beside, made] = [await old(true), await old(false)];
    await kernel.pool.query(
      'UPDATE agent_sessions SET summary_seq = 0 WHERE id = ANY($1::text[])',
      [[beside, made]],
    );
    const { sessions } = await kernel.as(ownerId).listSessions();
    expect(Object.fromEntries(sessions.map((entry) => [entry.id, entry.existingCourse]))).toEqual({
      [beside]: true,
      [made]: false,
    });
  });

  it('answers a question once, in the words of its options', async () => {
    const client = kernel.as(owner());
    const { id, questionSeq, question } = await asked(client, true);
    const waiting = await client.getSessionSnapshot({ id });
    expect(Value.Check(SessionSnapshot, waiting)).toBe(true);
    expect(waiting).toMatchObject({
      status: 'succeeded',
      awaitingAnswer: true,
      question: { ...question, seq: questionSeq },
    });

    const answer = (body: object) =>
      client.answerSessionQuestion({
        id,
        idempotencyKey: newKey(),
        body: { questionSeq, source: 'option', ...body },
      });
    const misfit = { status: 400, code: 'INVALID_ANSWER' };
    expect(await refusal(answer({ optionIds: ['c'] }))).toEqual(misfit);
    expect(await refusal(answer({}))).toEqual(misfit);
    const both = await Promise.allSettled([1, 2].map(() => answer({ optionIds: ['b', 'a'] })));
    const accepted = both.flatMap((each) => (each.status === 'fulfilled' ? [each.value] : []));
    expect(accepted).toHaveLength(1);
    const closed = { status: 409, code: 'QUESTION_CLOSED' };
    expect(await refusal(answer({ optionIds: ['a'] }))).toEqual(closed);

    const [said] = await events(client, id, accepted[0]!.seq - 1);
    expect(said).toMatchObject({
      seq: accepted[0]!.seq,
      type: 'user_message',
      data: { text: 'Basic、Advanced', questionAnswer: { questionSeq, optionIds: ['a', 'b'] } },
    });
    const after = await client.getSessionSnapshot({ id });
    expect(after).toMatchObject({ status: 'queued', awaitingAnswer: false });
    expect(after).not.toHaveProperty('question');
  });

  it('lets a message answer the question, and stops, renames and deletes with the log’s seq', async () => {
    const client = kernel.as(owner());
    const { id, questionSeq } = await asked(client);
    const act = () => ({ id, idempotencyKey: newKey() });
    const idle = { status: 409, code: 'SESSION_NOT_ACTIVE' };
    expect(await refusal(client.cancelSession(act()))).toEqual(idle);
    const { seq } = await client.sendSessionMessage({ ...act(), body: { text: 'Neither' } });
    expect((await events(client, id, seq - 1)).map(({ type }) => type)).toEqual([
      'user_message',
      'session_updated',
    ]);
    const late = { questionSeq, source: 'option' as const, optionIds: ['a'] };
    expect(await refusal(client.answerSessionQuestion({ ...act(), body: late }))).toEqual({
      status: 409,
      code: 'QUESTION_CLOSED',
    });

    const newest = async () => (await events(client, id)).at(-1)!;
    const stopped = await client.cancelSession(act());
    expect(await newest()).toMatchObject({
      seq: stopped.seq,
      type: 'session_updated',
      data: { cancelRequested: true },
    });
    for (const title of [' Moon ', null]) {
      const renamed = await client.renameSession({ ...act(), body: { title } });
      const now = title?.trim() ?? null;
      expect(await newest()).toMatchObject({ seq: renamed.seq, data: { title: now } });
      expect((await client.getSessionSnapshot({ id })).title).toBe(now);
      expect((await client.listSessions()).sessions[0]!.seq).toBe(renamed.seq);
    }
    const before = await newest();
    const key = newKey();
    const removed = await client.deleteSession({ id, idempotencyKey: key });
    expect(removed.seq).toBe(before.seq + 1);
    expect(await client.deleteSession({ id, idempotencyKey: key })).toEqual({
      ...removed,
      duplicate: true,
    });
    expect((await client.listSessions()).sessions).toEqual([]);
  });

  it('says why a turn failed', async () => {
    const client = kernel.as(owner());
    const id = await create(client);
    await (await turn(id)).end('failed', 'The model is gone', 'PROVIDER_NOT_FOUND');
    expect(await client.getSessionSnapshot({ id })).toMatchObject({
      status: 'failed',
      error: { message: 'The model is gone', errorCode: 'PROVIDER_NOT_FOUND' },
      queueWait: false,
    });
  });

  it('answers one 404 for another owner’s, a missing, a deleted and a project-learning one', async () => {
    const [mine, other] = [owner(), owner()];
    const client = kernel.as(mine);
    const deleted = await create(client);
    await client.deleteSession({ id: deleted, idempotencyKey: newKey() });
    const learning = `pbl-role-${randomUUID()}`;
    await (
      await getAgentSessionStore()
    ).createSession({ id: learning, ownerId: mine, prompt: 'Role' });
    const ids = [await create(kernel.as(other)), randomUUID(), deleted, learning];
    const command = (path: string, body?: object) =>
      [
        path,
        {
          method: 'POST',
          headers: { 'idempotency-key': 'k', 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        },
      ] as const;
    for (const [path, init] of [
      ['snapshot', {}],
      ['events', {}],
      command('send', { text: 'Hi' }),
      command('answer', { questionSeq: 1, source: 'option', optionIds: ['a'] }),
      command('cancel'),
      command('rename', { title: 'Mine' }),
      command('delete'),
    ] as const) {
      const answers = await Promise.all(
        ids.map(async (id) => {
          const response = await kernel.fetch(mine, `/v1/sessions/${id}/${path}`, init);
          return { status: response.status, body: await response.text() };
        }),
      );
      expect(answers[0]).toMatchObject({ status: 404 });
      expect(JSON.parse(answers[0]!.body).error.code).toBe(NOT_FOUND.code);
      for (const answer of answers) expect(answer).toEqual(answers[0]);
    }
    expect((await client.listSessions()).sessions).toEqual([]);
    expect(openRunStreamsOf(mine)).toBe(0);
  });

  it('pages through the conversations, the last active first', async () => {
    const client = kernel.as(owner());
    const ids: string[] = [];
    for (let n = 0; n < 7; n += 1) ids.push(await create(client, `Number ${n}`));
    // Several at one instant, which has microseconds a page must not lose.
    await kernel.pool.query(
      `UPDATE agent_sessions SET activity_at = '2026-01-01T00:00:00.123456Z' WHERE id = ANY($1)`,
      [ids.slice(0, 5)],
    );
    await client.sendSessionMessage({
      id: ids[2]!,
      idempotencyKey: newKey(),
      body: { text: 'Again' },
    });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await client.listSessions({ limit: 2, cursor });
      seen.push(...page.sessions.map(({ id }) => id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(4);
    expect(seen.slice(0, 3)).toEqual([ids[2], ids[6], ids[5]]);
    expect([...seen].sort()).toEqual([...ids].sort());
    for (const bad of ['x', Buffer.from('["1","a"]').toString('base64url')]) {
      expect(await refusal(client.listSessions({ cursor: bad }))).toEqual({
        status: 400,
        code: 'INVALID_REQUEST',
      });
    }
  });

  it('goes on from any position of the log, without a gap or a repeat', async () => {
    const client = kernel.as(owner());
    const id = await create(client);
    const { emit, say, end } = await turn(id);
    for (const word of ['The', 'The moon', 'The moon pulls', 'The moon pulls water']) {
      await say(word);
    }
    await emit('message_end', { message: { role: 'assistant', content: [] } });
    await emit('tool_execution_start', { toolCallId: 't', toolName: 'web_search', args: {} });
    await end();
    const { rows } = await kernel.pool.query<{ seq: number; type: string }>(
      'SELECT seq, type FROM agent_session_events WHERE session_id = $1 ORDER BY seq',
      [id],
    );
    const updates = rows.filter(({ type }) => type === 'message_update').map(({ seq }) => seq);
    for (let after = 0; after <= rows.length; after += 1) {
      const response = await client.streamSessionEvents({ id, afterSeq: after });
      const frames = await framesUntil<Frame>(response, caughtUp);
      for (const frame of frames) expect(Value.Check(SessionStreamFrame, frame)).toBe(true);
      // All but the updates a later one has overtaken: the first left and the last are sent.
      const left = updates.filter((seq) => seq > after);
      const expected = rows.filter(
        ({ seq, type }) =>
          seq > after && (type !== 'message_update' || seq === left[0] || seq === left.at(-1)),
      );
      expect(frames.filter(isEvent).map(({ seq, type }) => ({ seq, type }))).toEqual(expected);
      expect(frames.at(-1)).toEqual({ type: 'caught_up', from: after, seq: rows.length });
    }
    // Which process ran the turn is not told.
    const start = (await events(client, id)).find(({ type }) => type === 'session_start')!;
    expect(start.data).toEqual({ prompt: 'Explain tides' });
  });

  it('reads every page of a long log once, and sends all of it', async () => {
    const client = kernel.as(owner());
    const id = await create(client);
    await kernel.pool.query(
      `INSERT INTO agent_session_events (session_id, seq, ts, attempt, type, data)
       SELECT $1, n, n, 1, 'trace', '{}' FROM generate_series(3, 1400) AS n`,
      [id],
    );
    const reads = vi.spyOn(await getAgentSessionStore(), 'readEventsAfterForReplay');
    const log = await events(client, id);
    expect(log.map(({ seq }) => seq)).toEqual(Array.from({ length: 1400 }, (_, n) => n + 1));
    // The last read looks for what was written since.
    expect(reads.mock.calls.map(([, after]) => after)).toEqual([0, 500, 1000, 1400]);
    reads.mockRestore();
  });

  it('misses nothing while the agent writes and the client keeps losing its connection', async () => {
    const client = kernel.as(owner());
    const id = await create(client);
    const { emit, end } = await turn(id);
    let connections = 0;
    const seen: SessionEvent[] = [];
    const follow = async () => {
      for (;;) {
        connections += 1;
        const response = await client.streamSessionEvents({ id, afterSeq: seen.at(-1)?.seq });
        let read = 0;
        for await (const frame of readFrames<Frame>(response)) {
          if (!isEvent(frame)) continue;
          seen.push(frame);
          if (frame.type === 'session_updated' && frame.data.status === 'succeeded') return;
          if ((read += 1) === 7) break;
        }
      }
    };
    const following = follow();
    for (let n = 0; n < 60; n += 1) await emit('trace', { n });
    await end();
    await following;
    const { rows } = await kernel.pool.query<{ seq: number }>(
      'SELECT seq FROM agent_session_events WHERE session_id = $1 ORDER BY seq',
      [id],
    );
    expect(connections).toBeGreaterThan(5);
    expect(seen.map(({ seq }) => seq)).toEqual(rows.map(({ seq }) => seq));
  });

  it('ends the stream of a conversation that is deleted or claimed away', async () => {
    const [anonymous, account] = [`anon:${randomUUID()}`, owner()];
    const client = kernel.as(anonymous);
    const [gone, moved] = [await create(client), await create(client)];
    const rest = async (id: string) => {
      const frames: Frame[] = [];
      const response = await client.streamSessionEvents({ id, afterSeq: 2 });
      for await (const frame of readFrames<Frame>(response)) frames.push(frame);
      return frames;
    };
    const streams = [rest(gone), rest(moved)];
    await vi.waitFor(() => expect(openRunStreamsOf(anonymous)).toBe(2));
    const { seq } = await client.deleteSession({ id: gone, idempotencyKey: newKey() });
    expect((await streams[0]!).at(-1)).toMatchObject({ seq, data: { deleted: true } });

    await claimOwner(anonymous, account, { toKind: 'user' });
    await kernel.as(account).sendSessionMessage({
      id: moved,
      idempotencyKey: newKey(),
      body: { text: 'For the account only' },
    });
    expect((await streams[1]!).filter(isEvent)).toEqual([]);
    expect((await kernel.as(account).listSessions()).sessions.map(({ id }) => id)).toEqual([moved]);
    await vi.waitFor(() => expect(openRunStreamsOf(anonymous)).toBe(0));
  }, 20_000);

  it('announces a long reply when it starts and ends, not while it is written', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const [id, old] = [await create(client), await create(client)];
    await (
      await getAgentSessionStore()
    ).createSession({ id: `pbl-role-${randomUUID()}`, ownerId, prompt: 'Role' });
    // As one from before its changes were recorded.
    await kernel.pool.query('UPDATE agent_sessions SET summary_seq = 0 WHERE id = $1', [old]);

    const began = performance.now();
    const named: number[] = [];
    let ended = Infinity;
    const response = await client.streamNotifications({});
    const live = (async () => {
      for await (const frame of readFrames<NotificationFrame>(response)) {
        // What it had before is no news.
        if (frame.type === 'caught_up') expect(frame).toMatchObject({ from: 0, seq: 0 });
        if (frame.type !== 'resource_changed') continue;
        expect(frame.resource).toEqual({ type: 'session', id });
        named.push(frame.resourceSeq);
        if (frame.resourceSeq >= ended) return;
      }
    })();
    const { say, end } = await turn(id);
    for (let n = 0; n < 200; n += 1) await say('word '.repeat(n));
    await end();
    ended = (await client.listSessions()).sessions.find((session) => session.id === id)!.seq;
    if (named.at(-1) !== ended) await live;
    expect((await client.getSessionSnapshot({ id })).seq).toBeGreaterThan(200);
    expect(named.length).toBeLessThanOrEqual(2);
    expect(named.at(-1)).toBe(ended);
    // Woken by the change, not found by the poll.
    expect(performance.now() - began).toBeLessThan(5_000);
    await response.body?.cancel().catch(() => {});
  });
});
