/** A host's own Runtime entry: its hooks, then `startRuntime()`. */
import { configureGenerationRunHooks } from '@/lib/server/generation-run-hooks';
import { startRuntime } from '@/runtime/start';

configureGenerationRunHooks({
  name: 'test-host',
  authorizeStart: async () => ({
    allow: false,
    status: 402,
    code: 'NO_CREDITS',
    message: 'The host refuses this start',
  }),
});
startRuntime().then(() => setInterval(() => {}, 60_000));
