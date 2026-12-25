import { createLogger } from '@/lib/logger';
import { configuredAssetByteEgress } from '@/lib/persistence/asset-byte-egress';
import {
  assertServer,
  boundMethod,
  isOptionalFunction,
  unknownKey,
  unknownKeyMessage,
} from '@/lib/server/host-hook-registration';

import type { MaterialByteStore } from '../materials/bytes';
import type {
  AssetByteStoreRegistration,
  CourseHooks,
  LibraryProvider,
  PersistenceHooks,
} from './types';

const log = createLogger('PersistenceHooks');

/**
 * The process-wide host extension hooks, registered the way the owner
 * auth methods are (`lib/server/identity/registry.ts`): once, from
 * `instrumentation.ts` `register()`, before the server serves a request.
 *
 * Two entry points, because they are consumed by different layers and sealed
 * at different moments: {@link configurePersistenceHooks} (course creation,
 * the library listing, upload admission) is sealed by the first request that
 * reads the hooks, and {@link configureAssetByteStore} by the first byte store
 * built -- the persistence provider's, or the collector's. Configuring either
 * after its first use throws: a process must not serve some requests with a
 * hook and others without.
 *
 * The state lives on `globalThis` because Next can evaluate this module more
 * than once in one process (the instrumentation hook and route bundles), and
 * all of them must see the one registration.
 */

interface RegistryState {
  hooks?: PersistenceHooks;
  hooksInUse?: boolean;
  byteStore?: AssetByteStoreRegistration;
  byteStoreInUse?: boolean;
  materialByteStore?: MaterialByteStore;
  materialByteStoreInUse?: boolean;
}

const REGISTRY_KEY = Symbol.for('openmaic.persistence-hooks.registry');
const globalState = globalThis as typeof globalThis & { [REGISTRY_KEY]?: RegistryState };
function registry(): RegistryState {
  return (globalState[REGISTRY_KEY] ??= {});
}

const NO_HOOKS: PersistenceHooks = Object.freeze({ name: 'default' });

const HOOK_KEYS = [
  'name',
  'courses',
  'authorizeCreate',
  'onCreate',
  'library',
  'beforeAssetAllocate',
];
const COURSE_HOOK_KEYS = ['authorizeCreate', 'onCreated'];
const MATERIAL_STORE_METHODS = ['put', 'get', 'delete', 'deletePrefix'] as const;
const BYTE_STORE_KEYS = ['name', 'create', 'signsReadUrls'];

/** One read of every hook, so what is validated is exactly what is stored. */
interface HooksSnapshot {
  name: unknown;
  courses: unknown;
  coursesAuthorizeCreate: unknown;
  coursesOnCreated: unknown;
  authorizeCreate: unknown;
  onCreate: unknown;
  beforeAssetAllocate: unknown;
  library: unknown;
  libraryName: unknown;
  libraryList: unknown;
}

function snapshotHooks(hooks: PersistenceHooks): HooksSnapshot | undefined {
  if (!hooks || typeof hooks !== 'object') return undefined;
  const library: unknown = hooks.library;
  const libraryObject =
    library && typeof library === 'object' ? (library as LibraryProvider) : undefined;
  const courses: unknown = hooks.courses;
  const coursesObject = courses && typeof courses === 'object' ? (courses as CourseHooks) : {};
  return {
    name: hooks.name,
    courses,
    coursesAuthorizeCreate: coursesObject.authorizeCreate,
    coursesOnCreated: coursesObject.onCreated,
    authorizeCreate: hooks.authorizeCreate,
    onCreate: hooks.onCreate,
    beforeAssetAllocate: hooks.beforeAssetAllocate,
    library,
    libraryName: libraryObject?.name,
    libraryList: libraryObject?.list,
  };
}

function describeHooksProblem(
  hooks: PersistenceHooks,
  snapshot: HooksSnapshot | undefined,
): string | undefined {
  if (!snapshot) return 'expects an object';
  if (typeof snapshot.name !== 'string' || !snapshot.name) return 'expects a non-empty name';
  // A misspelled hook is reported rather than silently never called.
  const unknown = unknownKey(hooks, HOOK_KEYS);
  if (unknown !== undefined) return unknownKeyMessage(unknown, HOOK_KEYS, 'hook');
  if (!isOptionalFunction(snapshot.authorizeCreate)) {
    return 'expects authorizeCreate to be a function';
  }
  if (!isOptionalFunction(snapshot.onCreate)) return 'expects onCreate to be a function';
  if (snapshot.courses !== undefined) {
    if (!snapshot.courses || typeof snapshot.courses !== 'object') {
      return 'expects courses to be { authorizeCreate?, onCreated? }';
    }
    const unknownCourseHook = unknownKey(snapshot.courses, COURSE_HOOK_KEYS);
    if (unknownCourseHook !== undefined) {
      return unknownKeyMessage(unknownCourseHook, COURSE_HOOK_KEYS, 'courses hook');
    }
    if (!isOptionalFunction(snapshot.coursesAuthorizeCreate)) {
      return 'expects courses.authorizeCreate to be a function';
    }
    if (!isOptionalFunction(snapshot.coursesOnCreated)) {
      return 'expects courses.onCreated to be a function';
    }
    if (snapshot.authorizeCreate !== undefined || snapshot.onCreate !== undefined) {
      return (
        'cannot combine courses with the deprecated authorizeCreate and onCreate: ' +
        'move them to courses.authorizeCreate and courses.onCreated'
      );
    }
  }
  if (!isOptionalFunction(snapshot.beforeAssetAllocate)) {
    return 'expects beforeAssetAllocate to be a function';
  }
  if (
    snapshot.library !== undefined &&
    (typeof snapshot.library !== 'object' ||
      snapshot.library === null ||
      typeof snapshot.libraryName !== 'string' ||
      !snapshot.libraryName ||
      typeof snapshot.libraryList !== 'function')
  ) {
    return 'expects library to be { name, list(context) }';
  }
  return undefined;
}

/**
 * Register the process-wide persistence hooks. Server-only and single-shot:
 * call it once from `instrumentation.ts` `register()`. Throws -- failing the
 * boot -- when called twice, after the hooks were first read, or with a value
 * that is not a {@link PersistenceHooks} (including an unknown hook name, so a
 * misspelled hook is reported rather than silently never called).
 */
export function configurePersistenceHooks(hooks: PersistenceHooks): void {
  assertServer('configurePersistenceHooks');
  const state = registry();
  if (state.hooks) {
    throw new Error(
      `Persistence hooks are already configured (${state.hooks.name}); ` +
        'configurePersistenceHooks may be called once per process.',
    );
  }
  if (state.hooksInUse) {
    throw new Error(
      'configurePersistenceHooks was called after persistence started using hooks. Call it from ' +
        'instrumentation.ts register(), before the server serves a request.',
    );
  }
  const snapshot = snapshotHooks(hooks);
  const problem = describeHooksProblem(hooks, snapshot);
  if (problem || !snapshot) throw new Error(`configurePersistenceHooks ${problem}`);
  // Each hook was read exactly once, above, and is bound to the object the
  // host passed: what was validated is what runs, whether the host wrote a
  // plain object or a class instance.
  const library = snapshot.library as object | undefined;
  const courses = snapshot.courses as object | undefined;
  const stored: PersistenceHooks = {
    name: snapshot.name as string,
    courses: courses
      ? Object.freeze({
          authorizeCreate: boundMethod<CourseHooks['authorizeCreate']>(
            courses,
            snapshot.coursesAuthorizeCreate,
          ),
          onCreated: boundMethod<CourseHooks['onCreated']>(courses, snapshot.coursesOnCreated),
        })
      : undefined,
    authorizeCreate: boundMethod(hooks, snapshot.authorizeCreate),
    onCreate: boundMethod(hooks, snapshot.onCreate),
    beforeAssetAllocate: boundMethod(hooks, snapshot.beforeAssetAllocate),
    library: library
      ? Object.freeze({
          name: snapshot.libraryName as string,
          list: boundMethod<LibraryProvider['list']>(library, snapshot.libraryList)!,
        })
      : undefined,
  };
  state.hooks = Object.freeze(stored);
}

/** The registered hooks, or none. Reading them seals the registration. */
export function getPersistenceHooks(): PersistenceHooks {
  const state = registry();
  state.hooksInUse = true;
  return state.hooks ?? NO_HOOKS;
}

/**
 * Register the process-wide asset byte store. Server-only and single-shot,
 * like {@link configurePersistenceHooks}. Also throws while `ASSET_S3_BUCKET`
 * is set: that variable selects the built-in S3 layer this call replaces, and
 * accepting both would silently ignore one of them.
 */
export function configureAssetByteStore(registration: AssetByteStoreRegistration): void {
  assertServer('configureAssetByteStore');
  const state = registry();
  if (state.byteStore) {
    throw new Error(
      `An asset byte store is already configured (${state.byteStore.name}); ` +
        'configureAssetByteStore may be called once per process.',
    );
  }
  if (state.byteStoreInUse) {
    throw new Error(
      'configureAssetByteStore was called after an asset byte store was built. Call it from ' +
        'instrumentation.ts register(), before the server serves a request.',
    );
  }
  const name: unknown =
    registration && typeof registration === 'object' ? registration.name : undefined;
  const create: unknown =
    registration && typeof registration === 'object' ? registration.create : undefined;
  const signsReadUrls: unknown =
    registration && typeof registration === 'object' ? registration.signsReadUrls : undefined;
  if (
    typeof name !== 'string' ||
    !name ||
    typeof create !== 'function' ||
    (signsReadUrls !== undefined && typeof signsReadUrls !== 'boolean')
  ) {
    throw new Error(
      'configureAssetByteStore expects { name, create(context), signsReadUrls?: boolean }',
    );
  }
  const unknown = unknownKey(registration, BYTE_STORE_KEYS);
  if (unknown !== undefined) {
    throw new Error(
      `configureAssetByteStore ${unknownKeyMessage(unknown, BYTE_STORE_KEYS, 'key')}`,
    );
  }
  if (process.env.ASSET_S3_BUCKET?.trim()) {
    throw new Error(
      'ASSET_S3_BUCKET selects the built-in S3 byte store and cannot be combined with a ' +
        `configured asset byte store (${name}). Unset it.`,
    );
  }
  // Read once and bound, for the same reason as the persistence hooks.
  state.byteStore = Object.freeze({
    name,
    create: boundMethod<AssetByteStoreRegistration['create']>(registration, create)!,
    ...(signsReadUrls === undefined ? {} : { signsReadUrls: signsReadUrls as boolean }),
  });
}

/**
 * The registered byte store, or `undefined` for the built-in choice. Reading
 * it seals the registration; only the byte store factory in
 * `lib/persistence/asset-byte-store.ts` calls this.
 */
export function getAssetByteStoreRegistration(): AssetByteStoreRegistration | undefined {
  const state = registry();
  state.byteStoreInUse = true;
  return state.byteStore;
}

/**
 * Register where the files of materials outside the asset pool are kept,
 * instead of the data directory. Server-only and single-shot, like
 * {@link configurePersistenceHooks}. Apart from {@link configureAssetByteStore}
 * because these objects have path-like keys, not content hashes, and are also
 * deleted by folder.
 */
export function configureMaterialByteStore(store: MaterialByteStore): void {
  assertServer('configureMaterialByteStore');
  const state = registry();
  if (state.materialByteStore) {
    throw new Error('configureMaterialByteStore may be called once per process.');
  }
  if (state.materialByteStoreInUse) {
    throw new Error(
      'configureMaterialByteStore was called after the material byte store was used. Call it ' +
        'from registerHost() in host/server.ts.',
    );
  }
  if (MATERIAL_STORE_METHODS.some((method) => typeof store?.[method] !== 'function')) {
    throw new Error('configureMaterialByteStore expects { put, get, delete, deletePrefix }');
  }
  state.materialByteStore = store;
}

/** The registered material byte store, if any. Reading it seals the registration. */
export function getConfiguredMaterialByteStore(): MaterialByteStore | undefined {
  const state = registry();
  state.materialByteStoreInUse = true;
  return state.materialByteStore;
}

/**
 * Boot-time validation, called from `instrumentation.ts` after the host has
 * registered. Does not seal anything. Warns when a deprecated create hook is
 * registered. Throws when:
 *
 * - `ASSET_S3_BUCKET` is set beside a configured byte store (set after
 *   registration, so the registration-time check could not see it);
 * - `ASSET_BYTE_EGRESS=redirect` is set and the configured byte store does not
 *   declare `signsReadUrls`. The built-in layers keep their behavior (the
 *   PostgreSQL column falls back to direct bytes), but a host store that
 *   cannot sign would otherwise be discovered only when the first read found
 *   no signer, so it stops the server instead.
 */
export function validatePersistenceHooksConfiguration(): void {
  const { byteStore, hooks } = registry();
  if (hooks?.authorizeCreate || hooks?.onCreate) {
    log.warn(
      `Persistence hooks ${hooks.name} register authorizeCreate or onCreate, which run inside ` +
        'the transaction that creates a course. They still work, are deprecated, and will be ' +
        'removed in v1.8.0: use courses.authorizeCreate and courses.onCreated instead.',
    );
  }
  if (!byteStore) return;
  if (process.env.ASSET_S3_BUCKET?.trim()) {
    throw new Error(
      `ASSET_S3_BUCKET cannot be combined with a configured asset byte store (${byteStore.name}).`,
    );
  }
  if (
    configuredAssetByteEgress(process.env.ASSET_BYTE_EGRESS) === 'redirect' &&
    byteStore.signsReadUrls !== true
  ) {
    throw new Error(
      `ASSET_BYTE_EGRESS=redirect requires a byte store that signs read URLs, and the configured ` +
        `asset byte store (${byteStore.name}) does not declare signsReadUrls: true. Unset ` +
        'ASSET_BYTE_EGRESS or register a store that implements signReadUrl.',
    );
  }
}

export function resetPersistenceHooksForTests(): void {
  delete globalState[REGISTRY_KEY];
}
