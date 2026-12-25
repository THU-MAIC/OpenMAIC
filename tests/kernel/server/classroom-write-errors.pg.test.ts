import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { A, B, control, stream, useClassroomWrite } from './classroom-write-fixture';
import * as courses from '@/lib/server/courses/access';
import { DocumentNotFoundError } from '@openmaic/storage';
import * as models from '@/lib/server/resolve-model';

describe.skipIf(!process.env.PG_CONTRACT_URL)(
  'Native classroom command refusals over Runtime HTTP',
  () => {
    const runtime = useClassroomWrite('classroom_write_errors');
    const snapshot = (id: string) => runtime.peer.getClassroomChatSnapshot({ id });
    const generated = (id: string) =>
      expect.poll(async () => (await snapshot(id)).status, { timeout: 7500 }).toBe('generated');

    // A separate connection observes the key only after the transaction commits.
    async function committed(key: string) {
      return (
        (
          await runtime.kernel.pool.query(
            'SELECT 1 FROM runtime_commands WHERE idempotency_key=$1',
            [key],
          )
        ).rowCount === 1
      );
    }
    afterEach(() => vi.restoreAllMocks());

    it('hides inaccessible chats but distinguishes stale controls and invalid selections', async () => {
      const { input, courseId, selection } = await runtime.course(true);
      const req = input();
      const {
        resource: { id },
      } = await runtime.client.startClassroomChat(req);
      await generated(id);
      const s = await snapshot(id);
      const stop = { id, idempotencyKey: randomUUID(), body: { ...control(s), position: null } };
      await expect(
        runtime.client.stopClassroomChat({
          ...stop,
          body: {
            ...stop.body,
            position: { seq: Number.MAX_SAFE_INTEGER + 1, event: 0, offset: 0 },
          },
        }),
      ).rejects.toMatchObject({ status: 400 });
      const other = runtime.kernel.as('user:other');
      await expect(other.stopClassroomChat(stop)).rejects.toMatchObject({ status: 404 });
      await expect(
        runtime.client.stopClassroomChat({ ...stop, id: randomUUID() }),
      ).rejects.toMatchObject({ status: 404 });
      for (const fields of [{ controllerToken: B }, { controlSeq: s.controlSeq + 1 }]) {
        await expect(
          runtime.client.stopClassroomChat({ ...stop, body: { ...stop.body, ...fields } }),
        ).rejects.toMatchObject({ status: 409, code: 'RUN_STATE_CONFLICT' });
      }
      await expect(
        runtime.client.askClassroomChat({
          ...stop,
          body: { ...stop.body, question: 'next', selection: { ...selection, sceneId: 'missing' } },
        }),
      ).rejects.toMatchObject({ status: 409 });
      await runtime.kernel.pool.query('UPDATE stage_meta SET deleted_at=now() WHERE stage_id=$1', [
        courseId,
      ]);
      await expect(runtime.client.stopClassroomChat(stop)).rejects.toMatchObject({ status: 404 });
      await expect(runtime.client.startClassroomChat(req)).rejects.toMatchObject({ status: 404 });
      expect(await committed(stop.idempotencyKey)).toBe(false);
    });

    it('rejects unstorable discussion references and hides provider details without consuming the key', async () => {
      const { input, courseId, selection } = await runtime.course();
      const req = input();
      const warn = vi.spyOn(console, 'warn');
      const error = vi.spyOn(console, 'error');
      await expect(
        runtime.client.startClassroomChat({
          ...req,
          body: {
            kind: 'discussion',
            controllerToken: A,
            courseId,
            selection: { ...selection, discussionActionId: 'bad\0id' },
          },
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        runtime.client.startClassroomChat({
          ...req,
          body: {
            ...req.body,
            selection: {
              ...selection,
              agents: [...selection.agents, { source: 'own', id: selection.agents[0].id }],
            },
          },
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        runtime.client.startClassroomChat({
          ...req,
          body: {
            kind: 'discussion',
            courseId,
            controllerToken: A,
            selection: { ...selection, discussionActionId: 'missing' },
          },
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(warn.mock.calls.flat().join(' ')).not.toContain('ClassroomCommands');
      const failure = new TypeError('private model detail ' + A);
      vi.spyOn(models, 'resolveModel').mockRejectedValueOnce(failure);
      await expect(runtime.client.startClassroomChat(req)).rejects.toMatchObject({
        status: 503,
        message: 'Classroom unavailable',
      });
      const warnings = warn.mock.calls.flat().join(' ');
      expect(warnings).toContain('errorClass');
      expect(warnings).toContain('TypeError');
      const logs = [warnings, ...error.mock.calls.flat()].join(' ');
      expect(logs).not.toContain('private model detail');
      expect(logs).not.toContain(A);
      const result = await runtime.client.startClassroomChat(req);
      expect(result.duplicate).toBe(false);
      await generated(result.resource.id);
    });

    it('keeps a running turn and the key intact at both UTF-8 size limits', async () => {
      const { input, selection } = await runtime.course();
      const gate = Promise.withResolvers<void>();
      const original = stream.getMockImplementation()!;
      stream.mockImplementationOnce((...args) => ({
        fullStream: (async function* () {
          await gate.promise;
          yield* original(...args).fullStream;
        })(),
      }));
      const {
        resource: { id },
      } = await runtime.client.startClassroomChat(input());
      try {
        const s = await snapshot(id);
        expect(s.status).toBe('running');
        const body = { ...control(s), selection, position: null, question: '' };
        const key = randomUUID();
        const ask = (question: string) =>
          runtime.client.askClassroomChat({ id, idempotencyKey: key, body: { ...body, question } });
        for (const [n, message] of [
          [65537, 'The body may be at most 65536 bytes'],
          [65536, 'Classroom command record too large'],
        ] as const) {
          const prefix = '答🍎'.repeat(9000);
          const padding = n - Buffer.byteLength(JSON.stringify(body)) - Buffer.byteLength(prefix);
          await expect(ask(prefix + 'x'.repeat(padding))).rejects.toMatchObject({
            status: 413,
            code: 'INVALID_REQUEST',
            message,
          });
          expect(await committed(key)).toBe(false);
          expect(await snapshot(id)).toMatchObject({
            status: 'running',
            controlSeq: s.controlSeq,
            turnSeq: s.turnSeq,
            position: s.position,
          });
        }
        expect((await ask('short')).duplicate).toBe(false);
      } finally {
        gate.resolve();
      }
      await generated(id);
    });

    it('preserves a replacement committed during the original delivery check', async () => {
      const { input, selection } = await runtime.course(true);
      const req = input();
      let replaced = false;
      const authorize = courses.authorizeCourseRead;
      vi.spyOn(courses, 'authorizeCourseRead').mockImplementation(async (...args) => {
        if (!replaced && (await committed(req.idempotencyKey))) {
          replaced = true;
          const retry = await runtime.peer.startClassroomChat(req);
          expect(retry.duplicate).toBe(true);
          const id = retry.resource.id;
          const state = await snapshot(id);
          await runtime.peer.askClassroomChat({
            id,
            idempotencyKey: randomUUID(),
            body: { ...control(state), position: null, question: 'replacement', selection },
          });
        }
        return authorize(...args);
      });
      await expect(runtime.client.startClassroomChat(req)).rejects.toMatchObject({ status: 409 });
      const retry = await runtime.client.startClassroomChat(req);
      expect(retry).toMatchObject({ seq: 1, duplicate: true });
      const id = retry.resource.id;
      await generated(id);
      const current = await snapshot(id);
      expect(current).toMatchObject({ question: 'replacement', turnSeq: 2 });
      expect(stream).toHaveBeenCalledTimes(3);
      const { rows } = await runtime.kernel.pool.query('SELECT data FROM runtime_records');
      expect(JSON.stringify([current, retry, rows])).not.toContain(A);
    });

    it.each(['ask', 'progress', 'stop'] as const)(
      'returns only the receipt after a post-commit %s failure',
      async (op) => {
        const { input, courseId, selection } = await runtime.course(true);
        const idempotencyKey = randomUUID();
        let fail = true;
        const authorize = courses.authorizeCourseRead;
        vi.spyOn(courses, 'authorizeCourseRead').mockImplementation(async (...args) => {
          if (fail && (await committed(idempotencyKey))) {
            if (op === 'ask') throw new Error('private access detail ' + A);
            throw new DocumentNotFoundError(courseId, 'no such course');
          }
          return authorize(...args);
        });
        const {
          resource: { id },
        } = await runtime.client.startClassroomChat(input());
        await generated(id);
        const s = await snapshot(id);
        const req = { id, idempotencyKey, body: { ...control(s), position: null } };
        const submit = () =>
          op === 'ask'
            ? runtime.client.askClassroomChat({
                ...req,
                body: { ...req.body, selection, question: 'B' },
              })
            : op === 'progress'
              ? runtime.client.progressClassroomChat(req)
              : runtime.client.stopClassroomChat(req);
        stream.mockClear();
        await expect(submit()).rejects.toMatchObject({ status: op === 'ask' ? 503 : 404 });
        expect(await committed(idempotencyKey)).toBe(true);
        fail = false;
        const before = await snapshot(id);
        const retry = await submit();
        expect(retry.duplicate).toBe(true);
        expect(await snapshot(id)).toEqual(before);
        expect(stream).not.toHaveBeenCalled();
        if (op === 'ask') {
          expect(before).toMatchObject({ turnSeq: retry.seq, status: 'interrupted' });
          await runtime.peer.resumeClassroomChat({
            id,
            idempotencyKey: randomUUID(),
            body: control(before, B),
          });
          await generated(id);
        } else expect(before.seq).toBe(retry.seq);
      },
    );
  },
);
