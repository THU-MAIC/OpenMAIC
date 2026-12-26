import { expect, it, vi } from 'vitest';

import { createCourseLibraryClient } from '@/lib/course-library-client';
import { storedCoursesOver } from '@/lib/course-saving/stored-course';
import type { AppDocument } from '@/lib/document-store/persistence-types';
import type { Scene, Stage } from '@/lib/types/stage';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';

const page = (id: string, order: number) =>
  ({
    id,
    stageId: 'course',
    type: 'quiz',
    title: id,
    order,
    content: { type: 'quiz', questions: [] },
  }) as unknown as Scene;

it('changes several pages of an old course that share a place, and keeps their order', async () => {
  const runtime = new FakeCourseRuntime();
  runtime.seed({ id: 'course', name: 'Course', createdAt: 1, updatedAt: 1 } as Stage, [
    page('a', 0),
    page('b', 0),
    page('c', 0),
    page('d', 1),
  ]);
  const courses = storedCoursesOver({
    fetch: runtime.fetch,
    loadDocument: (id) => runtime.loadDocument(id) as unknown as Promise<AppDocument | null>,
  });

  const changed = await courses.change('course', ({ scenes }) => {
    for (const scene of scenes.slice(0, 2)) scene.title = `${scene.id}, stored`;
    return true;
  });

  expect(changed).toBe(true);
  expect(runtime.scenes('course').map(({ title }) => title)).toEqual([
    'a, stored',
    'b, stored',
    'c',
    'd',
  ]);
});

it.each(['add', 'delete'])(
  'sends a request to %s a course again that got no answer',
  async (kind) => {
    vi.useFakeTimers();
    const keys: (string | null)[] = [];
    /** Hangs until it is given up, as `fetch` does; the second is answered. */
    const hangingFetch = ((_url: string, { headers, signal }: RequestInit) => {
      keys.push(new Headers(headers).get('idempotency-key'));
      if (keys.length > 1) return Promise.resolve(Response.json({}, { status: 202 }));
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    }) as typeof fetch;
    try {
      const stage = { id: 'course', name: 'Course', createdAt: 1, updatedAt: 1 };
      const done =
        kind === 'delete'
          ? createCourseLibraryClient(hangingFetch).deleteCourse('course')
          : storedCoursesOver({ fetch: hangingFetch, loadDocument: async () => null }).add({
              stage,
              scenes: [page('a', 1)],
            } as unknown as AppDocument);
      await vi.advanceTimersByTimeAsync(32_000);
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      await done;
    } finally {
      vi.useRealTimers();
    }
  },
);
