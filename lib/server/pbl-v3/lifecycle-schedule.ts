import 'server-only';
import { isStudyWorker } from '@/lib/server/runtime/study-work';
import { subscribeAgentEventWakeup } from '@/lib/server/agent-runtime/event-notify-bus';
import { isDatabaseConnectionError } from '@/lib/persistence/database-connection';
import { createLearningLifecyclePass } from './lifecycle';
import { recoverLearningReport } from './report';
import {
  PBL_EXECUTION_POLL_MS,
  PBL_LIFECYCLE_INTERVAL_MS,
  pblIdleTimeoutMs,
  pblArchiveFailureGraceMs,
} from './lifecycle-config';

const KEY = Symbol.for('openmaic.pbl-lifecycle');
interface Schedule {
  stop(): Promise<void>;
  runNow(): Promise<void>;
  wake(): void;
}
const state = globalThis as typeof globalThis & { [key: symbol]: Schedule | undefined };

/** A hint after dispatch. The ordinary pass also finds work after a restart. */
export function wakeLearningExecution() {
  state[KEY]?.wake();
}

/** One process schedule, durable state, and existing PG locks across replicas. */
export function startLearningLifecycle(run?: () => Promise<void>): Schedule | undefined {
  if (state[KEY]) return state[KEY];
  if (!process.env.DATABASE_URL) return;
  pblIdleTimeoutMs();
  pblArchiveFailureGraceMs();
  const shutdown = new AbortController();
  let wakeup: ReturnType<typeof setTimeout> | undefined;
  // Coalesce all active builds and tests into one pass, using the same two slots.
  const wake = () => {
    if (wakeup || shutdown.signal.aborted || run) return;
    wakeup = setTimeout(() => {
      wakeup = undefined;
      void runNow(true);
    }, PBL_EXECUTION_POLL_MS);
    wakeup.unref();
  };
  const scan = run ?? createLearningLifecyclePass(undefined, shutdown.signal, wake);
  const pending = new Set<Promise<void>>();
  let report: Promise<void> | undefined;
  const runNow = async (executionsOnly = false) => {
    // Custom one-shot scans do not share the built-in worker-slot controller.
    if (shutdown.signal.aborted || (run && pending.size)) return;
    // Reports can outlive the environment. Recover them on the same timer,
    // independently of the two slots used for sandbox maintenance.
    if (!executionsOnly && !run && !report) {
      report = recoverLearningReport()
        .catch((error) => {
          if (isDatabaseConnectionError(error)) return;
          console.warn('[pbl-lifecycle] Report recovery deferred.');
        })
        .finally(() => {
          report = undefined;
        });
    }
    const maintenance = scan(executionsOnly).catch((error) => {
      if (isDatabaseConnectionError(error)) return;
      console.warn('[pbl-lifecycle] Reconciliation unavailable; retrying.');
    });
    const work = executionsOnly ? maintenance : Promise.all([report, maintenance]).then(() => {});
    pending.add(work);
    try {
      await work;
    } finally {
      pending.delete(work);
    }
  };
  const unsubscribe = isStudyWorker()
    ? subscribeAgentEventWakeup({ kind: 'learning-execution' }, wake)
    : undefined;
  const timer = setInterval(() => void runNow(), PBL_LIFECYCLE_INTERVAL_MS);
  timer.unref();
  const schedule: Schedule = {
    runNow,
    wake,
    async stop() {
      shutdown.abort();
      unsubscribe?.();
      clearInterval(timer);
      clearTimeout(wakeup);
      await Promise.all(pending);
      if (state[KEY] === schedule) delete state[KEY];
    },
  };
  state[KEY] = schedule;
  void runNow();
  return schedule;
}
