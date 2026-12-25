import { afterEach, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/pbl-v3/lifecycle', () => ({ createLearningLifecyclePass: vi.fn() }));
vi.mock('@/lib/server/pbl-v3/report', () => ({ recoverLearningReport: vi.fn(async () => {}) }));
import { createLearningLifecyclePass } from '@/lib/server/pbl-v3/lifecycle';
import { recoverLearningReport } from '@/lib/server/pbl-v3/report';
import {
  startLearningLifecycle,
  wakeLearningExecution,
} from '@/lib/server/pbl-v3/lifecycle-schedule';
import { pblIdleTimeoutMs } from '@/lib/server/pbl-v3/lifecycle-config';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it('defaults to thirty minutes of inactivity while keeping the threshold configurable', () => {
  vi.stubEnv('OPENMAIC_PBL_IDLE_TIMEOUT_MS', undefined);
  expect(pblIdleTimeoutMs()).toBe(1_800_000);
  vi.stubEnv('OPENMAIC_PBL_IDLE_TIMEOUT_MS', '300000');
  expect(pblIdleTimeoutMs()).toBe(300_000);
});

it('skips duplicate schedules and overlapping scans, and drains on shutdown', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DATABASE_URL', 'fixture');
  let finish!: () => void;
  const run = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const schedule = startLearningLifecycle(run)!;
  expect(startLearningLifecycle(run)).toBe(schedule);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(run).toHaveBeenCalledTimes(1);
  const stop = schedule.stop();
  finish();
  await stop;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(1);
});

it('ticks the same worker pool during slow work, drains all ticks and creates a fresh pool on restart', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DATABASE_URL', 'fixture');
  const initial = Promise.withResolvers<void>();
  const refill = Promise.withResolvers<void>();
  const first = vi
      .fn(async () => {})
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(refill.promise),
    second = vi.fn(async () => {});
  vi.mocked(createLearningLifecyclePass).mockReturnValueOnce(first).mockReturnValueOnce(second);
  const running = startLearningLifecycle()!;
  const shutdown = vi.mocked(createLearningLifecyclePass).mock.lastCall![1]!;
  try {
    expect(shutdown.aborted).toBe(false);
    expect(startLearningLifecycle()).toBe(running);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(first).toHaveBeenCalledTimes(2);
    let stopped = false;
    const stopping = running.stop().then(() => {
      stopped = true;
    });
    expect(shutdown.aborted).toBe(true);
    initial.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first).toHaveBeenCalledTimes(2);
    expect(stopped).toBe(false);
    refill.resolve();
    await stopping;
  } finally {
    initial.resolve();
    refill.resolve();
    await running.stop();
  }
  const restarted = startLearningLifecycle()!;
  try {
    expect(vi.mocked(createLearningLifecyclePass).mock.lastCall![1]?.aborted).toBe(false);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(2);
  } finally {
    await restarted.stop();
  }
});

it('recovers reports on startup and later ticks without blocking sandbox maintenance', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DATABASE_URL', 'fixture');
  const first = Promise.withResolvers<void>();
  vi.mocked(recoverLearningReport).mockClear().mockReturnValueOnce(first.promise);
  const maintain = vi.fn(async () => {});
  vi.mocked(createLearningLifecyclePass).mockReturnValueOnce(maintain);
  const schedule = startLearningLifecycle()!;
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    expect(maintain).toHaveBeenCalledTimes(2);
    expect(recoverLearningReport).toHaveBeenCalledOnce();
    first.resolve();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(recoverLearningReport).toHaveBeenCalledTimes(2);
  } finally {
    first.resolve();
    await schedule.stop();
  }
});

it('coalesces execution hints, preserves ordinary ticks and drops a wake on shutdown', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DATABASE_URL', 'fixture');
  vi.mocked(recoverLearningReport).mockClear();
  const maintain = vi.fn(async (_executionsOnly?: boolean) => {});
  vi.mocked(createLearningLifecyclePass).mockReturnValueOnce(maintain);
  const schedule = startLearningLifecycle()!;
  try {
    wakeLearningExecution();
    wakeLearningExecution();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(maintain.mock.calls).toEqual([[false], [true]]);
    expect(recoverLearningReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(maintain.mock.calls).toEqual([[false], [true], [false]]);
    wakeLearningExecution();
  } finally {
    await schedule.stop();
  }
  wakeLearningExecution();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(maintain).toHaveBeenCalledTimes(3);
});

it('has one bounded, configurable inactivity threshold', async () => {
  vi.stubEnv('DATABASE_URL', 'fixture');
  vi.stubEnv('OPENMAIC_PBL_IDLE_TIMEOUT_MS', '0');
  expect(() => startLearningLifecycle(async () => {})).toThrow('OPENMAIC_PBL_IDLE_TIMEOUT_MS');
});

it('rejects an unbounded archive failure grace before scheduling maintenance', () => {
  vi.stubEnv('DATABASE_URL', 'fixture');
  vi.stubEnv('OPENMAIC_PBL_ARCHIVE_FAILURE_GRACE_MS', 'Infinity');
  expect(() => startLearningLifecycle(async () => {})).toThrow(
    'OPENMAIC_PBL_ARCHIVE_FAILURE_GRACE_MS',
  );
});
