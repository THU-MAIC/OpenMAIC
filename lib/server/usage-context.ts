import { AsyncLocalStorage } from 'node:async_hooks';

// Instrumentation and route bundles must share the same asynchronous scope.
const key = Symbol.for('openmaic.usage-owner');
const state = globalThis as typeof globalThis & {
  [key]?: AsyncLocalStorage<string | null>;
};
const owners = (state[key] ??= new AsyncLocalStorage<string | null>());

/** The owner comes from a durable server record, never a request body. */
export function withUsageOwner<T>(ownerId: string, operation: () => T): T {
  return owners.run(ownerId, operation);
}

/** Resolve while the request is alive; streaming completion can use the result later. */
export async function usageOwner(): Promise<string | undefined> {
  const owner = owners.getStore();
  if (owner !== undefined) return owner ?? undefined;
  try {
    const { requireContextOwner } = await import('@/lib/server/identity/resolve');
    return (await requireContextOwner()).ownerId;
  } catch {
    // Offline work without a bound owner stays unattributed, never deployment-wide personal usage.
    return undefined;
  }
}
