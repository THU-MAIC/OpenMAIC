/**
 * Host extension hooks: the host-facing surface.
 *
 * Registered once, from `instrumentation.ts` `register()`, next to the owner
 * auth methods:
 *
 * ```ts
 * const { configurePersistenceHooks, configureAssetByteStore } =
 *   await import('@/lib/server/persistence-hooks');
 * configurePersistenceHooks({ name: 'my-host', courses, library, beforeAssetAllocate });
 * configureAssetByteStore({ name: 'my-object-store', create, signsReadUrls: true });
 * ```
 *
 * Server-only. See `./types.ts` for what each hook is given and when it runs.
 */
export type {
  AssetAllocateRequest,
  AssetByteStoreContext,
  AssetByteStoreRegistration,
  BeforeAssetAllocate,
  CourseAttributes,
  CourseCreateContext,
  CourseCreateDecision,
  CourseHooks,
  CourseReadContext,
  CourseReadDecision,
  DocumentActor,
  LibraryListContext,
  LibraryProvider,
  PersistenceHooks,
  Queryable,
} from './types';
export type { MaterialByteStore } from '../materials/bytes';
export {
  configureAssetByteStore,
  configureMaterialByteStore,
  configurePersistenceHooks,
} from './registry';
