import { AsyncLocalStorage } from 'node:async_hooks';

// Keep session commands independent of the runner and its model dependencies.
// API-only processes have no listener. Remote workers still poll the database.
const listeners = new Set<() => void>();

export function onAgentRunnerWake(callback: () => void): () => void {
  // A scan can claim any owner's work. Keep the runner's startup context
  // instead of inheriting request headers or caller scope from the sender.
  const wake = AsyncLocalStorage.bind(callback);
  listeners.add(wake);
  return () => {
    listeners.delete(wake);
  };
}

export function wakeAgentRunner(): void {
  for (const wake of listeners) wake();
}
