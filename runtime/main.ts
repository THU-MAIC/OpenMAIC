/**
 * The Runtime process (`pnpm runtime`, `pnpm start` and the Docker image): the
 * background workers and the HTTP entry with the web app, with the open-source
 * extension points.
 */
import { startRuntime } from './start';
import { webApp } from './web-app';

webApp()
  .then(startRuntime)
  .then(
    () => {
      // The worker schedules unref their timers. After a signal the listener
      // closes at once while the workers drain; this keeps the process up until
      // their exit hold ends it.
      setInterval(() => {}, 60_000);
    },
    async (error: unknown) => {
      const { exitOnBootFailure } = await import('@/lib/server/boot-failure');
      await exitOnBootFailure(error);
    },
  );
