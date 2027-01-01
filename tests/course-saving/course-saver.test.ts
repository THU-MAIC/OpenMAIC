import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CourseChanges, CourseContent } from '@/lib/course-saving/course-edit-plan';
import { CourseSaver } from '@/lib/course-saving/course-saver';
import type { Scene, Stage } from '@/lib/types/stage';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';

const stage = { id: 'course', name: 'Course', createdAt: 1, updatedAt: 1 } as Stage;
const page = (title: string, fields: object = {}) =>
  ({
    id: 'a',
    stageId: 'course',
    type: 'quiz',
    title,
    order: 1,
    content: { type: 'quiz', questions: [] },
    ...fields,
  }) as unknown as Scene;
const course = (...scenes: Scene[]): CourseContent => ({ stage, scenes });
const changed = (...pages: string[]): CourseChanges => ({
  pages: new Set(pages),
  structure: false,
  stage: false,
  outline: false,
});

let runtime: FakeCourseRuntime;
let saver: CourseSaver;
const save = (...scenes: Scene[]) =>
  saver.save(
    () => course(...scenes),
    changed('a'),
    () => false,
  );

beforeEach(() => {
  runtime = new FakeCourseRuntime();
  vi.stubGlobal('fetch', runtime.fetch);
  runtime.seed(stage, [page('Before')]);
  saver = new CourseSaver('course', course(page('Before')));
});
afterEach(() => vi.unstubAllGlobals());

describe('a save', () => {
  it('names the fields that changed, and leaves the others as they are stored', async () => {
    const actions = [{ id: 's1', type: 'speech', text: 'Hello' }];
    runtime.putScene('course', page('Before', { actions }));
    await save(page('Mine'));
    expect(runtime.edits[0]!.scenes).toMatchObject([{ id: 'a', changed: ['title'] }]);
    expect(runtime.scene('course', 'a')).toMatchObject({ title: 'Mine', actions });
    await save(page('Mine'));
    expect(runtime.edits).toHaveLength(1);
  });

  it('whose answer was lost is sent again, also when it was undone since', async () => {
    runtime.after = () => {
      runtime.after = undefined;
      throw new TypeError('Failed to fetch');
    };
    await expect(save(page('Mine'))).rejects.toThrow('Failed to fetch');
    await save(page('Before'));
    expect(runtime.edits).toHaveLength(3);
    expect(runtime.edits.map((body) => body.saveOrder?.sequence)).toEqual([1, 1, 2]);
    expect(runtime.edits[0]?.saveOrder).toEqual(runtime.edits[1]?.saveOrder);
    expect(runtime.scene('course', 'a')?.title).toBe('Before');
  });

  it.each(['save', 'unload'])(
    'keeps uncertain fields across repeated refusals until the next %s',
    async (next) => {
      runtime.after = () => {
        runtime.after = undefined;
        throw new TypeError('Failed to fetch');
      };
      await expect(save(page('Mine'))).rejects.toThrow();
      runtime.before = () => new Response('{}', { status: 429 });
      await expect(save(page('Before'))).rejects.toThrow();
      await expect(save(page('Corrected'))).rejects.toThrow();
      expect(runtime.scene('course', 'a')?.title).toBe('Mine');
      runtime.before = undefined;
      const result =
        next === 'save'
          ? await save(page('Before'))
          : await saver.saveOnUnload(course(page('Before')), changed('a')).settled;
      expect(result).toBe(true);
      expect(runtime.edits.map((body) => body.saveOrder?.sequence)).toEqual([1, 3]);
      expect(runtime.scene('course', 'a')?.title).toBe('Before');
      await save(page('Before'));
      expect(runtime.edits).toHaveLength(2);
    },
  );

  it('leaves the order alone that another tab set while the save before was on its way', async () => {
    const other = page('Other', { id: 'b', order: 2 });
    runtime.seed(stage, [page('Before'), other]);
    saver = new CourseSaver('course', course(page('Before'), other));
    runtime.before = () => {
      runtime.before = undefined;
      saver.recordServerPage({ ...other, order: 1 });
      saver.recordServerOrder('a', 2);
    };
    await save(page('Mine'), other);
    await save(page('Mine, edited'), other);
    expect(runtime.edits[1]).not.toHaveProperty('moved');
    expect(runtime.edits[1]!.scenes).toMatchObject([{ id: 'a', changed: ['title'] }]);
  });
});

describe('a request that never ends', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** The first request hangs until it is given up, as `fetch` does; the others are answered. */
  const hangFirst = (hang: (init: RequestInit, aborted: Promise<never>) => Promise<Response>) => {
    let requests = 0;
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
      requests += 1;
      if (requests > 1) return runtime.fetch(input, init);
      const aborted = new Promise<never>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
      return hang(init, aborted);
    });
  };
  const added = page('Added', { id: 'b', order: 2 });
  const add = () =>
    saver.save(
      () => course(page('Mine'), added),
      { ...changed('a'), structure: true },
      () => false,
    );

  it('is given up, and the next save writes the change once', async () => {
    hangFirst((_init, aborted) => aborted);
    const first = add().catch((error: unknown) => error);
    const next = add();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(runtime.edits).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await first).toMatchObject({ name: 'AbortError' });
    await expect(next).resolves.toBe(true);
    expect(runtime.edits).toHaveLength(1);
    expect(runtime.scenes('course').map(({ title }) => title)).toEqual(['Mine', 'Added']);
  });

  it('is given up while its answer is read, and leaves no page twice', async () => {
    hangFirst(async (init, aborted) => {
      const answer = await runtime.fetch('/api/v1/courses/course/edit', init);
      return Object.assign(answer, { json: () => aborted });
    });
    const first = add().catch((error: unknown) => error);
    const next = add();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await first).toMatchObject({ name: 'AbortError' });
    await expect(next).resolves.toBe(true);
    // The same edit again, and nothing after it.
    expect(runtime.edits).toHaveLength(2);
    expect(runtime.edits[1]).toEqual(runtime.edits[0]);
    expect(runtime.scenes('course').map(({ title }) => title)).toEqual(['Mine', 'Added']);
  });

  it('gives a large save longer', async () => {
    const large = page('x'.repeat(4 * 1024 * 1024));
    hangFirst((_init, aborted) => aborted);
    const settled = vi.fn();
    const saving = save(large).catch(settled);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    await saving;
    expect(settled).toHaveBeenCalled();
  });
});

describe('leaving the page', () => {
  const leave = (scene: Scene) => saver.saveOnUnload(course(scene), changed('a'));

  it('keeps the newer baseline when an old acknowledgement arrives after a cancelled departure', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.after = () => {
      runtime.after = undefined;
      return held;
    };
    const first = save(page('Start'));
    await vi.waitFor(() => expect(runtime.edits).toHaveLength(1));
    try {
      await expect(leave(page('StartLAST')).settled).resolves.toBe(true);
    } finally {
      release();
    }
    await first;
    // Undoing LAST must still differ from the last acknowledged snapshot.
    await save(page('Start'));
    expect(runtime.edits).toHaveLength(3);
    expect(runtime.scene('course', 'a')?.title).toBe('Start');
  });

  it('includes pending fields even when reverted and preserves another dirty page', async () => {
    const other = page('Other', { id: 'b', order: 2 });
    saver = new CourseSaver('course', course(page('Before'), other));
    runtime.seed(stage, [page('Before'), other]);
    runtime.after = () => {
      runtime.after = undefined;
      throw new TypeError('Failed to fetch');
    };
    await expect(save(page('Start'), other)).rejects.toThrow();
    const departure = saver.saveOnUnload(
      course(page('Before'), { ...other, title: 'Latest' }),
      changed('b'),
    );
    await expect(departure.settled).resolves.toBe(true);
    expect(runtime.scene('course', 'a')?.title).toBe('Before');
    expect(runtime.scene('course', 'b')?.title).toBe('Latest');
    expect(runtime.edits.map((body) => body.saveOrder?.sequence)).toEqual([1, 2]);
  });

  it('sends what is left and does not ask', async () => {
    const { losesChanges, settled } = leave(page('Mine'));
    expect(losesChanges).toBe(false);
    await expect(settled).resolves.toBe(true);
    expect(runtime.scene('course', 'a')?.title).toBe('Mine');
  });

  it('takes back what was sent when no answer comes and the page stays', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        'fetch',
        (_input: string, { signal }: RequestInit) =>
          new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal!.reason));
          }),
      );
      const { settled } = leave(page('Mine'));
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(settled).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
    vi.stubGlobal('fetch', runtime.fetch);
    await save(page('Mine'));
    expect(runtime.scene('course', 'a')?.title).toBe('Mine');
  });

  it('asks while another edit is on its way, not when it is the same one', async () => {
    let answers: boolean[] = [];
    runtime.before = () => {
      runtime.before = undefined;
      answers = ['Mine', 'Mine, edited', 'Before'].map((title) => leave(page(title)).losesChanges);
    };
    await save(page('Mine'));
    expect(answers).toEqual([false, true, true]);
  });

  it('asks after a save that failed, until one arrives', async () => {
    runtime.before = () => new Response('{}', { status: 500 });
    await expect(save(page('Mine'))).rejects.toThrow();
    expect(leave(page('Mine')).losesChanges).toBe(true);
    runtime.before = undefined;
    await save(page('Mine'));
    expect(leave(page('Mine, edited')).losesChanges).toBe(false);
  });

  it('asks when only the learner’s part of a project changed', () => {
    const project = page('Project', { type: 'pbl', content: { type: 'pbl', projectConfig: {} } });
    saver = new CourseSaver('course', course(project));
    // The course itself is as the server has it.
    expect(leave(project)).toEqual({ losesChanges: true, settled: null });
    expect(saver.saveOnUnload(course(project), changed())).toEqual({
      losesChanges: false,
      settled: null,
    });
  });
});
