import '@/lib/persistence/bootstrap';

/**
 * Lazy app-wide RuntimeStore singleton (#869), shared by every runtime kind
 * (pbl, chat, quizAttempt, playback). In the browser it is the server-backed
 * store the persistence bootstrap configures; there is no browser-storage
 * backend. Server code must not import this without injecting its own
 * `RuntimeStore`.
 */
import type { RuntimeStore } from '@openmaic/storage';

import { registerRuntimeStorageResetHook, resolveConfiguredRuntimeStore } from './config';

export {
  configureRuntimeStorage,
  isRuntimeStorageConfigured,
  resetRuntimeStorageForTests,
} from './config';
export type { RuntimeStorageOptions } from './config';

let store: RuntimeStore | undefined;

registerRuntimeStorageResetHook(() => {
  store = undefined;
});

function createRuntimeStore(): RuntimeStore {
  const configured = resolveConfiguredRuntimeStore();
  if (!configured) {
    throw new Error(
      'Runtime storage is not configured: the browser persistence bootstrap configures it, and code outside the browser must inject a store',
    );
  }
  return configured;
}

export function getRuntimeStore(): RuntimeStore {
  // `??=` assigns only after resolution succeeds: if a configured factory
  // throws, the next call retries it rather than caching the failure.
  return (store ??= createRuntimeStore());
}
