import { createLogger } from '@/lib/logger';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { executionFailure } from './execution-failure';
import type { admitClassroomCommand } from './run-classroom';
import type { Provider } from './turn-log';

const log = createLogger('NativeClassroomHost');
type Admission = Parameters<typeof admitClassroomCommand>;

export class ClassroomCapacityError extends Error {
  constructor() {
    super('No Native classroom execution slot available');
  }
}

// Each listener owns its tasks. On process shutdown they share the persistence
// pool with the workers, so drain them before instrumentation closes that pool.
const hosts = new Set<() => Promise<void>>();

export async function closeClassroomHosts() {
  await Promise.all(Array.from(hosts, (close) => close()));
}

export function createClassroomHost(capacity: number, graceMs: number) {
  if (
    !Number.isSafeInteger(capacity) ||
    capacity < 1 ||
    !Number.isSafeInteger(graceMs) ||
    graceMs < 0 ||
    graceMs > 2147483647
  )
    throw new RangeError('Invalid Native classroom host limits');

  const shutdown = new AbortController();
  const pending = new Set<Promise<void>>();
  const slots = new Map<string, AbortController>();
  let closing: Promise<void> | undefined;

  async function submit(
    provider: Provider,
    principal: OwnerPrincipal,
    command: Admission[2],
    options: Omit<Admission[3], 'shutdown'>,
  ) {
    const local = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, local.signal]);
    signal.throwIfAborted();
    // Track admission too. Shutdown may race a commit whose writer has not
    // been delivered yet. The runner will interrupt that execution on arrival.
    const done = Promise.withResolvers<void>();
    pending.add(done.promise);
    let reserved: string | undefined;
    function finish() {
      if (reserved) slots.delete(reserved);
      pending.delete(done.promise);
      done.resolve();
    }

    try {
      const { admitClassroomCommand } = await import('./run-classroom');
      signal.throwIfAborted();
      const { receipt, run } = await admitClassroomCommand(
        {
          pool: provider.pool,
          withTransaction: provider.withTransaction.bind(provider),
          cancelExecution(id) {
            slots.get(id)?.abort();
          },
          async reserveGeneration(tx, executionId) {
            // Called only after deduplication and before replacing the old
            // turn. Never wait for another task to free space under the lock.
            signal.throwIfAborted();
            if (slots.size >= capacity) throw new ClassroomCapacityError();
            slots.set(executionId, local);
            reserved = executionId;
            await provider.reserveGeneration?.(tx, executionId);
            signal.throwIfAborted();
          },
        },
        principal,
        command,
        { ...options, shutdown: signal },
      );
      if (run) {
        // A reader disconnect never owns cancellation or the slot.
        void run()
          .catch((error: unknown) => {
            if (signal.aborted && error === signal.reason) return;
            log.warn(
              'Native classroom execution ended before completion.',
              executionFailure(reserved, error),
            );
          })
          .finally(finish);
      } else finish();
      return receipt;
    } catch (error) {
      finish();
      throw error;
    }
  }

  async function drain() {
    shutdown.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
      if (pending.size) log.warn('Native classroom drain timed out. Lease recovery may be needed.');
    } finally {
      clearTimeout(timer);
      hosts.delete(close);
    }
  }

  function close() {
    return (closing ??= drain());
  }
  hosts.add(close);
  return { submit, close };
}
