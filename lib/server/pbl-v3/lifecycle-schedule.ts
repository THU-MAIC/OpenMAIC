import 'server-only';
import { createLearningLifecyclePass } from './lifecycle';
import {
  PBL_LIFECYCLE_INTERVAL_MS,
  pblIdleTimeoutMs,
  pblArchiveFailureGraceMs,
} from './lifecycle-config';

const KEY = Symbol.for('openmaic.pbl-lifecycle');
interface Schedule {
  stop(): Promise<void>;
  runNow(): Promise<void>;
}
const state = globalThis as typeof globalThis & { [key: symbol]: Schedule | undefined };

/** One process schedule, durable state, and existing PG locks across replicas. */
export function startLearningLifecycle(run?: () => Promise<void>): Schedule | undefined {
  if (state[KEY]) return state[KEY];
  if (!process.env.DATABASE_URL) return;
  pblIdleTimeoutMs();
  pblArchiveFailureGraceMs();
  const shutdown = new AbortController();
  const scan = run ?? createLearningLifecyclePass(undefined, shutdown.signal);
  const pending = new Set<Promise<void>>();
  const runNow = async () => {
    // Custom one-shot scans do not share the built-in worker-slot controller.
    if (shutdown.signal.aborted || (run && pending.size)) return;
    const work = scan().catch(() =>
      console.warn('[pbl-lifecycle] Reconciliation unavailable; retrying.'),
    );
    pending.add(work);
    try {
      await work;
    } finally {
      pending.delete(work);
    }
  };
  const timer = setInterval(() => void runNow(), PBL_LIFECYCLE_INTERVAL_MS);
  timer.unref();
  const schedule: Schedule = {
    runNow,
    async stop() {
      shutdown.abort();
      clearInterval(timer);
      await Promise.all(pending);
      if (state[KEY] === schedule) delete state[KEY];
    },
  };
  state[KEY] = schedule;
  void runNow();
  return schedule;
}
