import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCourseLibraryClient } from '@/lib/course-library-client';

const receipt = (type: string, id: string) => ({
  idempotencyKey: 'key',
  duplicate: false,
  resource: { type, id },
  seq: 1,
});

const course = (id: string, extra: object = {}) => ({
  id,
  seq: 1,
  name: id,
  createdAt: 1,
  updatedAt: 1,
  sceneCount: 0,
  owned: true,
  ...extra,
});

const refusal = (status: number, code: string) =>
  Response.json({ error: { code, message: `refused: ${code}` } }, { status });

type Answer = () => Response | Promise<Response>;
const lost: Answer = () => Promise.reject(new TypeError('Failed to fetch'));

/** A client whose requests get `answers`, one after the other. */
function clientAnswering(...answers: Answer[]) {
  const sent: { method: string; url: string; key: string | null; body: unknown }[] = [];
  const library = createCourseLibraryClient(async (url, init) => {
    sent.push({
      method: init!.method!,
      url: String(url),
      key: new Headers(init!.headers).get('idempotency-key'),
      body: init!.body === undefined ? undefined : JSON.parse(String(init!.body)),
    });
    const answer = answers.shift();
    if (!answer) throw new Error(`Unexpected request: ${init!.method} ${String(url)}`);
    return answer();
  });
  return { library, sent };
}

/** Run `call` to its end, over the pause before a command is sent again. */
async function settle<T>(call: Promise<T>): Promise<PromiseSettledResult<T>> {
  const settled = Promise.allSettled([call]);
  await vi.runAllTimersAsync();
  return (await settled)[0]!;
}

describe('the course library client', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('reads every page of the list before it answers', async () => {
    const { library, sent } = clientAnswering(
      () => Response.json({ courses: [course('a'), course('b')], nextCursor: 'after b' }),
      () => Response.json({ courses: [course('c')], nextCursor: 'after c' }),
      () => Response.json({ courses: [course('d')] }),
    );

    expect((await library.listCourses()).map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd']);
    expect(sent.map(({ url }) => url)).toEqual([
      '/api/v1/courses?limit=500',
      '/api/v1/courses?limit=500&cursor=after+b',
      '/api/v1/courses?limit=500&cursor=after+c',
    ]);
  });

  it('fails the whole list when a page fails', async () => {
    const { library } = clientAnswering(
      () => Response.json({ courses: [course('a')], nextCursor: 'after a' }),
      () => refusal(503, 'RUNTIME_UNAVAILABLE'),
    );
    await expect(library.listCourses()).rejects.toMatchObject({ status: 503 });
  });

  describe('keys', () => {
    const renamed: Answer = () => Response.json(receipt('course', 'c'), { status: 202 });

    it.each<[string, Answer]>([
      ['no answer', lost],
      ['an answer cut off', () => new Response('{"idempotencyKey":', { status: 202 })],
      ['a Runtime that cannot be reached', () => refusal(503, 'RUNTIME_UNAVAILABLE')],
      ['a proxy that got no answer', () => new Response('<html>', { status: 504 })],
    ])('sends a command again with the same key after %s', async (_label, first) => {
      const { library, sent } = clientAnswering(first, renamed);

      expect((await settle(library.renameCourse('c', 'New'))).status).toBe('fulfilled');
      expect(sent).toHaveLength(2);
      expect(sent[0]!.key).toMatch(/\S/);
      expect(sent[1]).toEqual(sent[0]);
    });

    it('gives up after sending it again once, with what went wrong last', async () => {
      const { library, sent } = clientAnswering(lost, () => refusal(503, 'RUNTIME_UNAVAILABLE'));

      expect(await settle(library.moveCourse('c', null))).toMatchObject({
        status: 'rejected',
        reason: { status: 503, code: 'RUNTIME_UNAVAILABLE' },
      });
      expect(sent).toHaveLength(2);
    });

    it('does not send a refused command again', async () => {
      const { library, sent } = clientAnswering(() => refusal(409, 'COURSE_GENERATING'));
      expect((await settle(library.renameCourse('c', 'New'))).status).toBe('rejected');
      expect(sent).toHaveLength(1);
    });

    it('takes a new key for the same command asked for again', async () => {
      const { library, sent } = clientAnswering(renamed, renamed);
      await library.renameCourse('c', 'New');
      await library.renameCourse('c', 'New');
      expect(sent[0]!.key).not.toBe(sent[1]!.key);
    });
  });

  describe('deleting a course', () => {
    const missing: Answer = () => refusal(404, 'NOT_FOUND');

    it('takes a course that is gone already for deleted', async () => {
      const { library, sent } = clientAnswering(missing, missing);
      await library.deleteCourse('c');
      expect(sent.map(({ url }) => url)).toEqual([
        '/api/v1/courses/c/delete',
        '/api/v1/courses/c/snapshot',
      ]);
    });

    it('fails for a course that can still be read: the host added it to the library', async () => {
      const { library } = clientAnswering(missing, () =>
        Response.json({ ...course('c', { owned: false }), generationComplete: true, scenes: [] }),
      );
      await expect(library.deleteCourse('c')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it.each<[string, Answer]>([
      ['a page that is not the contract’s', () => new Response('<html>', { status: 404 })],
      ['an identity merged into an account', () => refusal(403, 'OWNER_RETIRED')],
    ])('does not take %s for a deleted course', async (_label, answer) => {
      const { library, sent } = clientAnswering(answer);
      expect((await settle(library.deleteCourse('c'))).status).toBe('rejected');
      expect(sent).toHaveLength(1);
    });
  });

  it('refuses a folder name of any length by its width, without asking', async () => {
    const { library, sent } = clientAnswering();
    await expect(library.createFolder('x'.repeat(5000))).rejects.toMatchObject({
      name: 'FolderNameError',
      kind: 'tooLong',
    });
    await expect(library.renameFolder('f', '  ')).rejects.toMatchObject({ kind: 'empty' });
    expect(sent).toEqual([]);
  });
});
