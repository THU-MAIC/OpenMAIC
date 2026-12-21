/**
 * The Runtime process (`pnpm runtime`): the background workers and the HTTP
 * entry, with the open-source extension points.
 */
import { startRuntime } from './start';

startRuntime().then(
  () => {
    // The worker schedules unref their timers because Next normally owns the
    // event loop. After a signal the listener closes at once while the
    // workers drain; this keeps the process up until their exit hold ends it.
    setInterval(() => {}, 60_000);
  },
  async (error: unknown) => {
    const { exitOnBootFailure } = await import('@/lib/server/boot-failure');
    await exitOnBootFailure(error);
  },
);
