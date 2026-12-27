/**
 * Host extension hooks for server persistence.
 *
 * Four points where a host adds product behavior without forking a route:
 *
 * - {@link CourseHooks}: admit or refuse the creation of a course and attach
 *   attributes to it, hear of it once it is created, and decide who besides
 *   its owner may read it.
 * - {@link LibraryProvider}: which courses the Runtime's `GET /v1/courses` lists
 *   besides the owner's own.
 * - {@link BeforeAssetAllocate}: refuse an asset upload before anything is
 *   stored or counted against a quota.
 * - {@link AssetByteStoreRegistration}: the byte layer asset bytes live in, for
 *   the request path and the offline collector alike.
 *
 * All of them are registered once, at server bootstrap, from
 * `instrumentation.ts` `register()` (see `./registry.ts`). With nothing
 * registered, every point behaves exactly as it did before the hook existed.
 */
import type { AssetByteStore } from '@openmaic/storage/asset/pg';
import type { Queryable } from '@openmaic/storage/document/pg';

import type { OwnerPrincipal } from '@/lib/server/identity/types';

export type { Queryable };

/**
 * Who a document write is performed for. Discriminated by `source`, so a hook
 * cannot mistake one kind of write for the other:
 *
 * - `'request'`: a request-driven write (`/api/persistence`, `/api/stages/{id}/copy`,
 *   a command of the Runtime).
 *   `principal` is what the owner identity seam resolved for that request.
 * - `'background'`: an agent run writing on the owner's behalf after the
 *   request that started it has ended. A run records only the owner id, so
 *   there is no principal, and the hooks never re-derive one. It is not a
 *   trusted or internal caller: the owner started it, and a policy that
 *   limits what an owner may create must apply to it as well.
 *
 * `ownerId` is always the owner the course is created under.
 */
export type DocumentActor =
  | {
      readonly source: 'request';
      readonly ownerId: string;
      readonly principal: OwnerPrincipal;
    }
  | {
      readonly source: 'background';
      readonly ownerId: string;
      readonly principal?: undefined;
    };

/**
 * String key/value pairs a host attaches to a course when it admits it, kept
 * in `course_host_attributes`. Never shown to the course's owner.
 */
export type CourseAttributes = Readonly<Record<string, string>>;

/** A course being created, as {@link CourseHooks} is told about it. */
export interface CourseCreateContext {
  readonly actor: DocumentActor;
  readonly courseId: string;
}

/** The answer of {@link CourseHooks.authorizeCreate}. */
export type CourseCreateDecision =
  | {
      readonly allow: true;
      /** Stored with the course (at most 8 KiB as JSON). */
      readonly attributes?: CourseAttributes;
    }
  | {
      readonly allow: false;
      /** Shown to the client in the `403 CREATE_REFUSED` error body. */
      readonly message?: string;
    };

/** Who wants to read which course, as {@link CourseHooks.authorizeRead} is asked. */
export interface CourseReadContext {
  /**
   * The reader. For a read that has no request (an agent run, the report of a
   * project) it is known by its owner id alone: `channel` is `'stored'`, and
   * roles a request would have brought are missing. Decide by `ownerId` where
   * that matters.
   */
  readonly principal: OwnerPrincipal;
  readonly courseId: string;
  /** Who owns the course; never the reader. */
  readonly ownerId: string;
}

/** The answer of {@link CourseHooks.authorizeRead}. */
export type CourseReadDecision = { readonly allow: boolean };

/**
 * A host's say in the creation and the reading of courses. It never receives core's database
 * transaction: what must exist exactly when the course does goes into the
 * attributes, and the host writes its own tables on its own connection.
 */
export interface CourseHooks {
  /**
   * May this actor create this course? Called once per created course, before
   * it commits. A refusal rolls the creation back and answers
   * `403 CREATE_REFUSED`. The creation holds locks while it waits, so answer
   * fast: a throw, a malformed answer or none within 5 seconds fails the
   * creation with a `500`, and nothing is created. No other connection sees
   * the course yet, so rows that reference it belong in {@link onCreated}.
   */
  authorizeCreate?(context: CourseCreateContext): Promise<CourseCreateDecision>;
  /**
   * Told once a course was created and committed, with the attributes
   * {@link authorizeCreate} attached.
   *
   * Best effort and **at most once: a call can be missed.** A process that
   * stops between the commit and the call never repeats it, and a throw or a
   * rejection is logged and ignored. So:
   *
   * - write what it does so that it can run again (an upsert), and repeat it
   *   for missed courses from the stored attributes;
   * - do not make an owner's access to its own course depend on it. Core lists
   *   and serves an owner's courses from its own ownership records.
   *
   * Not awaited: the response of the creation can arrive first.
   */
  onCreated?(
    event: CourseCreateContext & { readonly attributes: CourseAttributes },
  ): void | Promise<void>;
  /**
   * May this principal read this course of another owner? Without it, whoever
   * knows a course's id may. A refusal answers as a course that does not
   * exist, for the course, its state, a copy of it and its media.
   *
   * Also asked when a course names a file of the old shared partition that other
   * courses use, so that a refused file cannot be read through a course of
   * one's own.
   *
   * Not asked about an owner reading its own course, nor for a list. Asked at
   * every read, so often more than once for one page of a course: once for
   * each image and recording too. Keep it fast. A throw, a malformed answer or
   * none within 5 seconds fails the read.
   */
  authorizeRead?(context: CourseReadContext): Promise<CourseReadDecision>;
  /**
   * Restore a missing file of an earlier course after read access is granted.
   * Write the complete file to destination and return true, or return false
   * when absent. Throw on failure.
   */
  fetchMedia?(context: {
    readonly courseId: string;
    readonly segments: readonly string[];
    readonly destination: string;
  }): Promise<boolean>;
}

/** What {@link LibraryProvider.list} is given. */
export interface LibraryListContext {
  readonly principal: OwnerPrincipal;
  /**
   * A pooled connection for the provider's own reads. Not a transaction.
   *
   * @deprecated Read the host's tables on the host's own connection.
   */
  readonly queryable: Queryable;
  /** The default listing: the ids of the principal's own live courses. */
  ownedStageIds(): Promise<string[]>;
}

/**
 * Which courses the Runtime lists for a principal besides its own
 * (`GET /v1/courses`), and lets it read (`lib/server/courses/access.ts`).
 *
 * The provider chooses ids; it does not build list items. The Runtime lists
 * them among the owner's own courses, the last changed first, without
 * duplicates, and drops every id that names no live course -- one without an
 * ownership row, or a deleted course. A provider cannot hide the principal's
 * own courses. `folderId` is reported only for the principal's own courses:
 * another owner's folder means nothing here.
 *
 * Reads are capability-by-id, so listing an id is handing it out: a provider
 * lists another owner's course only when the principal is entitled to know
 * the id (it saved it, it was shared with it). That decision is the host's.
 */
export interface LibraryProvider {
  /** Short label for logs and boot errors. */
  readonly name: string;
  list(context: LibraryListContext): Promise<readonly string[]>;
}

/**
 * An upload {@link BeforeAssetAllocate} is asked about. No body.
 *
 * `operation` and `assetId` are the storage handler's own routing decision,
 * made on the decoded path it serves; base a policy on them rather than on
 * matching `url`, whose spelling the handler normalizes.
 */
export interface AssetAllocateRequest {
  /** `create`: `POST /assets`. `replace`: `PUT /assets/{id}/content`. */
  readonly operation: 'create' | 'replace';
  /** The asset being replaced, decoded as the handler decodes it. Only on `replace`. */
  readonly assetId?: string;
  readonly method: string;
  /** The request URL as received, for logging. */
  readonly url: string;
  readonly headers: Headers;
}

/**
 * Called for every request that stores asset bytes over
 * `/api/persistence/assets` -- an allocation (`POST /assets`) or a replace
 * (`PUT /assets/{id}/content`) -- after the owner is resolved and before the
 * upload body is read: no bytes are stored and no quota is counted yet.
 * Resolve `undefined` to let the upload proceed, or a `Response` to answer the
 * request with it instead.
 *
 * Scope: HTTP uploads. A course package is asked about as a whole instead
 * (`authorizeUpload` of the generation run hooks). Media an agent run generates
 * on the server (images, videos) is stored by the run directly; it is bounded
 * by the per-owner quota and by which generation tools the deployment enables,
 * not by this hook.
 */
export type BeforeAssetAllocate = (
  principal: OwnerPrincipal,
  req: AssetAllocateRequest,
) => Promise<Response | undefined>;

/** The hooks {@link configurePersistenceHooks} registers. Every hook is optional. */
export interface PersistenceHooks {
  /** Short label for logs and boot errors. */
  readonly name: string;
  /** The creation of courses. */
  readonly courses?: CourseHooks;
  readonly library?: LibraryProvider;
  readonly beforeAssetAllocate?: BeforeAssetAllocate;
}

/** What {@link AssetByteStoreRegistration.create} is given. */
export interface AssetByteStoreContext {
  /** The caller's database connection (the request pool, or the collector's own). */
  readonly queryable: Queryable;
}

/**
 * The byte layer asset bytes live in, replacing the built-in choice
 * (`ASSET_S3_BUCKET` set: S3; unset: a PostgreSQL column).
 *
 * `create` is called lazily, by the persistence request path and by the
 * offline collector, each with its own connection; both always use this one
 * registration, so the collector deletes through the layer the route wrote
 * through. A failed `create` fails asset requests only, and is retried on the
 * next one.
 *
 * The store must keep its bytes outside the registry's PostgreSQL and say so
 * with `writesOutsideRegistryDatabase: true` (see `AssetByteStore` in
 * `@openmaic/storage`). The flag is trusted, not checked: a store that sets it
 * but writes through the registry database can deadlock the registry's write
 * transaction. An in-database byte layer is the built-in default and cannot be
 * registered.
 */
export interface AssetByteStoreRegistration {
  /** Short label for logs and boot errors. */
  readonly name: string;
  create(context: AssetByteStoreContext): AssetByteStore | Promise<AssetByteStore>;
  /**
   * Whether the stores `create` returns implement `signReadUrl`. Required for
   * `ASSET_BYTE_EGRESS=redirect`, which is refused at boot without it. A store
   * that declares it but cannot sign is logged and served with direct bytes;
   * the collector never signs.
   */
  readonly signsReadUrls?: boolean;
}
