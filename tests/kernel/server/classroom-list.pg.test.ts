import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { NATIVE_CHAT_KIND, NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
import type { ClassroomChatList } from '@/runtime/contract/generated/sdk';
import { courseDocument } from '../../persistence/_stage-meta-tenancy-scenarios';
import { useChatList } from './classroom-list-fixture';

const learner = 'user:learner';
const teacher = 'user:teacher';
const ids = ({ chats }: ClassroomChatList) => chats.map((chat) => chat.id);

describe.skipIf(!process.env.PG_CONTRACT_URL)('Classroom chat list over Runtime HTTP', () => {
  const app = useChatList('kernel_classroom_list');

  it('pages through tied creation times on a long course id despite a newer insert', async () => {
    const course = await app.newCourse(teacher, 'a'.repeat(800));
    const original: string[] = [];
    for (let i = 0; i < 5; i++) original.push(await app.seed(course, learner, 'Q' + i));
    await app.kernel.pool.query(
      "UPDATE runtime_sessions SET created_at='2020-01-01T00:00:00.000Z' WHERE stage_id=$1",
      [course],
    );
    const first = await app.list(learner, course, { limit: 2 });
    expect(first.chats).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const newer = await app.seed(course, learner, 'New');
    const second = await app.list(learner, course, { limit: 2, cursor: first.nextCursor });
    expect(second.chats).toHaveLength(2);
    expect(second.nextCursor).toBeTruthy();
    const last = await app.list(learner, course, { limit: 2, cursor: second.nextCursor });
    expect([...ids(first), ...ids(second), ...ids(last)]).toEqual(original.sort().reverse());
    expect(last.nextCursor).toBeUndefined();
    expect(ids(await app.list(learner, course))[0]).toBe(newer);
  });

  it('rejects invalid page sizes and malformed or cross-course cursors', async () => {
    const course = await app.newCourse(teacher);
    await app.seed(course, learner, 'A');
    await app.seed(course, learner, 'B');
    const { nextCursor } = await app.list(learner, course, { limit: 1 });
    expect(nextCursor).toBeTruthy();
    const other = await app.newCourse(teacher);
    expect(await app.list(learner, other, { limit: 200 })).toEqual({ chats: [] });
    await expect(app.list(learner, other, { cursor: nextCursor })).rejects.toMatchObject({
      status: 400,
    });
    for (const extra of [
      { limit: 0 },
      { limit: 201 },
      { cursor: 'bad' },
      { cursor: nextCursor + '!' },
    ]) {
      await expect(app.list(learner, course, extra)).rejects.toMatchObject({ status: 400 });
    }
  });

  it('uses the caller as the learner even with a cursor borrowed from the course author', async () => {
    const course = await app.newCourse(teacher);
    const mine = await app.seed(course, learner, 'Mine');
    const older = await app.seed(course, teacher, 'Older');
    await app.kernel.pool.query(
      "UPDATE runtime_sessions SET created_at='2020-01-01T00:00:00.000Z' WHERE stage_id=$1",
      [course],
    );
    const newer = await app.seed(course, teacher, 'Newer');
    const newest = await app.seed(course, learner, 'Newer than the borrowed cursor');
    await app.kernel.pool.query('UPDATE runtime_sessions SET created_at=$1 WHERE id=$2', [
      '2099-01-01T00:00:00.000Z',
      NATIVE_CHAT_PREFIX + newest,
    ]);
    await app.seed(await app.newCourse(teacher), learner, 'Elsewhere');
    expect(ids(await app.list(teacher, course))).toEqual([newer, older]);
    const { nextCursor } = await app.list(teacher, course, { limit: 1 });
    expect(nextCursor).toBeTruthy();
    const borrowed = await app.list(learner, course, { cursor: nextCursor });
    expect(borrowed).toEqual({
      chats: [
        {
          id: mine,
          courseId: course,
          createdAt: expect.any(Number),
          kind: 'question',
          questionPreview: 'Mine',
        },
      ],
    });
    expect(ids(await app.list(learner, course))).toEqual([newest, mine]);
  });

  it('excludes unrelated sessions and hides missing and deleted courses', async () => {
    const course = await app.newCourse(teacher);
    const id = await app.seed(course, learner, 'Mine');
    await app.kernel.pool.query(
      `INSERT INTO runtime_sessions (id,stage_id,learner_key,kind,status,created_at,updated_at,data)
       SELECT id,$1,$2,kind,status,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z','{}'
       FROM (VALUES ('legacy','chat','active'), ('wrong-id',$3,'active'),
                    ($4 || 'other','whiteboard','active'), ($4 || 'old',$3,'archived'))
            AS excluded(id,kind,status)`,
      [course, learner, NATIVE_CHAT_KIND, NATIVE_CHAT_PREFIX],
    );
    expect(ids(await app.list(learner, course))).toEqual([id]);
    await expect(app.list(learner, randomUUID())).rejects.toMatchObject({ status: 404 });
    await app.kernel.pool.query('UPDATE stage_meta SET deleted_at=now() WHERE stage_id=$1', [
      course,
    ]);
    await expect(app.list(learner, course)).rejects.toMatchObject({ status: 404 });
  });

  it.each(['question', 'instanceId'])(
    'logs a missing opening %s and returns an internal error',
    async (field) => {
      const course = await app.newCourse(teacher);
      const id = await app.seed(course, learner, 'Mine');
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await app.kernel.pool.query(
          "UPDATE runtime_records SET data=data #- ARRAY['payload', $2] WHERE session_id=$1 AND seq=0",
          [NATIVE_CHAT_PREFIX + id, field],
        );
        await expect(app.list(learner, course)).rejects.toMatchObject({
          status: 500,
          code: 'INTERNAL_ERROR',
        });
        expect(log).toHaveBeenCalledWith(expect.stringContaining('GET /v1/classroom-chats'));
      } finally {
        log.mockRestore();
      }
    },
  );

  it('only previews the first 300 Unicode code points of the opening question', async () => {
    const courseId = await app.newCourse(teacher);
    const questionPreview = '🦊'.repeat(300);
    const id = await app.seed(courseId, learner, questionPreview + 'hidden');
    await app.replace(courseId, learner, id, 'Later question');
    expect((await app.list(learner, courseId)).chats).toEqual([
      { id, courseId, createdAt: expect.any(Number), kind: 'question', questionPreview },
    ]);
  });

  it('retains the discussion reference when the current turn becomes a question', async () => {
    const courseId = await app.newCourse(teacher);
    const id = await app.seed(courseId, learner, '');
    await app.replace(courseId, learner, id, 'Again?');
    expect((await app.list(learner, courseId)).chats).toEqual([
      {
        id,
        courseId,
        createdAt: expect.any(Number),
        kind: 'discussion',
        sceneId: courseDocument(courseId).scenes[0].id,
        discussionActionId: 'd',
      },
    ]);
    expect(await app.kernel.as(learner).getClassroomChatSnapshot({ id })).toMatchObject({
      kind: 'question',
      question: 'Again?',
    });
  });

  it('leaves an expired turn untouched until a snapshot interrupts it once', async () => {
    const course = await app.newCourse(teacher);
    const id = await app.seed(course, learner, 'Expired');
    const session = NATIVE_CHAT_PREFIX + id;
    await app.kernel.pool.query(
      "UPDATE runtime_records SET data=jsonb_set(data,'{payload,state,activeAt}','0') WHERE session_id=$1",
      [session],
    );
    expect(ids(await app.list(learner, course))).toEqual([id]);
    const records = await app.kernel.pool.query(
      'SELECT seq FROM runtime_records WHERE session_id=$1',
      [session],
    );
    expect(records.rowCount).toBe(1);
    for (let i = 0; i < 2; i++) {
      expect(await app.kernel.as(learner).getClassroomChatSnapshot({ id })).toMatchObject({
        status: 'interrupted',
        seq: 2,
      });
    }
  });
});
