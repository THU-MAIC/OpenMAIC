import type { OwnerTransaction } from '@/lib/persistence/owner-transaction';

/**
 * `@/lib/persistence/owner-transaction` for a test that fakes the store: the
 * body runs on a connection that answers every query with `rows()`, and what
 * it registered with `afterCommit` runs once it resolved.
 */
export function ownerTransactionModule(rows: () => unknown[] = () => []) {
  return {
    withOwnerTransaction: async <T>(
      actor: OwnerTransaction['actor'],
      body: (tx: OwnerTransaction) => Promise<T>,
    ): Promise<T> => {
      const tasks: (() => void | Promise<void>)[] = [];
      const result = await body({
        actor,
        db: { query: async () => ({ rows: rows() as never[] }) },
        afterCommit: (task) => void tasks.push(task),
      });
      for (const task of tasks) await task();
      return result;
    },
  };
}
