import { expect, it, vi } from 'vitest';
import { createSemaphore, lazyBoundedMap, mapWithConcurrency } from '@/lib/utils/concurrency';

it.each([
  [2, 2],
  [0, 1],
  [-3, 1],
  [2.9, 2],
  [NaN, 1],
  [-Infinity, 1],
  [Infinity, 5],
])('grants FIFO slots for capacity %s', async (limit, peak) => {
  const semaphore = createSemaphore(limit);
  const starts: number[] = [];
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers<void>());
  const tasks = gates.map(({ promise }, i) =>
    semaphore.run(async () => {
      starts.push(i);
      await promise;
      return i;
    }),
  );
  for (let i = 0; i < tasks.length; i++) {
    expect(starts).toEqual([0, 1, 2, 3, 4].slice(0, i + peak));
    gates[i].resolve();
    expect(await tasks[i]).toBe(i);
  }
});
it('releases after both thrown and rejected failures', async () => {
  const semaphore = createSemaphore(1);
  const error = new Error('failed');
  const outcomes = await Promise.allSettled([
    semaphore.run(() => Promise.reject(error)),
    semaphore.run(() => {
      throw error;
    }),
    semaphore.run(async () => 42),
  ]);
  expect(
    outcomes.map((result) => (result.status === 'fulfilled' ? result.value : result.reason)),
  ).toEqual([error, error, 42]);
});
it('exposes independent handles before the first worker finishes', async () => {
  const gate = Promise.withResolvers<void>();
  const work = vi.fn(async (x: string, i: number) => {
    if (!i) await gate.promise;
    return i + x;
  });
  expect(lazyBoundedMap([], 2, work)).toEqual([]);
  expect(work).not.toHaveBeenCalled();
  const jobs = lazyBoundedMap(['a', 'b', 'c', 'd'], 2, work);
  expect(jobs).toHaveLength(4);
  expect(await jobs[3]).toBe('3d');
  gate.resolve();
  expect(await Promise.all(jobs)).toEqual(['0a', '1b', '2c', '3d']);
});
it('checks cancellation on admission and drains skipped work', async () => {
  const abort = new AbortController();
  const work = vi.fn(async (i: number) => {
    await Promise.resolve();
    if (!i) abort.abort();
    return i;
  });
  expect(
    await mapWithConcurrency([0, 1, 2, 3, 4], 2, work, {
      shouldContinue: () => !abort.signal.aborted,
    }),
  ).toEqual([0, 1, undefined, undefined, undefined]);
  expect(work).toHaveBeenCalledTimes(2);
});
it('isolates a failed item and rejects the barrier with its original error', async () => {
  const error = new Error('item');
  const work = async (i: number) => {
    if (i === 1) throw error;
    return i;
  };
  const jobs = lazyBoundedMap([0, 1, 2, 3], 2, work);
  expect(await Promise.all(jobs.map((job) => job.catch((reason) => reason)))).toEqual([
    0,
    error,
    2,
    3,
  ]);
  await expect(mapWithConcurrency([0, 1, 2, 3], 2, work)).rejects.toBe(error);
});
it('keeps the input order even when the limit exceeds the input size', async () => {
  const gate = Promise.withResolvers<void>();
  const result = await mapWithConcurrency(['a', 'b', 'c'], 100, async (x, i) => {
    if (i === 2) gate.resolve();
    await gate.promise;
    return i + ':' + x;
  });
  expect(result).toEqual(['0:a', '1:b', '2:c']);
});
