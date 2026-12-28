import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';

import {
  DSL_VERSION,
  DSL_VERSION_KEY,
  dslVersionOf,
  migrate,
  needsMigration,
  type Scene,
  type Stage,
} from '@openmaic/dsl';
import {
  PgDocumentStore,
  type Queryable,
  type WithTransaction,
} from '@openmaic/storage/document/pg';
import type {
  DocumentFolder,
  DocumentFolderStore,
  DocumentStore,
  DocumentSummary,
  MaicDocument,
  SceneLike,
  SceneValidator,
  StageValidator,
} from '@openmaic/storage';
import { DocumentNotFoundError, DocumentVersionError } from '@openmaic/storage';

import { projectDesignForCopy } from '@/lib/pbl/v2/runtime/persisted-scene';
import type { AppScene } from '@/lib/types/stage';
import { putSceneBringingCurrent } from '@/lib/server/agent-runtime/document-writes';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { hostAllowsCourseRead } from '@/lib/server/persistence-hooks/course-read';
import {
  BACKGROUND_CREATE_REFUSED_MESSAGE,
  CREATE_REFUSED,
  runCreateHooks,
  type CreateHooks,
} from '@/lib/server/persistence-hooks/course-create';
import { getPersistenceHooks } from '@/lib/server/persistence-hooks/registry';
import type { DocumentActor } from '@/lib/server/persistence-hooks/types';
import { sanitizeSceneContent } from '@/lib/server/sanitize-scene-content';

import { assetReferencePrincipalsForOwner, writeWithinReadableAssets } from './owner-assets';
import { refuseSecondGuideCourse } from './guide-courses';
import {
  queryableFor,
  runOwnerTransaction,
  runTransaction,
  type OwnerTransaction,
  type TransactionSource,
} from './owner-transaction';
import {
  claimStageMeta,
  markStageGenerationComplete,
  StageAccessError,
  tombstoneStageMeta,
} from './stage-meta';
import { STAGE_META_OWNERSHIP } from './stage-meta-ownership';
import { bumpResourceRevision } from './resource-revisions';

export type { PoolClientLike, TransactionSource } from './owner-transaction';

/**
 * Where a store runs its operations: each in a transaction it opens on `pool`,
 * or all of them in the open `transaction` of its owner. A write that throws
 * may have written already, so in an open transaction its error must end it.
 */
export type DocumentConnection =
  | { pool: TransactionSource; transaction?: undefined }
  | { transaction: OwnerTransaction; pool?: undefined };

export type OwnerBoundDocumentStoreOptions = DocumentConnection & OwnerBoundStoreOptions;

interface OwnerBoundStoreOptions {
  ownerId: string;
  validateScene: SceneValidator;
  validateStage: StageValidator;
  /** Runner-only lease fence, evaluated inside every mutation transaction. */
  mutationFence?: (queryable: Queryable) => Promise<void>;
  /**
   * The generation run writing through this store (with its lease fence).
   * A course whose run is still producing it refuses every other writer's
   * content writes with `COURSE_GENERATING`; the run's own go through.
   */
  generationRunId?: string;
  /**
   * The principal the request writing through this store was resolved to.
   * Passed to the course hooks; absent for a background agent run, which
   * knows only the owner id. Must be the principal of `ownerId`.
   */
  principal?: OwnerPrincipal;
  /** The create hooks; defaults to the registered ones (`configurePersistenceHooks`). */
  createHooks?: CreateHooks;
}

export { BACKGROUND_CREATE_REFUSED_MESSAGE, CREATE_REFUSED };

/**
 * A document with its slide HTML restricted to the renderer's vocabulary.
 *
 * Slide text, shape text, table cells and LaTeX snapshots are HTML that the
 * classroom renders with `dangerouslySetInnerHTML`, and document reads are
 * capability-by-id: a course link is enough to load any owner's course. So
 * every document this store writes or returns passes through the same policy
 * `/api/classroom` applies. Writes keep new rows clean; reads cover rows
 * stored before this was enforced. Same scope as that route: the stage and
 * the scenes, never the outline.
 */
function sanitizedDocument<TScene extends SceneLike, TStage extends Stage>(
  doc: MaicDocument<TScene, TStage>,
): MaicDocument<TScene, TStage> {
  return {
    ...doc,
    stage: sanitizeSceneContent(doc.stage),
    scenes: sanitizeSceneContent(doc.scenes),
  };
}

// Old courses may still embed the author's work in a project or its v1
// mirror. A shared link grants the design only, including on single-page
// reads and refreshes. Leave the stored source intact for the author's study.
function sharedScene<T extends SceneLike>(scene: T): T {
  const page = scene as T & AppScene;
  if (page.content?.type !== 'pbl' || (!page.content.projectV2 && !page.content.projectConfig))
    return scene;
  return projectDesignForCopy(page) as typeof page;
}

/** Compare stored content, never learner state supplied by the editor. */
async function preserveProjectWork(
  tx: OwnerTransaction,
  stageId: string,
  before: SceneLike,
  after?: SceneLike,
) {
  const { content } = before as AppScene;
  if (
    content?.type !== 'pbl' ||
    isDeepStrictEqual(content, (after as AppScene | undefined)?.content)
  )
    return;
  const { preserveEmbeddedWorkIn } = await import('@/lib/server/guided-study/store');
  await preserveEmbeddedWorkIn(tx, stageId, before.id, content);
}

type OwnershipMode = 'create' | 'mutate' | 'read' | 'delete' | 'library';
export interface PendingOperation {
  stageId?: string;
  mode: OwnershipMode;
  /** A create that must insert: any existing course under the id refuses it. */
  exclusive?: CreateDocumentOptions;
  /** A mutation's own rows, on its transaction (see {@link MutationOptions}). */
  inTransaction?: (queryable: Queryable) => Promise<void>;
  /**
   * Changes the course's content, which its generation run owns until it
   * completes (every write but deletion and library organization).
   */
  content?: boolean;
  /**
   * A whole-document write whose outline says generation is complete: the
   * ownership row's mirror of that flag is set in the same transaction.
   */
  completesGeneration?: boolean;
  /** Set by a read's gate: who owns the course it found. */
  courseOwnerId?: string;
}

/**
 * The operation a store's transaction gates, carried in the caller's async
 * context. One storage serves every store: a server builds a store per
 * request, and each `AsyncLocalStorage` that has run stays registered with
 * `async_hooks` for good, so one per store would make every later promise
 * pay for every store ever built. A context holds an immutable snapshot of
 * each store's current operation, so a store sees only its own, and a context
 * keeps no operation a store has already replaced in it.
 */
const operationsByScope = new AsyncLocalStorage<ReadonlyMap<OperationScope, PendingOperation>>();
const NO_OPERATIONS: ReadonlyMap<OperationScope, PendingOperation> = new Map();

/**
 * One store's view of {@link operationsByScope}.
 * @internal Exported for tests.
 */
export class OperationScope {
  run<T>(operation: PendingOperation, body: () => Promise<T>): Promise<T> {
    // The copy holds one entry per store in this causal context (1-2 on a request path).
    const operations = new Map(operationsByScope.getStore() ?? NO_OPERATIONS);
    return operationsByScope.run(operations.set(this, operation), body);
  }

  current(): PendingOperation | undefined {
    return operationsByScope.getStore()?.get(this);
  }
}

/** Whether a document's outline records its generation as complete. */
function outlineCompletesGeneration(outline: unknown): boolean {
  return (
    typeof outline === 'object' &&
    outline !== null &&
    (outline as { generationComplete?: unknown }).generationComplete === true
  );
}

function patchedFields(current: object, patch: FieldPatch | undefined): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries({ ...current, ...patch }).filter(([, value]) => value !== null),
  );
}

/** The stored page with the changed fields of `scene`. What a page holds depends on its type. */
function changedPage<TScene extends SceneLike>(
  stored: TScene,
  scene: TScene,
  changed: readonly string[],
): TScene {
  const names = new Set([...changed, 'updatedAt']);
  if (names.has('type') || names.has('content')) names.add('type').add('content');
  const from = scene as unknown as Record<string, unknown>;
  const patch = Object.fromEntries([...names].map((name) => [name, from[name] ?? null]));
  return { ...patchedFields(stored, patch), id: stored.id, stageId: stored.stageId } as TScene;
}

/** What a producer recorded beside the plan stays, as in any save of the outline. */
function patchedOutline(current: unknown, patch: FieldPatch, now: number) {
  const outline = typeof current === 'object' && current !== null ? current : {};
  return {
    ...patchedFields({ outlines: [], createdAt: now, ...outline }, patch),
    updatedAt: now,
  };
}

/** What a scene write may add to its transaction. */
export interface MutationOptions {
  /**
   * Runs on the write's transaction after the write, before COMMIT: whatever
   * it writes commits or rolls back with the scene (a generation run's
   * checkpoint, say).
   */
  inTransaction?: (queryable: Queryable) => Promise<void>;
}

/** What {@link CreateOnlyDocumentStore.createDocument} may add to its transaction. */
export interface CreateDocumentOptions {
  /**
   * Runs on the create's transaction after the course, its ownership row and
   * the host create hooks, before COMMIT: whatever it writes commits or rolls
   * back with the course.
   */
  inTransaction?: (queryable: Queryable) => Promise<void>;
}

/**
 * A create was refused because a course already holds the id: live or
 * deleted, this owner's or another's. Nothing was written.
 */
export class StageIdTakenError extends Error {
  readonly code = 'STAGE_ID_TAKEN' as const;

  constructor(
    readonly stageId: string,
    /** Who has it: this owner, still or until it was deleted, or someone else. */
    readonly holder: 'owner' | 'owner-deleted' | 'other',
  ) {
    super(`a course with the id ${JSON.stringify(stageId)} already exists`);
    this.name = 'StageIdTakenError';
  }
}

export function isStageIdTakenError(error: unknown): error is StageIdTakenError {
  return (
    error instanceof StageIdTakenError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'STAGE_ID_TAKEN')
  );
}

/**
 * The create-only write, for server flows that mint a course and must never
 * replace one: `saveDocument` treats a save of an id this owner already holds
 * as an update, which a concurrent create of the same id (another tab, an
 * import) would silently lose to.
 */
export interface CreateOnlyDocumentStore<TScene extends SceneLike, TStage extends Stage> {
  createDocument(doc: MaicDocument<TScene, TStage>, options?: CreateDocumentOptions): Promise<void>;
  /** `putScene`, with rows of the caller's own committed in the same transaction. */
  putScene(stageId: string, scene: TScene, options?: MutationOptions): Promise<void>;
  /** A targeted read-modify-write of one scene (see the store's own documentation). */
  mutateScene(
    stageId: string,
    sceneId: string,
    mutate: (scene: TScene | null) => TScene | null,
    after?: SceneMutationHook,
    options?: SceneMutationOptions,
  ): Promise<boolean>;
  /**
   * `mutateScene` for the course's own fields: null leaves them as they are. A
   * course an older version stored is migrated with the write.
   */
  mutateStage(
    stageId: string,
    mutate: (stage: TStage) => TStage | null,
    after?: SceneMutationHook,
  ): Promise<boolean>;
}

export interface SceneMutationOptions {
  /**
   * Migrate a course an older version stored together with this write. Without
   * it such a course refuses the write (`DocumentVersionError`).
   */
  bringCurrent?: boolean;
}

/** What {@link StageRowStore.renameStage} writes. */
export interface StageRename {
  name: string;
  /** Replaces the description; absent leaves it as it is. */
  description?: string;
}

export interface CourseChangeStore<TScene extends SceneLike, TStage extends Stage> {
  /**
   * Read the current document and save what `change` makes of it, in one
   * transaction that holds the course's ownership row, so nothing another writer
   * saves is lost in between. `change` may run again and must not wait for
   * anything; null leaves the course as it is. Answers what was saved, or null.
   */
  changeDocument(
    stageId: string,
    change: (document: MaicDocument<TScene, TStage>) => MaicDocument<TScene, TStage> | null,
  ): Promise<MaicDocument<TScene, TStage> | null>;
}

/** Fields to set; one that is null is dropped, one that is absent stays. */
export type FieldPatch<T = Record<string, unknown>> = { readonly [K in keyof T]?: T[K] | null };

/** A change of a course that is applied whole (see {@link CourseEditStore}). */
export interface CourseEdit<TScene extends SceneLike> {
  /** `changed`: the fields to set on the page as it is stored; all of them when absent. */
  readonly scenes: readonly { readonly scene: TScene; readonly changed?: readonly string[] }[];
  readonly moved: readonly { readonly id: string; readonly order: number }[];
  readonly removed: readonly string[];
  readonly stage?: FieldPatch;
  readonly outline?: FieldPatch;
}

export interface CourseEditStore<TScene extends SceneLike> {
  /**
   * Apply an edit whose content the caller has checked to the course as it is
   * stored now. Each page it names is written once, which raises that page's
   * revision by one; a page to write that is not there is added, and one that is
   * gone is neither moved nor removed. A page it does not name is written only
   * when another takes its position, and then goes after the last one. A course
   * of an older format is brought up to date first.
   */
  editDocument(stageId: string, edit: CourseEdit<TScene>): Promise<void>;
}

/** The stage row alone, without the course's scenes. */
export interface StageRowStore<TStage extends Stage> {
  /**
   * A read that needs the course's own fields (its roster, say) and none of its
   * scenes. Same read gate as `loadDocument`; a missing, unclaimed or retired
   * course answers null.
   */
  loadStage(stageId: string): Promise<TStage | null>;
  /**
   * Write the course's name and nothing else of it, so what another writer
   * commits meanwhile (a page, the roster) is kept. Same write gate as
   * `saveDocument`, and it moves `updatedAt` and the stage revision as one does.
   */
  renameStage(stageId: string, rename: StageRename): Promise<void>;
}

/** How much one {@link SceneBatchStore.readScenes} loads. */
export interface SceneReadLimits {
  /** A batch ends before the page that would pass this. */
  batchBytes: number;
  /** What must be loaded at once may not be larger. */
  maxBytes: number;
}

export interface SceneBatch<TScene extends SceneLike> {
  scenes: { scene: TScene; rev: number }[];
  /** The other pages asked for that exist, to ask for next. */
  remaining: string[];
}

export interface SceneBatchStore<TScene extends SceneLike> {
  readScenes(
    stageId: string,
    sceneIds: readonly string[],
    limits: SceneReadLimits,
  ): Promise<SceneBatch<TScene> | null>;
}

/** What a page read must load at once is over the reader's limit. Nothing was loaded. */
export class CourseReadTooLargeError extends Error {
  constructor(
    readonly stageId: string,
    readonly maxBytes: number,
  ) {
    super(`course ${JSON.stringify(stageId)}: more than ${maxBytes} bytes to load at once`);
    this.name = 'CourseReadTooLargeError';
  }
}

/** Whether PostgreSQL can store the text: no NUL, no unpaired surrogate. */
export const isStorableText = (text: string): boolean => !UNSTORABLE_TEXT.test(text);

/** A NUL or an unpaired surrogate: PostgreSQL can store no such text, key or not. */
const UNSTORABLE_TEXT =
  /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Runs on a scene mutation's transaction once it decided, before COMMIT:
 * whatever it writes commits or rolls back with the scene. `wrote` says
 * whether the scene was written.
 */
export type SceneMutationHook = (queryable: Queryable, wrote: boolean) => Promise<void>;

interface RawOwnershipRow extends Record<string, unknown> {
  owner_id: string;
  deleted_at: Date | string | null;
}

/**
 * Take the course's ownership row for a write of `tx`'s owner and refuse what
 * the owner may not write: another owner's course, a deleted one, a missing
 * one (unless the write creates it), or the content of a course its generation
 * run is still producing.
 */
async function openCourseIn(
  tx: OwnerTransaction,
  courseId: string,
  operation: PendingOperation,
  generationRunId?: string,
): Promise<void> {
  const { ownerId } = tx.actor;
  if (operation.mode === 'create') {
    // Creates of one course id take turns. The probe below reads
    // `stage_meta` and then `document_stages` in two statements, and a
    // concurrent create of the same id commits both rows in between, so
    // an unserialized second create could find the document row without
    // its ownership row and refuse it as reserved. Serialized, the
    // second create finds the first one's ownership row: for the same
    // owner it is an update (no create hooks run again), for another
    // owner a foreign refusal. Transaction-scoped; taken after the
    // identity lock, and no claim takes it, so it adds no lock-order edge.
    await tx.db.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('openmaic.stage-create:' || $1, 0))",
      [courseId],
    );
  }
  const result = await tx.db.query<RawOwnershipRow>(
    'SELECT owner_id, deleted_at FROM stage_meta WHERE stage_id = $1 FOR UPDATE',
    [courseId],
  );
  const row = result.rows[0];
  if (!row) {
    if (operation.mode !== 'create') throw new StageAccessError(courseId, ownerId, 'unclaimed');
    const occupied = await tx.db.query<{ exists: boolean } & Record<string, unknown>>(
      'SELECT EXISTS(SELECT 1 FROM document_stages WHERE id = $1) AS exists',
      [courseId],
    );
    if (occupied.rows[0]?.exists) {
      if (operation.exclusive) throw new StageIdTakenError(courseId, 'other');
      throw new StageAccessError(courseId, ownerId, 'reserved-document');
    }
    return;
  }
  if (operation.exclusive) {
    const own = row.deleted_at === null ? 'owner' : 'owner-deleted';
    throw new StageIdTakenError(courseId, row.owner_id === ownerId ? own : 'other');
  }
  if (row.owner_id !== ownerId) throw new StageAccessError(courseId, ownerId, 'foreign');
  if (row.deleted_at !== null && operation.mode !== 'delete') {
    throw new StageAccessError(courseId, ownerId, 'tombstoned');
  }
  if (operation.content) {
    // A course is read-only while its generation run produces it.
    // Decided under the ownership row lock taken above, which every
    // run commit into the course takes too.
    const { assertCourseWritableIn } = await import('@/lib/server/generation/run/store');
    await assertCourseWritableIn(tx.db, courseId, generationRunId);
  }
}

/**
 * Finish a create once the course rows are written. "Created" means exactly
 * this: the transaction that inserts the ownership row. A save of a course the
 * owner already holds -- found by {@link openCourseIn}, or committed by a
 * concurrent create of the same id first -- is an update and runs no create
 * hook. The host is asked after the course rows are written and before COMMIT,
 * so a refusal or a throw rolls the course and the ownership row back.
 */
async function finishCreateIn(
  tx: OwnerTransaction,
  courseId: string,
  operation: PendingOperation,
  hooks: CreateHooks,
): Promise<void> {
  const created = await claimStageMeta(tx.db, courseId, tx.actor.ownerId);
  // One guide course per library (see `./guide-courses.ts`).
  if (created) await refuseSecondGuideCourse(tx.db, courseId, tx.actor.ownerId);
  if (operation.completesGeneration) await markStageGenerationComplete(tx.db, courseId);
  if (created) await runCreateHooks(hooks, tx, courseId);
  if (operation.exclusive) {
    // An exclusive create found no row above and holds the create lock,
    // so it must be the transaction that created the course. Anything
    // else is a broken invariant: refuse rather than commit without
    // the rows `inTransaction` owes.
    if (!created) throw new StageIdTakenError(courseId, 'owner');
    await operation.exclusive.inTransaction?.(tx.db);
  }
}

type WithWriteTransaction = <T>(body: (tx: OwnerTransaction) => Promise<T>) => Promise<T>;

class OwnerBoundDocumentStore<TScene extends SceneLike, TStage extends Stage>
  implements
    DocumentStore<TScene, TStage>,
    DocumentFolderStore,
    CreateOnlyDocumentStore<TScene, TStage>,
    SceneBatchStore<TScene>,
    CourseChangeStore<TScene, TStage>,
    CourseEditStore<TScene>,
    StageRowStore<TStage>
{
  constructor(
    private readonly inner: PgDocumentStore<TScene, TStage>,
    private readonly operations: OperationScope,
    private readonly runTransaction: WithTransaction,
    private readonly runWrite: WithWriteTransaction,
    private readonly ownerId: string,
    /** Whom a read is for: the request's principal, or the owner id alone. */
    private readonly reader: OwnerPrincipal | string,
    /** The same store, pinned to one already-open transaction. See its use. */
    private readonly pinnedToTransaction: (queryable: Queryable) => PgDocumentStore<TScene, TStage>,
  ) {}

  /**
   * Run `body` with `operation` as the operation its transaction gates.
   *
   * The operation travels with the call's own async context, never on the
   * instance: one store is shared by every tool of an agent run, and those
   * tools can run concurrently. A field set here and read after the
   * transaction's first await would be overwritten by a concurrent call, so a
   * create could be gated as a read -- no ownership row, no create hooks -- or
   * claimed under another call's stage id.
   */
  private tagged<T>(operation: PendingOperation, body: () => Promise<T>): Promise<T> {
    return this.operations.run(operation, body);
  }

  saveDocument(doc: MaicDocument<TScene, TStage>): Promise<void> {
    return this.tagged(
      {
        stageId: doc.stage.id,
        mode: 'create',
        content: true,
        completesGeneration: outlineCompletesGeneration(doc.outline),
      },
      () => this.inner.saveDocument(sanitizedDocument(doc)),
    );
  }

  /**
   * {@link saveDocument}, refused with {@link StageIdTakenError} when any
   * course holds the id. Decided inside the create's transaction, under the
   * per-id create lock, so two creates of one id cannot both land.
   */
  createDocument(doc: MaicDocument<TScene, TStage>, options: CreateDocumentOptions = {}) {
    return this.tagged(
      {
        stageId: doc.stage.id,
        mode: 'create',
        exclusive: options,
        content: true,
        completesGeneration: outlineCompletesGeneration(doc.outline),
      },
      () => this.inner.saveDocument(sanitizedDocument(doc)),
    );
  }

  putStage(stageId: string, stage: TStage): Promise<void> {
    return this.tagged({ stageId, mode: 'mutate', content: true }, () =>
      this.inner.putStage(stageId, sanitizeSceneContent(stage)),
    );
  }

  async renameStage(stageId: string, { name, description }: StageRename): Promise<void> {
    this.assertStorableId(stageId);
    if (UNSTORABLE_TEXT.test(name) || UNSTORABLE_TEXT.test(description ?? '')) {
      // Worded as the package's own validation errors, which routes answer 400 to.
      throw new Error('@openmaic/storage: invalid stage: name or description is not storable text');
    }
    await this.tagged({ stageId, mode: 'mutate', content: true }, () =>
      this.runTransaction(async (queryable) => {
        // The gate holds the course's ownership row, which every other write of
        // the course takes too, so the version read here is the one written to.
        const { rows } = await queryable.query<{ version: string | null }>(
          'SELECT data ->> $2::text AS version FROM document_stages WHERE id = $1',
          [stageId, DSL_VERSION_KEY],
        );
        if (!rows[0]) {
          throw new DocumentNotFoundError(
            stageId,
            `cannot rename missing course ${JSON.stringify(stageId)}`,
          );
        }
        // An older document stays at its version (reads migrate it, and no
        // migration touches these fields); a newer one is refused, as a save is.
        const version = rows[0].version ?? undefined;
        const stamp = { [DSL_VERSION_KEY]: version };
        if (!needsMigration(stamp) && dslVersionOf(stamp) !== DSL_VERSION) {
          throw new DocumentVersionError(
            stageId,
            'future',
            version,
            `refusing to rename course ${JSON.stringify(stageId)}: it was written at DSL ` +
              `version ${JSON.stringify(version)}, newer than this server's ${DSL_VERSION}`,
          );
        }
        const updatedAt = Date.now();
        await queryable.query(
          `UPDATE document_stages
              SET name = $2, description = COALESCE($3, description), updated_at = $4,
                  data = data || $5::jsonb
            WHERE id = $1`,
          [
            stageId,
            name,
            description ?? null,
            updatedAt,
            JSON.stringify({ name, description, updatedAt }),
          ],
        );
      }),
    );
  }

  putScene(stageId: string, scene: TScene, options: MutationOptions = {}): Promise<void> {
    return this.tagged(
      { stageId, mode: 'mutate', inTransaction: options.inTransaction, content: true },
      () => this.inner.putScene(stageId, sanitizeSceneContent(scene)),
    );
  }

  /**
   * Read one scene of the current document and write what `mutate` makes of
   * it, in one transaction that holds the course's ownership row (which every
   * other write of the course takes too): a targeted read-modify-write, so
   * whatever else the scene holds now is kept. `mutate` answers null to leave
   * the scene as it is (it is also handed null for a scene that is gone).
   * Answers whether the scene was written.
   */
  mutateScene(
    stageId: string,
    sceneId: string,
    mutate: (scene: TScene | null) => TScene | null,
    after?: SceneMutationHook,
    { bringCurrent = false }: SceneMutationOptions = {},
  ): Promise<boolean> {
    return this.tagged({ stageId, mode: 'mutate', content: true }, () =>
      this.runWrite(async (tx) => {
        const queryable = tx.db;
        // Pinned to this transaction, as in `deleteDocument`: a package call
        // that opened its own would wait on the ownership row this one holds.
        const pinned = this.pinnedToTransaction(queryable);
        const current = await pinned.getScene(stageId, sceneId);
        const next = mutate(current && sanitizeSceneContent(current));
        if (next) {
          const scene = sanitizeSceneContent(next);
          if (current) await preserveProjectWork(tx, stageId, current, scene);
          const content = (
            scene as SceneLike & { content?: { type?: string; projectV3?: unknown } }
          ).content;
          if (bringCurrent || (content?.type === 'pbl' && content.projectV3)) {
            // Publish the draft against a migrated document on this transaction.
            await putSceneBringingCurrent(pinned, stageId, scene, sanitizedDocument);
          } else {
            await pinned.putScene(stageId, scene);
          }
        }
        await after?.(queryable, next !== null);
        return next !== null;
      }),
    );
  }

  mutateStage(
    stageId: string,
    mutate: (stage: TStage) => TStage | null,
    after?: SceneMutationHook,
  ): Promise<boolean> {
    return this.tagged({ stageId, mode: 'mutate', content: true }, () =>
      this.runTransaction(async (queryable) => {
        const pinned = this.pinnedToTransaction(queryable);
        const document = await pinned.loadDocument(stageId);
        const next = document && mutate(document.stage);
        if (next) {
          try {
            await pinned.putStage(stageId, sanitizeSceneContent(next));
          } catch (error) {
            if (!(error instanceof DocumentVersionError) || error.kind !== 'not-current') {
              throw error;
            }
            await pinned.saveDocument(sanitizedDocument({ ...document, stage: next }));
          }
        }
        await after?.(queryable, Boolean(next));
        return Boolean(next);
      }),
    );
  }

  changeDocument(
    stageId: string,
    change: (document: MaicDocument<TScene, TStage>) => MaicDocument<TScene, TStage> | null,
  ): Promise<MaicDocument<TScene, TStage> | null> {
    return this.tagged({ stageId, mode: 'mutate', content: true }, () =>
      this.runWrite(async (tx) => {
        const queryable = tx.db;
        const pinned = this.pinnedToTransaction(queryable);
        const latest = await pinned.loadDocument(stageId);
        const next = latest && change(sanitizedDocument(latest));
        if (!next) return null;
        const document = sanitizedDocument(next);
        const byId = new Map(document.scenes.map((s) => [s.id, s]));
        for (const page of latest.scenes) {
          await preserveProjectWork(tx, stageId, page, byId.get(page.id));
        }
        await pinned.saveDocument(document);
        if (outlineCompletesGeneration(document.outline)) {
          await markStageGenerationComplete(queryable, stageId);
        }
        return document;
      }),
    );
  }

  async editDocument(stageId: string, edit: CourseEdit<TScene>): Promise<void> {
    this.assertStorableId(stageId);
    await this.tagged({ stageId, mode: 'mutate', content: true }, () =>
      this.runWrite(async (tx) => {
        const queryable = tx.db;
        // The gate holds the course's ownership row, which every other write of
        // the course takes too: what is read here is what is written to.
        const pinned = this.pinnedToTransaction(queryable);
        const readStage = async () => {
          const { rows: stages } = await queryable.query<{ data: unknown }>(
            'SELECT data FROM document_stages WHERE id = $1',
            [stageId],
          );
          if (!stages[0]) throw new DocumentNotFoundError(stageId, 'the course has no document');
          const { data } = stages[0];
          return (typeof data === 'string' ? JSON.parse(data) : data) as Record<string, unknown>;
        };
        let stage = await readStage();
        if (needsMigration(stage)) {
          // Pages are written one by one only in the current format.
          await pinned.saveDocument(sanitizedDocument((await pinned.loadDocument(stageId))!));
          stage = await readStage();
        }
        const { rows } = await queryable.query<{
          id: string;
          scene_order: string;
          project: TScene | null;
        }>(
          `SELECT id, scene_order::text AS scene_order,
             CASE WHEN id = ANY($2::text[]) AND data->'content'->>'type'='pbl' THEN data END AS project
           FROM document_scenes WHERE stage_id = $1`,
          [stageId, [...edit.removed, ...edit.scenes.map(({ scene }) => scene.id)]],
        );
        const stored = new Map(rows.map((row) => [row.id, Number(row.scene_order)]));

        const written = new Map<string, TScene>();
        const removed = new Set(edit.removed.filter((id) => stored.has(id)));
        const orders = new Map(
          edit.moved.filter(({ id }) => stored.has(id)).map(({ id, order }) => [id, order]),
        );
        /** The pages this edit gives a position, and those positions. */
        const placed = new Set(orders.keys());
        const taken = new Set(orders.values());
        /** Pages it only meant to change, which were removed meanwhile. */
        const restored: [string, number][] = [];
        for (const { scene, changed } of edit.scenes) {
          const latest = changed && (await pinned.getScene(stageId, scene.id));
          const page = sanitizeSceneContent(latest ? changedPage(latest, scene, changed) : scene);
          written.set(page.id, page);
          if (!changed || changed.includes('order')) {
            placed.add(page.id);
            taken.add(page.order);
          } else if (!latest) {
            restored.push([page.id, page.order]);
          }
        }
        const others = [...stored]
          .filter(([id]) => !placed.has(id) && !removed.has(id))
          .sort(([, a], [, b]) => a - b);
        let last = Math.max(0, ...taken, ...[...restored, ...others].map(([, order]) => order));
        const goLast = (id: string) => {
          last += 1;
          const page = written.get(id);
          if (page) written.set(id, { ...page, order: last });
          else orders.set(id, last);
        };
        for (const [id, order] of restored) {
          if (taken.has(order)) goLast(id);
          else taken.add(order);
        }
        for (const [id, order] of others) if (taken.has(order)) goLast(id);

        const now = Date.now();
        for (const { project } of rows) {
          if (project) await preserveProjectWork(tx, stageId, project, written.get(project.id));
        }
        for (const id of removed) await pinned.deleteScene(stageId, id);
        for (const [id, order] of orders) {
          await queryable.query(
            `UPDATE document_scenes
                SET scene_order = $3::float8,
                    data = jsonb_set(data, '{order}', to_jsonb($3::float8))
              WHERE stage_id = $1 AND id = $2`,
            [stageId, id, order],
          );
        }
        for (const scene of written.values()) await pinned.putScene(stageId, scene);
        if (orders.size + removed.size + written.size > 0 || edit.stage || edit.outline) {
          const { [DSL_VERSION_KEY]: _version, ...current } = stage;
          const next = { ...patchedFields(current, edit.stage), updatedAt: now };
          await pinned.putStage(stageId, sanitizeSceneContent(next) as unknown as TStage);
        }
        if (edit.outline) {
          const { rows: outlines } = await queryable.query<{ data: unknown }>(
            'SELECT data FROM document_outlines WHERE stage_id = $1',
            [stageId],
          );
          const raw = outlines[0]?.data;
          const outline = typeof raw === 'string' ? JSON.parse(raw) : raw;
          await queryable.query(
            `INSERT INTO document_outlines (stage_id, data) VALUES ($1, $2::jsonb)
             ON CONFLICT (stage_id) DO UPDATE SET data = EXCLUDED.data`,
            [stageId, JSON.stringify(patchedOutline(outline, edit.outline, now))],
          );
        }
        if (outlineCompletesGeneration(edit.outline)) {
          await markStageGenerationComplete(queryable, stageId);
        }
      }),
    );
  }

  deleteScene(stageId: string, sceneId: string): Promise<void> {
    return this.tagged({ stageId, mode: 'mutate', content: true }, () =>
      this.inner.deleteScene(stageId, sceneId),
    );
  }

  /**
   * Retire a course: tombstone it, and release the assets it was holding.
   *
   * Deletion here is a tombstone, not a delete. `stage_meta` is what records
   * that the id is permanently retired, and it references
   * `document_stages(id) ON DELETE CASCADE`, so removing the document row
   * would take the tombstone with it and let the retired id be claimed again.
   * The document rows therefore stay, and the package's `deleteDocument` can
   * never be called from here.
   *
   * What the document rows must NOT keep is the assets they name. Reference
   * rows carry no foreign key to `document_stages`, so nothing releases them
   * on their own: a retired course would hold every asset it ever named alive
   * forever, and against the principal's quota. `withdrawAssetReferences` is
   * the half of the package's delete that releases assets without deleting
   * anything, so the two facts — the id is retired, and its assets are free —
   * are recorded together.
   *
   * All of it in one transaction, deliberately. A withdrawal that committed
   * beside a tombstone that did not would free the assets of a course still
   * live and still naming them; the rollback is what makes that unreachable.
   */
  async deleteDocument(stageId: string): Promise<void> {
    this.assertStorableId(stageId);
    await this.tagged({ stageId, mode: 'delete' }, () =>
      this.runWrite(async (tx) => {
        const queryable = tx.db;
        // By the time this body runs, `runWrite` has already taken the
        // `stage_meta` row `FOR UPDATE` and refused a foreign owner, so the
        // delete is decided before anything below is written.
        await tombstoneStageMeta(queryable, stageId);
        // Tombstoning retains document rows, so the scene FK alone would keep drafts alive.
        await queryable.query('DELETE FROM pbl_project_drafts WHERE stage_id=$1 AND owner_id=$2', [
          stageId,
          this.ownerId,
        ]);
        // A course that is still generating ends with its deletion, in this
        // transaction, whatever state its run is in.
        const { endGenerationRunsOfDeletedCourseIn, reportEndedGenerationRuns } =
          await import('@/lib/server/generation/run/store');
        const ended = await endGenerationRunsOfDeletedCourseIn(queryable, stageId);
        // The host hears of the runs the deletion ended once it committed.
        if (ended.length > 0) tx.afterCommit(() => reportEndedGenerationRuns(ended));
        await queryable.query('UPDATE document_stages SET folder_id = NULL WHERE id = $1', [
          stageId,
        ]);
        // Pinned to this transaction rather than called on `this.inner`.
        //
        // `withdrawAssetReferences` opens its own write transaction through
        // the hook its store was built with, and ours checks out a fresh
        // connection and re-runs the ownership gate on it. From inside this
        // transaction that second connection would contend for the very rows
        // this one already holds — the stage row just updated, and the
        // `stage_meta` row the gate locked — so it would wait out the
        // package's lock budget and fail as contention every single time,
        // while this transaction sat idle waiting for it. PostgreSQL cannot
        // see that cycle: one backend is blocked, the other is merely
        // idle-in-transaction.
        //
        // The package warns that a pass-through hook is invalid because
        // concurrent calls would interleave inside one transaction. That is
        // not this: the store below is constructed here, used for exactly one
        // call, and dropped, on a connection no one else holds.
        const released = await this.pinnedToTransaction(queryable).withdrawAssetReferences(stageId);
        if (!released) {
          // Unreachable as the schema stands: the gate above found a
          // `stage_meta` row for this owner, that table's foreign key
          // guarantees the document row exists, and both are written with the
          // same owner in the same transaction. So this means the tombstone
          // and the document disagree about who owns the stage. The tombstone
          // is still correct and must stand — rolling it back over a
          // bookkeeping mismatch would leave the course undeletable — but the
          // assets stayed behind and someone should know.
          console.warn(
            `Tombstoned stage ${stageId} but withdrew no asset references: the document row is ` +
              `absent or not owned by ${this.ownerId}. Its registry entries will not be ` +
              `reclaimed.`,
          );
        }
      }),
    );
  }

  /** Refuse an id no course can have as a missing one, before PostgreSQL rejects the text. */
  private assertStorableId(stageId: string): void {
    if (UNSTORABLE_TEXT.test(stageId)) {
      throw new StageAccessError(stageId, this.ownerId, 'unclaimed');
    }
  }

  async loadDocument(stageId: string): Promise<MaicDocument<TScene, TStage> | null> {
    const doc = await this.readGated(
      stageId,
      () => this.inner.loadDocument(stageId),
      (document) => ({ ...document, scenes: document.scenes.map(sharedScene) }),
    );
    return doc && sanitizedDocument(doc);
  }

  async getScene(stageId: string, sceneId: string): Promise<TScene | null> {
    const scene = await this.readGated(
      stageId,
      () => this.inner.getScene(stageId, sceneId),
      sharedScene,
    );
    return scene && sanitizeSceneContent(scene);
  }

  /**
   * {@link loadDocument}'s stage, read from the stage row alone: no scene or
   * outline rows. Migrated and sanitized exactly as the full read would be.
   */
  async loadStage(stageId: string): Promise<TStage | null> {
    if (UNSTORABLE_TEXT.test(stageId)) return null;
    const stage = await this.readGated(stageId, () =>
      this.runTransaction(async (queryable) => {
        const result = await queryable.query<{ data: unknown }>(
          'SELECT data FROM document_stages WHERE id = $1',
          [stageId],
        );
        const row = result.rows[0];
        if (!row) return null;
        const data: unknown = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          throw new Error(`corrupt stored stage row for ${JSON.stringify(stageId)}`);
        }
        const { [DSL_VERSION_KEY]: dslVersion, ...fields } = data as Record<string, unknown>;
        // The document migration ladder, over a document without scenes: the
        // stage comes out the way `loadDocument` would hand it over.
        const migrated = migrate({ stage: fields, scenes: [], [DSL_VERSION_KEY]: dslVersion });
        return (migrated as { stage: TStage }).stage;
      }),
    );
    return stage && sanitizeSceneContent(stage);
  }

  /** The trigger-maintained freshness manifest is a read: capability-by-id. */
  async readFreshnessManifest(stageId: string) {
    return this.readGated(stageId, () => this.inner.readFreshnessManifest(stageId));
  }

  /**
   * Some of a course's pages with their revisions, in the order asked for:
   * sanitized and, for a document of an older DSL version, migrated as
   * {@link loadDocument} would. Null for a course `loadDocument` answers null
   * for; an unknown page is left out.
   *
   * Pages are taken until `batchBytes` of stored JSON are reached, at least
   * one; `remaining` names the others. Sizes are asked for before anything is
   * loaded, and more than `maxBytes` at once is refused with
   * {@link CourseReadTooLargeError}: a page larger than that, or an older
   * document, which can only be migrated whole.
   */
  async readScenes(
    stageId: string,
    sceneIds: readonly string[],
    { batchBytes, maxBytes }: SceneReadLimits,
  ): Promise<SceneBatch<TScene> | null> {
    if (UNSTORABLE_TEXT.test(stageId)) return null;
    const read = () =>
      // The gate shares the ownership row, which every write of the course
      // takes: the statements below read one state of it.
      this.runTransaction(async (queryable) => {
        const stage = await queryable.query<{ version: string | null }>(
          'SELECT data ->> $2::text AS version FROM document_stages WHERE id = $1',
          [stageId, DSL_VERSION_KEY],
        );
        const older = needsMigration({ [DSL_VERSION_KEY]: stage.rows[0]?.version ?? undefined });
        const { rows } = await queryable.query<{ id: string; rev: string; bytes: string }>(
          `SELECT scenes.id, COALESCE(revisions.rev, 0)::text AS rev,
                  octet_length(scenes.data::text)::text AS bytes
             FROM document_scenes AS scenes
             LEFT JOIN document_scene_revision AS revisions
               ON revisions.stage_id = scenes.stage_id AND revisions.scene_id = scenes.id
            WHERE scenes.stage_id = $1 AND ($2::boolean OR scenes.id = ANY($3::text[]))`,
          [stageId, older, sceneIds.filter(isStorableText)],
        );
        const stored = new Map(rows.map((row) => [row.id, row]));
        const wanted = [...new Set(sceneIds)].filter((id) => stored.has(id));
        const picked: string[] = [];
        let bytes = 0;
        for (const id of wanted) {
          bytes += Number(stored.get(id)!.bytes);
          if (picked.length > 0 && bytes > batchBytes) break;
          picked.push(id);
        }
        if (picked.length === 0) return { scenes: [], remaining: [] };

        const loaded = older
          ? rows.reduce((sum, row) => sum + Number(row.bytes), 0)
          : Number(stored.get(picked[0]!)!.bytes);
        if (loaded > maxBytes) throw new CourseReadTooLargeError(stageId, maxBytes);
        const pinned = this.pinnedToTransaction(queryable);
        const scenes = older ? (await pinned.loadDocument(stageId))!.scenes : [];
        const byId = new Map(scenes.map((scene) => [scene.id, scene]));
        const batch: SceneBatch<TScene>['scenes'] = [];
        for (const id of picked) {
          const scene = older ? byId.get(id) : await pinned.getScene(stageId, id);
          if (!scene) continue;
          batch.push({ scene: sanitizeSceneContent(scene), rev: Number(stored.get(id)!.rev) });
        }
        return { scenes: batch, remaining: wanted.slice(picked.length) };
      });
    return this.readGated<SceneBatch<TScene>>(stageId, read, (batch) => ({
      ...batch,
      scenes: batch.scenes.map(({ scene, rev }) => ({ scene: sharedScene(scene), rev })),
    }));
  }

  /**
   * A course a host does not let this owner read is null, as a missing one.
   * The host is asked once the read's transaction ended, so a slow answer
   * holds neither its connection nor the course's row.
   */
  private async readGated<T>(
    stageId: string,
    body: () => Promise<T>,
    forGuest?: (value: NonNullable<T>) => T,
  ): Promise<T | null> {
    const operation: PendingOperation = { stageId, mode: 'read' };
    let found: T;
    try {
      found = await this.tagged(operation, body);
    } catch (error) {
      if (error instanceof StageAccessError) return null;
      throw error;
    }
    const { courseOwnerId } = operation;
    if (courseOwnerId === undefined) return null;
    const allowed = await hostAllowsCourseRead(this.reader, {
      courseId: stageId,
      ownerId: courseOwnerId,
    });
    if (!allowed) return null;
    return forGuest && found != null && this.ownerId !== courseOwnerId ? forGuest(found) : found;
  }

  /**
   * This owner's live courses: the package lists through `stage_meta`
   * (`STAGE_META_OWNERSHIP`), owned by this owner and not tombstoned, in one
   * query.
   */
  listDocuments(folderId?: string): Promise<DocumentSummary[]> {
    return this.inner.listDocuments(folderId);
  }

  createFolder(folderId: string, name: string, limit?: number) {
    return this.folderWrite(async (folders, revise) => {
      const result = await folders.createFolder(folderId, name, limit);
      if (!result.reused) await revise(folderId);
      return result;
    });
  }

  listFolders(): Promise<DocumentFolder[]> {
    return this.inner.listFolders();
  }

  moveDocumentToFolder(stageId: string, folderId: string): Promise<boolean> {
    return this.setStageFolder(stageId, folderId);
  }

  renameFolder(id: string, name: string): Promise<DocumentFolder | null> {
    return this.folderWrite(async (folders, revise) => {
      const folder = await folders.renameFolder(id, name);
      if (folder) await revise(id);
      return folder;
    });
  }

  deleteFolder(
    id: string,
    mode: 'ungroup' | 'remove',
  ): Promise<{ removedStageIds: string[] } | null> {
    return this.folderWrite(async (folders, revise) => {
      const deleted = await folders.deleteFolder(id, mode);
      if (deleted) await revise(id);
      return deleted;
    });
  }

  /** A folder write on one transaction, which raises the folder's sequence number too. */
  private folderWrite<T>(
    body: (
      folders: PgDocumentStore<TScene, TStage>,
      revise: (folderId: string) => Promise<number>,
    ) => Promise<T>,
  ): Promise<T> {
    return this.tagged({ mode: 'library' }, () =>
      this.runTransaction((queryable) =>
        body(this.pinnedToTransaction(queryable), (folderId) =>
          bumpResourceRevision(queryable, this.ownerId, 'folder', folderId),
        ),
      ),
    );
  }

  /**
   * File the owner's course (`folderId` null: unfile it). A course that is
   * missing, deleted or another owner's is never written: filing it answers
   * `false`, as an unknown folder does, and unfiling it `true`, since it is in
   * no folder of this owner.
   */
  async setStageFolder(stageId: string, folderId: string | null): Promise<boolean> {
    if (UNSTORABLE_TEXT.test(stageId)) return false;
    try {
      return await this.tagged({ stageId, mode: 'mutate' }, () =>
        this.runTransaction((queryable) =>
          this.pinnedToTransaction(queryable).setStageFolder(stageId, folderId),
        ),
      );
    } catch (error) {
      if (error instanceof StageAccessError) return folderId === null;
      throw error;
    }
  }
}

export function createOwnerBoundDocumentStore<
  TScene extends SceneLike = Scene,
  TStage extends Stage = Stage,
>(
  options: OwnerBoundDocumentStoreOptions,
): DocumentStore<TScene, TStage> &
  DocumentFolderStore &
  CreateOnlyDocumentStore<TScene, TStage> &
  SceneBatchStore<TScene> &
  CourseChangeStore<TScene, TStage> &
  CourseEditStore<TScene> &
  StageRowStore<TStage> {
  const operations = new OperationScope();
  if (options.principal && options.principal.ownerId !== options.ownerId) {
    throw new Error('createOwnerBoundDocumentStore: principal does not match ownerId');
  }
  const createHooks = options.createHooks ?? getPersistenceHooks();
  const actor: DocumentActor = options.principal
    ? { source: 'request', ownerId: options.ownerId, principal: options.principal }
    : { source: 'background', ownerId: options.ownerId };

  const joined = options.transaction;
  // One of the two is set (see `DocumentConnection`).
  const pool = options.pool as TransactionSource;
  if (joined && joined.actor.ownerId !== options.ownerId) {
    throw new Error('createOwnerBoundDocumentStore: transaction does not match ownerId');
  }

  const read = async <T>(
    db: Queryable,
    operation: PendingOperation | undefined,
    body: (queryable: Queryable) => Promise<T>,
  ): Promise<T> => {
    const courseId = operation?.stageId;
    if (operation && courseId) {
      const { rows } = await db.query<RawOwnershipRow>(
        'SELECT owner_id, deleted_at FROM stage_meta WHERE stage_id = $1 FOR SHARE',
        [courseId],
      );
      if (!rows[0]) throw new StageAccessError(courseId, options.ownerId, 'unclaimed');
      if (rows[0].deleted_at !== null) {
        throw new StageAccessError(courseId, options.ownerId, 'tombstoned');
      }
      operation.courseOwnerId = rows[0].owner_id;
    }
    return body(db);
  };

  const write = async <T>(
    tx: OwnerTransaction,
    operation: PendingOperation,
    body: (queryable: Queryable) => Promise<T>,
  ): Promise<T> => {
    const { stageId } = operation;
    if (stageId) await openCourseIn(tx, stageId, operation, options.generationRunId);
    const reader = options.principal ?? options.ownerId;
    const result =
      operation.content && stageId
        ? await writeWithinReadableAssets(tx.db, stageId, reader, () => body(tx.db))
        : await body(tx.db);
    if (operation.content && stageId) {
      const { assertDocumentProjectsInstalled } = await import('./pbl-projects');
      await assertDocumentProjectsInstalled(tx.db, stageId, options.ownerId);
    }
    if (operation.mode === 'create') await finishCreateIn(tx, stageId!, operation, createHooks);
    if (operation.mode === 'mutate') await operation.inTransaction?.(tx.db);
    return result;
  };

  const withWrite: WithWriteTransaction = (body) => {
    const operation = operations.current();
    if (!operation || operation.mode === 'read') {
      throw new Error('an owner-bound document write ran outside its operation');
    }
    const run = (tx: OwnerTransaction) => write(tx, operation, () => body(tx));
    return joined
      ? run(joined)
      : runOwnerTransaction(pool, actor, run, {
          fence: options.mutationFence,
          courseId: operation.stageId,
        });
  };

  const withTransaction: WithTransaction = async (body) => {
    // Read before the first await, from this call's own context (see `tagged`).
    const operation = operations.current();
    if (operation && operation.mode !== 'read') return withWrite((tx) => body(tx.db));
    const run = (db: Queryable) => read(db, operation, body);
    return joined ? run(joined.db) : runTransaction(pool, run);
  };

  const queryable: Queryable = joined?.db ?? {
    async query<TRow extends Record<string, unknown>>(text: string, params?: unknown[]) {
      const client = await pool.connect();
      try {
        return await queryableFor(client).query<TRow>(text, params);
      } finally {
        client.release();
      }
    },
  };
  const innerOptions = {
    ownerId: options.ownerId,
    // Ownership lives in `stage_meta` alone: the package scopes listings,
    // writes, deletes and folder membership through it. It never claims a
    // row itself -- the gate above does, with the host create hooks.
    documentOwnership: STAGE_META_OWNERSHIP,
    validateScene: options.validateScene,
    validateStage: options.validateStage,
    // The reference half of the asset lifecycle, on for the same reason the
    // asset schema is always ensured: this store is the write path that commits
    // an allocation and records what a document claims, and the collector's
    // entry pass -- always scheduled where server persistence exists -- reads
    // exactly that. There is no configuration in this application where one
    // runs without the other. It is also what `withdrawAssetReferences`
    // requires, and `deleteDocument` calls that on every retirement.
    trackAssetReferences: true,
    // A write references and commits only this owner's own asset entries and
    // legacy shared ones. Naming another owner's id in a course records
    // nothing, so it can neither commit (and expose) another owner's pending
    // allocation nor pin their entry and quota.
    assetReferencePrincipals: assetReferencePrincipalsForOwner,
  };
  const inner = new PgDocumentStore<TScene, TStage>(queryable, {
    ...innerOptions,
    withTransaction,
  });
  /**
   * The same store over one already-open transaction, for a caller that is
   * inside one and needs a package write to join it rather than open its own.
   * Single-use by construction; see the call in `deleteDocument`.
   */
  const pinnedToTransaction = (pinned: Queryable): PgDocumentStore<TScene, TStage> =>
    new PgDocumentStore<TScene, TStage>(pinned, {
      ...innerOptions,
      withTransaction: (body) => body(pinned),
    });
  return new OwnerBoundDocumentStore(
    inner,
    operations,
    withTransaction,
    withWrite,
    options.ownerId,
    options.principal ?? options.ownerId,
    pinnedToTransaction,
  );
}
