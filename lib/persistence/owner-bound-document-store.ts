import { AsyncLocalStorage } from 'node:async_hooks';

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
import {
  DocumentNotFoundError,
  DocumentVersionError,
  DocumentWriteRefusedError,
} from '@openmaic/storage';

import { putSceneBringingCurrent } from '@/lib/server/agent-runtime/document-writes';
import type { EndedGenerationRun } from '@/lib/server/generation/run/store';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { getPersistenceHooks } from '@/lib/server/persistence-hooks/registry';
import type {
  CreateDecision,
  DocumentActor,
  PersistenceHooks,
} from '@/lib/server/persistence-hooks/types';
import { sanitizeSceneContent } from '@/lib/server/sanitize-scene-content';

import { assetReferencePrincipalsForOwner } from './owner-assets';
import { fenceOwnerWrite } from './owner-merges';
import { refuseSecondGuideCourse } from './guide-courses';
import {
  claimStageMeta,
  markStageGenerationComplete,
  StageAccessError,
  tombstoneStageMeta,
} from './stage-meta';
import { STAGE_META_OWNERSHIP } from './stage-meta-ownership';

export interface PoolClientLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  release(): void;
}

export interface TransactionSource {
  connect(): Promise<PoolClientLike>;
}

export interface OwnerBoundDocumentStoreOptions {
  pool: TransactionSource;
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
   * Passed to the create hooks; absent for a background agent run, which
   * knows only the owner id. Must be the principal of `ownerId`.
   */
  principal?: OwnerPrincipal;
  /** The create hooks; defaults to the registered ones (`configurePersistenceHooks`). */
  createHooks?: Pick<PersistenceHooks, 'name' | 'authorizeCreate' | 'onCreate'>;
}

/** The code a refused course creation answers with, as `403`. */
export const CREATE_REFUSED = 'CREATE_REFUSED';

/**
 * The message a refusal carries on a background (agent run) write. Fixed, so a
 * host's refusal text -- meant for its own client -- never reaches a model
 * transcript through a tool error.
 */
export const BACKGROUND_CREATE_REFUSED_MESSAGE = 'course creation was refused by this deployment';

function isCreateDecision(value: unknown): value is CreateDecision {
  if (!value || typeof value !== 'object') return false;
  const decision = value as { allow?: unknown; message?: unknown };
  if (decision.allow === true) return true;
  return (
    decision.allow === false &&
    (decision.message === undefined || typeof decision.message === 'string')
  );
}

/**
 * Run the host create hooks inside the create transaction. Called only by the
 * transaction that inserted the course's ownership row, so each created course
 * sees them exactly once; a save of an existing course never does.
 */
async function runCreateHooks(
  hooks: Pick<PersistenceHooks, 'name' | 'authorizeCreate' | 'onCreate'>,
  queryable: Queryable,
  actor: DocumentActor,
  stageId: string,
): Promise<void> {
  if (hooks.authorizeCreate) {
    const decision: unknown = await hooks.authorizeCreate(queryable, actor, stageId);
    if (!isCreateDecision(decision)) {
      // A host bug, not a refusal: surfaces as a 500 and still rolls back.
      throw new Error(
        `Persistence hooks ${hooks.name}: authorizeCreate must resolve { allow: true } or ` +
          '{ allow: false, message? }',
      );
    }
    if (!decision.allow) {
      throw new DocumentWriteRefusedError(
        stageId,
        CREATE_REFUSED,
        actor.source === 'request'
          ? (decision.message ?? 'course creation refused')
          : BACKGROUND_CREATE_REFUSED_MESSAGE,
      );
    }
  }
  if (hooks.onCreate) await hooks.onCreate(queryable, actor, stageId);
}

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

  constructor(readonly stageId: string) {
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
  ): Promise<boolean>;
}

/** What {@link StageRowStore.renameStage} writes. */
export interface StageRename {
  name: string;
  /** Replaces the description; absent leaves it as it is. */
  description?: string;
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

function queryableFor(connection: Pick<PoolClientLike, 'query'>): Queryable {
  return {
    async query<TRow extends Record<string, unknown>>(text: string, params?: unknown[]) {
      const result = await connection.query(text, params);
      return { rows: result.rows as TRow[] };
    },
  };
}

class OwnerBoundDocumentStore<TScene extends SceneLike, TStage extends Stage>
  implements
    DocumentStore<TScene, TStage>,
    DocumentFolderStore,
    CreateOnlyDocumentStore<TScene, TStage>,
    StageRowStore<TStage>
{
  constructor(
    private readonly inner: PgDocumentStore<TScene, TStage>,
    private readonly operations: OperationScope,
    private readonly runTransaction: WithTransaction,
    private readonly ownerId: string,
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
  ): Promise<boolean> {
    return this.tagged({ stageId, mode: 'mutate', content: true }, () =>
      this.runTransaction(async (queryable) => {
        // Pinned to this transaction, as in `deleteDocument`: a package call
        // that opened its own would wait on the ownership row this one holds.
        const pinned = this.pinnedToTransaction(queryable);
        const current = await pinned.getScene(stageId, sceneId);
        const next = mutate(current && sanitizeSceneContent(current));
        if (next) {
          const scene = sanitizeSceneContent(next);
          const content = (
            scene as SceneLike & { content?: { type?: string; projectV3?: unknown } }
          ).content;
          if (content?.type === 'pbl' && content.projectV3) {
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
    // The runs the deletion ended, reported to the host once it committed.
    let ended: EndedGenerationRun[] = [];
    await this.tagged({ stageId, mode: 'delete' }, () =>
      this.runTransaction(async (queryable) => {
        // By the time this body runs, `runTransaction` has already taken the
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
        const { endGenerationRunsOfDeletedCourseIn } =
          await import('@/lib/server/generation/run/store');
        ended = await endGenerationRunsOfDeletedCourseIn(queryable, stageId);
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
    if (ended.length > 0) {
      const { reportEndedGenerationRuns } = await import('@/lib/server/generation/run/store');
      reportEndedGenerationRuns(ended);
    }
  }

  /** Refuse an id no course can have as a missing one, before PostgreSQL rejects the text. */
  private assertStorableId(stageId: string): void {
    if (UNSTORABLE_TEXT.test(stageId)) {
      throw new StageAccessError(stageId, this.ownerId, 'unclaimed');
    }
  }

  async loadDocument(stageId: string): Promise<MaicDocument<TScene, TStage> | null> {
    const doc = await this.readGated(stageId, () => this.inner.loadDocument(stageId));
    return doc && sanitizedDocument(doc);
  }

  async getScene(stageId: string, sceneId: string): Promise<TScene | null> {
    const scene = await this.readGated(stageId, () => this.inner.getScene(stageId, sceneId));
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

  private async readGated<T>(stageId: string, body: () => Promise<T>): Promise<T | null> {
    try {
      return await this.tagged({ stageId, mode: 'read' }, body);
    } catch (error) {
      if (error instanceof StageAccessError) return null;
      throw error;
    }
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
    return this.tagged({ mode: 'library' }, () => this.inner.createFolder(folderId, name, limit));
  }

  listFolders(): Promise<DocumentFolder[]> {
    return this.inner.listFolders();
  }

  moveDocumentToFolder(stageId: string, folderId: string): Promise<boolean> {
    return this.tagged({ stageId, mode: 'mutate' }, () =>
      this.inner.moveDocumentToFolder(stageId, folderId),
    );
  }

  renameFolder(id: string, name: string): Promise<DocumentFolder | null> {
    return this.tagged({ mode: 'library' }, () => this.inner.renameFolder(id, name));
  }

  deleteFolder(
    id: string,
    mode: 'ungroup' | 'remove',
  ): Promise<{ removedStageIds: string[] } | null> {
    return this.tagged({ mode: 'library' }, () => this.inner.deleteFolder(id, mode));
  }

  setStageFolder(stageId: string, folderId: string | null): Promise<boolean> {
    return this.tagged({ stageId, mode: 'mutate' }, () =>
      this.inner.setStageFolder(stageId, folderId),
    );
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
  StageRowStore<TStage> {
  const operations = new OperationScope();
  if (options.principal && options.principal.ownerId !== options.ownerId) {
    throw new Error('createOwnerBoundDocumentStore: principal does not match ownerId');
  }
  const createHooks = options.createHooks ?? getPersistenceHooks();
  const actor: DocumentActor = options.principal
    ? { source: 'request', ownerId: options.ownerId, principal: options.principal }
    : { source: 'background', ownerId: options.ownerId };

  const withTransaction: WithTransaction = async (body) => {
    // Read before the first await, from this call's own context (see `tagged`).
    const operation = operations.current();
    const client = await options.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      try {
        const queryable = queryableFor(client);
        if (operation && operation.mode !== 'read') {
          // First, before any row lock: the identity lock orders this write
          // against a claim of its owner, and a retired owner writes nothing
          // (see `./owner-merges.ts`). A background run forwards its owner
          // before it gets here (`getOwnerScopedDocumentStore`).
          await fenceOwnerWrite(queryable, options.ownerId, operation.stageId);
          await options.mutationFence?.(queryable);
        }
        if (operation?.mode === 'create' && operation.stageId) {
          // Creates of one course id take turns. The probe below reads
          // `stage_meta` and then `document_stages` in two statements, and a
          // concurrent create of the same id commits both rows in between, so
          // an unserialized second create could find the document row without
          // its ownership row and refuse it as reserved. Serialized, the
          // second create finds the first one's ownership row: for the same
          // owner it is an update (no create hooks run again), for another
          // owner a foreign refusal. Transaction-scoped; taken after the
          // identity lock, and no claim takes it, so it adds no lock-order edge.
          await queryable.query(
            "SELECT pg_advisory_xact_lock(hashtextextended('openmaic.stage-create:' || $1, 0))",
            [operation.stageId],
          );
        }
        if (operation?.stageId) {
          const lock = operation.mode === 'read' ? 'FOR SHARE' : 'FOR UPDATE';
          const result = await queryable.query<RawOwnershipRow>(
            `SELECT owner_id, deleted_at FROM stage_meta WHERE stage_id = $1 ${lock}`,
            [operation.stageId],
          );
          const row = result.rows[0];
          if (row && operation.exclusive) {
            throw new StageIdTakenError(operation.stageId);
          }
          if (row) {
            if (operation.mode !== 'read' && row.owner_id !== options.ownerId) {
              throw new StageAccessError(operation.stageId, options.ownerId, 'foreign');
            }
            if (row.deleted_at !== null && operation.mode !== 'delete') {
              throw new StageAccessError(operation.stageId, options.ownerId, 'tombstoned');
            }
            if (operation.content) {
              // A course is read-only while its generation run produces it.
              // Decided under the ownership row lock taken above, which every
              // run commit into the course takes too.
              const { assertCourseWritableIn } = await import('@/lib/server/generation/run/store');
              await assertCourseWritableIn(queryable, operation.stageId, options.generationRunId);
            }
          } else if (operation.mode === 'create') {
            const occupied = await queryable.query<{ exists: boolean } & Record<string, unknown>>(
              'SELECT EXISTS(SELECT 1 FROM document_stages WHERE id = $1) AS exists',
              [operation.stageId],
            );
            if (occupied.rows[0]?.exists) {
              if (operation.exclusive) throw new StageIdTakenError(operation.stageId);
              throw new StageAccessError(operation.stageId, options.ownerId, 'reserved-document');
            }
          } else {
            throw new StageAccessError(operation.stageId, options.ownerId, 'unclaimed');
          }
        }

        const result = await body(queryable);
        if (operation?.content && operation.stageId) {
          const { assertDocumentProjectsInstalled } = await import('./pbl-projects');
          await assertDocumentProjectsInstalled(queryable, operation.stageId, options.ownerId);
        }
        if (operation?.mode === 'create') {
          // "Created" means exactly this: the transaction that inserts the
          // ownership row. A save of a course the owner already holds -- found
          // above, or committed by a concurrent create of the same id first --
          // is an update and runs no create hook. The hooks run after the
          // course rows are written and before COMMIT, on this transaction, so
          // a refusal or a throw rolls the course and the ownership row back
          // together with anything the hooks wrote.
          const created = await claimStageMeta(queryable, operation.stageId!, options.ownerId);
          // One guide course per library (see `./guide-courses.ts`).
          if (created)
            await refuseSecondGuideCourse(queryable, operation.stageId!, options.ownerId);
          if (operation.completesGeneration) {
            await markStageGenerationComplete(queryable, operation.stageId!);
          }
          if (created) await runCreateHooks(createHooks, queryable, actor, operation.stageId!);
          if (operation.exclusive) {
            // An exclusive create found no row above and holds the create lock,
            // so it must be the transaction that created the course. Anything
            // else is a broken invariant: refuse rather than commit without
            // the rows `inTransaction` owes.
            if (!created) throw new StageIdTakenError(operation.stageId!);
            await operation.exclusive.inTransaction?.(queryable);
          }
        }
        if (operation?.mode === 'mutate') await operation.inTransaction?.(queryable);
        if (operation && operation.mode !== 'read') await options.mutationFence?.(queryable);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    } finally {
      client.release();
    }
  };

  const queryable: Queryable = {
    async query<TRow extends Record<string, unknown>>(text: string, params?: unknown[]) {
      const client = await options.pool.connect();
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
    options.ownerId,
    pinnedToTransaction,
  );
}
