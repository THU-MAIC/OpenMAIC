/**
 * What the conversation routes and the delete action answer, whole, on a real
 * PostgreSQL. The page in the browser may be older than the server, so these
 * answers may not change while the routes exist.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { AgentSessionMeta } from '@openmaic/storage';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ cookie: '', titled: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ cookie: mocks.cookie }),
  cookies: async () => ({
    get: () => ({ value: mocks.cookie.slice('anonymous_id='.length) }),
    set: () => {},
  }),
}));
vi.mock('@/lib/server/agent-runtime/conversation-title-task', () => ({
  scheduleConversationTitle: mocks.titled,
  recoverConversationTitle: () => {},
}));

import { PATCH } from '@/app/api/agent/sessions/[id]/route';
import { POST as cancel } from '@/app/api/agent/sessions/[id]/cancel/route';
import { POST as send } from '@/app/api/agent/sessions/[id]/messages/route';
import { POST as create } from '@/app/api/agent/sessions/route';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { getAgentSessionMaterialStore } from '@/lib/server/agent-runtime/session-materials';
import { deleteWorkspaceSession } from '@/lib/workbench/workspace-actions';

import { bootKernel, type Kernel } from '../kernel/server/_kernel';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

describe.skipIf(!process.env.PG_CONTRACT_URL)('conversation routes on PostgreSQL', () => {
  let kernel: Kernel;
  let pool: Pool;
  let owner = '';

  beforeAll(async () => {
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    kernel = await bootKernel('openmaic_session_routes_test');
    pool = kernel.pool;
    await getAgentSessionMaterialStore();
  }, 60_000);

  afterAll(async () => {
    await kernel?.close();
    vi.unstubAllEnvs();
  }, 60_000);

  beforeEach(() => {
    mocks.titled.mockClear();
    as(`anon:${randomUUID()}`);
  });

  function as(ownerId: string) {
    owner = ownerId;
    mocks.cookie = `anonymous_id=${ownerId.slice('anon:'.length)}`;
  }

  const request = (method: string, body: unknown) =>
    new NextRequest('http://localhost/api/agent/sessions', {
      method,
      headers: { 'content-type': 'application/json', cookie: mocks.cookie },
      body: JSON.stringify(body),
    });
  const at = (id: string) => ({ params: Promise.resolve({ id }) });

  /** The answer with everything a run makes up replaced, field order kept. */
  async function answer(pending: Response | Promise<Response>): Promise<string[]> {
    const response = await pending;
    const fixed = (value: string) =>
      value
        .replaceAll(owner.slice('anon:'.length), '<owner>')
        .replaceAll(new RegExp(UUID, 'g'), '<id>')
        .replaceAll(/stage-[0-9a-f]{8}\b/g, 'stage-<id>')
        .replaceAll(/\b1\d{12}(\.\d+)?\b/g, '<time>')
        .replace(/installed: [^"]*/, 'installed: <skills>');
    return [
      `${response.status}`,
      ...[...response.headers].map(([name, value]) => fixed(`${name}: ${value}`)).sort(),
      fixed(await response.text()),
    ];
  }

  async function newSession(status: AgentSessionMeta['status'] = 'succeeded') {
    const store = await getAgentSessionStore();
    const { id } = await store.createSession({
      ownerId: owner,
      prompt: 'Tides',
      status: status === 'queued' ? 'queued' : 'succeeded',
    });
    if (status === 'failed' || status === 'cancelled') {
      await pool.query('UPDATE agent_sessions SET status = $2 WHERE id = $1', [id, status]);
    }
    return id;
  }

  async function material(id: string, { ownerId = owner, deleted = false } = {}) {
    const unique = `${id}-${randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO owner_material
         (id, owner_id, kind, mime, bytes, original_name, oss_key, sha256, status, created_at,
          retention, deleted_at)
       VALUES ($1, $2, 'source', 'application/pdf', 3, 'tides.pdf', $1, 'x', 'ready', 1, 'library', $3)`,
      [unique, ownerId, deleted ? 2 : null],
    );
    return unique;
  }

  const messages = async (id: string) =>
    (
      await pool.query<{ data: Record<string, unknown> }>(
        `SELECT data - 'clientRequestId' AS data FROM agent_session_events
          WHERE session_id = $1 AND type = 'user_message' ORDER BY seq`,
        [id],
      )
    ).rows.map((row) => row.data);

  const courseRefs = [{ kind: 'course', stageId: 'stage-2', title: 'Moon' }];

  it('answers a create', async () => {
    expect(await answer(create(request('POST', { prompt: ' Tides ' })))).toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","ownerId":"anon:<owner>","prompt":"Tides","stageId":"stage-<id>","origin":"http://localhost","existingCourse":false,"status":"queued","attempt":0,"deliveredUserMessageSeq":0,"createdAt":<time>,"updatedAt":<time>,"queueWait":true}",
      ]
    `);
    expect(await answer(create(request('POST', { prompt: 'Tides', courseRefs, locale: 'ja-JP' }))))
      .toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","ownerId":"anon:<owner>","prompt":"Tides","stageId":"stage-<id>","origin":"http://localhost","locale":"ja-JP","existingCourse":false,"status":"queued","attempt":0,"deliveredUserMessageSeq":0,"createdAt":<time>,"updatedAt":<time>,"queueWait":true,"courseRefs":[{"kind":"course","stageId":"stage-2","title":"Moon"}]}",
      ]
    `);
    const bound = await material('mat');
    const response = await create(request('POST', { prompt: 'Read', materialIds: [bound] }));
    expect(await answer(response.clone())).toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","ownerId":"anon:<owner>","prompt":"Read","stageId":"stage-<id>","origin":"http://localhost","existingCourse":false,"status":"queued","attempt":0,"deliveredUserMessageSeq":0,"createdAt":<time>,"updatedAt":<time>,"queueWait":true}",
      ]
    `);
    expect(await messages((await response.json()).id)).toEqual([
      {
        text: 'Read',
        delivery: 'queued',
        materials: [
          { materialId: bound, originalName: 'tides.pdf', mime: 'application/pdf', bytes: 3 },
        ],
      },
    ]);
    expect(mocks.titled).toHaveBeenCalledTimes(3);
  });

  it('answers a create for an existing course', async () => {
    const course = { existingCourse: true, stageId: 'stage-1' };
    expect(await answer(create(request('POST', course)))).toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","ownerId":"anon:<owner>","prompt":"stage-1","stageId":"stage-1","origin":"http://localhost","existingCourse":true,"status":"succeeded","attempt":0,"deliveredUserMessageSeq":0,"createdAt":<time>,"updatedAt":<time>,"queueWait":true}",
      ]
    `);
    expect(await answer(create(request('POST', { ...course, courseRefs })))).toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","ownerId":"anon:<owner>","prompt":"stage-1","stageId":"stage-1","origin":"http://localhost","existingCourse":true,"status":"queued","attempt":0,"deliveredUserMessageSeq":0,"createdAt":<time>,"updatedAt":<time>,"queueWait":true,"courseRefs":[{"kind":"course","stageId":"stage-2","title":"Moon"}]}",
      ]
    `);
    expect(mocks.titled).not.toHaveBeenCalled();
    expect(await answer(create(request('POST', { ...course, prompt: 'Compare', courseRefs }))))
      .toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","ownerId":"anon:<owner>","prompt":"Compare","stageId":"stage-1","origin":"http://localhost","existingCourse":true,"status":"queued","attempt":0,"deliveredUserMessageSeq":0,"createdAt":<time>,"updatedAt":<time>,"queueWait":true,"courseRefs":[{"kind":"course","stageId":"stage-2","title":"Moon"}]}",
      ]
    `);
    expect(mocks.titled).toHaveBeenCalledOnce();
  });

  it('answers a create it refuses', async () => {
    const foreign = await material('mat', { ownerId: `anon:${randomUUID()}` });
    const deleted = await material('mat', { deleted: true });
    const ready = await material('mat');
    const refused = [
      await answer(create(request('POST', { prompt: 'Read', materialIds: [ready, foreign] }))),
      await answer(create(request('POST', { prompt: 'Read', materialIds: [ready, deleted] }))),
    ];
    expect(refused[1]).toEqual(refused[0]);
    expect(refused[0]).toMatchInlineSnapshot(`
      [
        "404",
        "content-type: text/plain;charset=UTF-8",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "Not found",
      ]
    `);
    expect(await answer(create(request('POST', { prompt: 'Tides', skill: 'no-such-skill' }))))
      .toMatchInlineSnapshot(`
      [
        "400",
        "content-type: text/plain;charset=UTF-8",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"success":false,"errorCode":"INVALID_REQUEST","error":"unknown skill \\"no-such-skill\\"; installed: <skills>"}",
      ]
    `);
    expect(await answer(create(request('POST', { prompt: ' ' })))).toMatchInlineSnapshot(`
      [
        "400",
        "content-type: application/json",
        "{"success":false,"errorCode":"MISSING_REQUIRED_FIELD","error":"prompt is required"}",
      ]
    `);
    expect(await (await getAgentSessionStore()).listSessionsByOwner(owner)).toEqual([]);
    expect(mocks.titled).not.toHaveBeenCalled();
  });

  it('answers a message', async () => {
    const id = await newSession();
    expect(await answer(send(request('POST', { text: ' More ' }), at(id)))).toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","message":{"seq":2,"text":"More","delivery":"queued"},"elementRefsAccepted":false,"courseRefsAccepted":false}",
      ]
    `);
    const elementRefs = [
      {
        kind: 'slide-element',
        stageId: 'stage-1',
        sceneId: 's1',
        elementId: 'e1',
        elementType: 'text',
        label: 'Text',
      },
    ];
    expect(await answer(send(request('POST', { text: 'Move', elementRefs, courseRefs }), at(id))))
      .toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","message":{"seq":4,"text":"Move","delivery":"queued"},"elementRefsAccepted":true,"courseRefsAccepted":true}",
      ]
    `);
    mocks.titled.mockClear();
    const bound = await material('mat');
    expect(await answer(send(request('POST', { materialIds: [bound] }), at(id))))
      .toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","message":{"seq":5,"text":"","delivery":"queued"},"elementRefsAccepted":false,"courseRefsAccepted":false}",
      ]
    `);
    expect(mocks.titled).not.toHaveBeenCalled();
    expect((await messages(id)).at(-1)).toEqual({
      text: '',
      delivery: 'queued',
      materials: [
        { materialId: bound, originalName: 'tides.pdf', mime: 'application/pdf', bytes: 3 },
      ],
    });
  });

  it('answers a message it refuses', async () => {
    const id = await newSession();
    const foreign = await material('mat', { ownerId: `anon:${randomUUID()}` });
    const deleted = await material('mat', { deleted: true });
    const ready = await material('mat');
    const refused = [
      await answer(send(request('POST', { text: 'a', materialIds: [ready, foreign] }), at(id))),
      await answer(send(request('POST', { text: 'a', materialIds: [ready, deleted] }), at(id))),
      await answer(send(request('POST', { text: 'a' }), at(randomUUID()))),
      await answer(send(request('POST', { text: '' }), at(randomUUID()))),
      await answer(send(request('POST', { text: 'a' }), at('pbl-role-1'))),
    ];
    expect(new Set(refused.map((lines) => lines.join('\n'))).size).toBe(1);
    expect(refused[0]).toMatchInlineSnapshot(`
      [
        "404",
        "content-type: text/plain;charset=UTF-8",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "Not found",
      ]
    `);
    expect(await answer(send(request('POST', { text: '' }), at(id)))).toMatchInlineSnapshot(`
      [
        "400",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"success":false,"errorCode":"MISSING_REQUIRED_FIELD","error":"text is required"}",
      ]
    `);
    expect(await messages(id)).toEqual([]);
  });

  it('accepts a message for a question that is closed as an ordinary message', async () => {
    const id = await newSession();
    const store = await getAgentSessionStore();
    const questionSeq = await store.appendControlEvent(id, {
      ts: 1,
      type: 'user_question',
      data: { question: 'Which level?' },
    });
    const questionAnswer = { questionSeq, source: 'free_text' };
    const first = await answer(send(request('POST', { text: 'Basic', questionAnswer }), at(id)));
    const second = await answer(send(request('POST', { text: 'Hard', questionAnswer }), at(id)));
    expect(first).toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","message":{"seq":4,"text":"Basic","delivery":"queued"},"elementRefsAccepted":false,"courseRefsAccepted":false}",
      ]
    `);
    expect(second).toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","message":{"seq":6,"text":"Hard","delivery":"queued"},"elementRefsAccepted":false,"courseRefsAccepted":false}",
      ]
    `);
    expect(await messages(id)).toEqual([
      { text: 'Basic', delivery: 'queued', questionAnswer },
      { text: 'Hard', delivery: 'queued', questionAnswer },
    ]);
  });

  it('answers a rename', async () => {
    const id = await newSession();
    expect(await answer(PATCH(request('PATCH', { title: '  Spring   tides ' }), at(id))))
      .toMatchInlineSnapshot(`
      [
        "200",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"title":"Spring   tides"}",
      ]
    `);
    expect(await answer(PATCH(request('PATCH', { title: null }), at(id)))).toMatchInlineSnapshot(`
      [
        "200",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"title":null}",
      ]
    `);
    expect(await answer(PATCH(request('PATCH', {}), at(id)))).toMatchInlineSnapshot(`
      [
        "400",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"success":false,"errorCode":"MISSING_REQUIRED_FIELD","error":"title is required"}",
      ]
    `);
    expect(await answer(PATCH(request('PATCH', { title: 'x' }), at(randomUUID()))))
      .toMatchInlineSnapshot(`
      [
        "404",
        "content-type: text/plain;charset=UTF-8",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "Not found",
      ]
    `);
  });

  it('answers a cancel', async () => {
    const id = await newSession('queued');
    const first = await answer(cancel(request('POST', {}), at(id)));
    expect(first).toMatchInlineSnapshot(`
      [
        "202",
        "content-type: application/json",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "{"id":"<id>","cancelRequested":true}",
      ]
    `);
    expect(await answer(cancel(request('POST', {}), at(id)))).toEqual(first);
    for (const status of ['succeeded', 'failed', 'cancelled'] as const) {
      const [code, ...rest] = await answer(
        cancel(request('POST', {}), at(await newSession(status))),
      );
      expect(code).toBe('409');
      expect(rest.at(-1)).toBe(
        `{"code":"SESSION_ALREADY_TERMINAL","status":"${status}","error":"session is already ${status}"}`,
      );
    }
    expect(await answer(cancel(request('POST', {}), at(randomUUID())))).toMatchInlineSnapshot(`
      [
        "404",
        "content-type: text/plain;charset=UTF-8",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "Not found",
      ]
    `);
  });

  it('answers a delete', async () => {
    const id = await newSession();
    const mine = owner;
    as(`anon:${randomUUID()}`);
    expect(await deleteWorkspaceSession(id)).toEqual({ deleted: false });
    as(mine);
    expect(await deleteWorkspaceSession(` ${id} `)).toEqual({ deleted: true });
    expect(await deleteWorkspaceSession(id)).toEqual({ deleted: false });
  });

  it('answers an identity that was claimed into an account', async () => {
    const id = await newSession('queued');
    await claimOwner(owner, `user:${randomUUID()}`);
    expect(await answer(create(request('POST', { prompt: 'Tides' })))).toMatchInlineSnapshot(`
      [
        "403",
        "content-type: application/json",
        "set-cookie: anonymous_id=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
        "{"error":{"code":"OWNER_RETIRED","message":"This identity was merged into an account; sign in to continue."}}",
      ]
    `);
    expect(await answer(send(request('POST', { text: 'a' }), at(id)))).toMatchInlineSnapshot(`
      [
        "404",
        "content-type: text/plain;charset=UTF-8",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "Not found",
      ]
    `);
    expect(await answer(PATCH(request('PATCH', { title: 'x' }), at(id)))).toMatchInlineSnapshot(`
      [
        "404",
        "content-type: text/plain;charset=UTF-8",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "Not found",
      ]
    `);
    expect(await answer(cancel(request('POST', {}), at(id)))).toMatchInlineSnapshot(`
      [
        "404",
        "content-type: text/plain;charset=UTF-8",
        "set-cookie: anonymous_id=<owner>; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
        "Not found",
      ]
    `);
    expect(await deleteWorkspaceSession(id)).toEqual({ deleted: false });
  });
});
