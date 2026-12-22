import { AsyncLocalStorage } from 'node:async_hooks';

import type { GenerationExecutionContext } from '@/lib/server/generation-run-hooks/types';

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

// The claimed generation execution (a run or a material extraction) the work belongs to.
const executionKey = Symbol.for('openmaic.usage-execution');
const executionState = globalThis as typeof globalThis & {
  [executionKey]?: AsyncLocalStorage<GenerationExecutionContext>;
};
const executions = (executionState[executionKey] ??=
  new AsyncLocalStorage<GenerationExecutionContext>());

/**
 * Run one claimed execution with its usage attributed to it: every usage record
 * written inside carries its `runId` or `materialId`, belongs to its
 * `currentOwnerId`, and is reported to the host's `onUsage` hook.
 */
export function withUsageExecution<T>(context: GenerationExecutionContext, operation: () => T): T {
  return withUsageOwner(context.currentOwnerId, () => executions.run(context, operation));
}

/** The claimed execution the current work runs in, if any. */
export function usageExecution(): GenerationExecutionContext | undefined {
  return executions.getStore();
}
