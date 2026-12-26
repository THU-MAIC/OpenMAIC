/**
 * The app's document-persistence seam over `@openmaic/storage`'s
 * DocumentStore: AppDocument types, validators, legacy canonicalizers, the
 * lazy client store singleton, which only reads (`lib/course-saving` writes),
 * and the device-scoped current-scene position. Distinct from `lib/document/` (server-side content
 * extraction), which must never enter the client bundle.
 */
export type { AppDocument, AppDocumentOutline, AppStage } from './persistence-types';
export {
  canonicalizeLegacyOutline,
  canonicalizeLegacyScene,
  canonicalizeLegacyStage,
} from './canonicalize';
export {
  configureDocumentStorage,
  getDocumentStore,
  isDocumentStorageConfigured,
  resetDocumentStorageForTests,
  type CourseReader,
  type DocumentStorageOptions,
  type DocumentStorageValidators,
  type DocumentStoreFactory,
} from './store';
export {
  accessDocument,
  canonicalizeLegacySnapshot,
  documentLockName,
  withDocumentLock,
  DocumentLockUnavailableError,
  type DocumentAccessResult,
  type DocumentAccessDeps,
  type LegacyDocumentSnapshot,
  type LegacyDocumentStore,
} from './migration';
export { validateAppScene, validateAppStage } from './validators';
