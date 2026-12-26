import '@/lib/persistence/bootstrap';

import {
  registerDocumentStorageResetHook,
  resolveConfiguredDocumentStore,
  type CourseReader,
} from './config';

export {
  configureDocumentStorage,
  isDocumentStorageConfigured,
  resetDocumentStorageForTests,
} from './config';
export type {
  CourseReader,
  DocumentStorageOptions,
  DocumentStorageValidators,
  DocumentStoreFactory,
} from './config';

let defaultStore: CourseReader | undefined;

registerDocumentStorageResetHook(() => {
  defaultStore = undefined;
});

/**
 * The document store of the browser, which the persistence bootstrap
 * configures. It reads from the server; there is no browser-storage backend.
 * Code outside the browser (a server render, a test) has its own store.
 */
export function getDocumentStore(): CourseReader {
  // `??=` assigns only after resolution succeeds: if a configured factory
  // throws, the next call retries it rather than caching the failure.
  return (defaultStore ??= (() => {
    const configured = resolveConfiguredDocumentStore();
    if (!configured) {
      throw new Error(
        'Document storage is not configured: the browser persistence bootstrap configures it, and code outside the browser must inject a store',
      );
    }
    return configured;
  })());
}
