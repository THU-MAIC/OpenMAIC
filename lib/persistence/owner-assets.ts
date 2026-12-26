/**
 * Per-owner asset partitions over one server asset registry.
 *
 * Every allocation is stored under a principal derived from the request owner
 * ({@link assetPrincipalForOwner}), so quota is accounted per owner and the
 * store's own per-principal checks make replace and delete owner-only.
 *
 * Reads stay capability-by-id, because a course is readable by id and its
 * viewers must be able to load the media it names. The store itself only
 * answers a principal's own entries, so {@link createOwnerAssetStore} adds one
 * rule on top of it: an entry held by another owner is readable when it is
 * committed and a live (not tombstoned) course **of that same owner**
 * references it. A pending allocation stays private to its owner until one of
 * the owner's own document writes claims it: document writes reference and
 * commit only the writer's own entries and legacy ones
 * ({@link assetReferencePrincipalsForOwner}), so naming another owner's id in
 * a course records nothing. The owner check in the read rule is defense in
 * depth on top of that: a reference row that did not come from the entry's
 * owner (restored out of band, say) still exposes nothing. A host that decides
 * who may read a course (`courses.authorizeRead`) decides it for the media too:
 * one of the courses that make an entry readable must be readable to the caller.
 *
 * Entries written before per-owner partitions existed all live under the one
 * deployment-wide principal {@link LEGACY_SHARED_ASSET_PRINCIPAL}:
 *
 * - They stay readable by id to every owner, exactly as before, unless a host
 *   refuses the courses that reference them.
 * - They can be replaced or deleted by an owner who owns every course that
 *   references them (at least one). Nobody else can prove a claim on them, so
 *   nobody else may mutate them. The check and the mutation run in one
 *   transaction holding the entry row lock, which a concurrent document write
 *   adding a reference must wait for, so a reference cannot slip in between.
 * - Everything else about them is the server lifecycle's: deleting or editing
 *   the referencing course withdraws its references and the collector
 *   reclaims the entry, as it always did.
 *
 * They are never re-keyed to an owner: quota for them stays with the legacy
 * partition, and no client-supplied identity is involved at any point.
 */
import {
  AssetNotFoundError,
  AssetImmutableError,
  DocumentWriteRefusedError,
  type AssetIdentity,
  type AssetBytes,
  type AssetIndirectRead,
  type AssetId,
  type AssetIndirectReadRequest,
  type AssetPrincipal,
  type AssetStore,
} from '@openmaic/storage';
import type { AssetMeta, AssetRef, BinaryBlob } from '@openmaic/dsl';
import type { Queryable, WithTransaction } from '@openmaic/storage/document/pg';

import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  hostAllowsCourseRead,
  hostAuthorizesCourseReads,
} from '@/lib/server/persistence-hooks/course-read';

import { fenceOwnerWrite } from './owner-merges';

/**
 * The single asset partition every caller shared before per-owner partitions.
 * It has no `:` in it, so no {@link assetPrincipalForOwner} key can equal it —
 * not even for an owner whose id is literally `shared`.
 */
export const LEGACY_SHARED_ASSET_PRINCIPAL = 'shared';

const OWNER_ASSET_PRINCIPAL_PREFIX = 'owner:';

/** The asset principal of an owner. Derived server-side from a resolved owner id only. */
export function assetPrincipalForOwner(ownerId: string): AssetPrincipal {
  if (typeof ownerId !== 'string' || ownerId === '') {
    throw new Error('assetPrincipalForOwner requires a resolved owner id');
  }
  return { key: `${OWNER_ASSET_PRINCIPAL_PREFIX}${ownerId}`, learnerKey: ownerId };
}

/**
 * The asset principals an owner's document writes may reference and commit:
 * the owner's own partition and the legacy shared one. Given to the document
 * store and to the collector's backfill, so both scope references the same way.
 */
export function assetReferencePrincipalsForOwner(ownerId: string | null): readonly string[] {
  return ownerId === null || ownerId === ''
    ? [LEGACY_SHARED_ASSET_PRINCIPAL]
    : [assetPrincipalForOwner(ownerId).key, LEGACY_SHARED_ASSET_PRINCIPAL];
}

/** The query surface the read and mutation rules need. */
export interface OwnerAssetQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

/** An id PostgreSQL cannot bind as text cannot name a row, so it is a miss. */
function isQueryableId(value: string): boolean {
  return typeof value === 'string' && !value.includes('\0') && !LONE_SURROGATE.test(value);
}

/**
 * The principal to read `ref` under when the caller's own partition missed:
 * a legacy shared entry, or another owner's committed entry that a live course
 * references. `undefined` when the caller may not read it.
 */
async function foreignReadablePrincipal(
  queryable: OwnerAssetQueryable,
  ref: string,
  callerKey: string,
  reader: OwnerPrincipal | string,
): Promise<string | undefined> {
  if (!isQueryableId(ref)) return undefined;
  const result = await queryable.query(
    `SELECT e.principal
       FROM asset_entries e
      WHERE e.id = $1
        AND e.principal <> $2
        AND e.mime <> 'application/vnd.openmaic.pbl-project+json'
        AND (
          e.principal = $3
          OR (
            e.committed_at IS NOT NULL
            AND EXISTS (
              SELECT 1
                FROM document_asset_refs r
                JOIN stage_meta m ON m.stage_id = r.stage_id
               WHERE r.asset_id = e.id
                 AND m.deleted_at IS NULL
                 AND e.principal = $4 || m.owner_id
            )
          )
        )`,
    [ref, callerKey, LEGACY_SHARED_ASSET_PRINCIPAL, OWNER_ASSET_PRINCIPAL_PREFIX],
  );
  const row = result.rows[0] as { principal?: unknown } | undefined;
  if (typeof row?.principal !== 'string') return undefined;
  return (await hostAllowsAssetRead(queryable, ref, row.principal, reader))
    ? row.principal
    : undefined;
}

/**
 * Where a host decides who may read a course: whether the reader may read one
 * of the live courses that make `ref` readable. A legacy shared entry that no
 * course references belongs to none, so there is nothing to ask about. Until
 * `referencesRecorded`, the courses are looked up in what is stored instead.
 */
async function hostAllowsAssetRead(
  queryable: OwnerAssetQueryable,
  ref: string,
  entryPrincipal: string,
  reader: OwnerPrincipal | string,
  /** A course whose reference does not count: the one being written. */
  exceptCourseId: string | null = null,
  referencesRecorded?: boolean,
): Promise<boolean> {
  if (!hostAuthorizesCourseReads()) return true;
  const legacy = entryPrincipal === LEGACY_SHARED_ASSET_PRINCIPAL;
  const stored = legacy && !(referencesRecorded ?? (await courseReferencesRecorded(queryable)));
  const { rows } = stored
    ? await queryable.query(
        `SELECT m.stage_id, m.owner_id, m.deleted_at IS NULL AS live
           FROM stage_meta m
          WHERE m.stage_id IN (
                  SELECT id FROM document_stages WHERE strpos(data::text, $1) > 0
                  UNION
                  SELECT stage_id FROM document_scenes WHERE strpos(data::text, $1) > 0)
            AND ($2::text IS NULL OR m.stage_id <> $2)
          ORDER BY m.stage_id`,
        [JSON.stringify(ref), exceptCourseId],
      )
    : await queryable.query(
        `SELECT m.stage_id, m.owner_id, m.deleted_at IS NULL AS live
           FROM document_asset_refs r
           JOIN stage_meta m ON m.stage_id = r.stage_id
          WHERE r.asset_id = $1 AND ($2::boolean OR $3 || m.owner_id = $4)
            AND ($5::text IS NULL OR m.stage_id <> $5)
          ORDER BY m.stage_id`,
        [ref, legacy, OWNER_ASSET_PRINCIPAL_PREFIX, entryPrincipal, exceptCourseId],
      );
  const courses = rows as { stage_id: string; owner_id: string; live: boolean }[];
  if (legacy && courses.length === 0) return true;
  for (const { stage_id: courseId, owner_id: ownerId, live } of courses) {
    if (live && (await hostAllowsCourseRead(reader, { courseId, ownerId }))) return true;
  }
  return false;
}

/**
 * Whether the references of every stored course are recorded. After an upgrade
 * from a version without them, the collector records them in batches and only
 * then marks the entries of that time, so one still unmarked means it is not
 * done: a missing reference does not yet mean that no course uses the file.
 */
async function courseReferencesRecorded(db: OwnerAssetQueryable): Promise<boolean> {
  const { rows } = await db.query(
    'SELECT 1 FROM asset_entries WHERE committed_at IS NULL AND expires_at IS NULL LIMIT 1',
  );
  return rows.length === 0;
}

/** The legacy shared entries the stored course names. */
async function legacyAssetsNamedBy(db: OwnerAssetQueryable, courseId: string): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT e.id
       FROM asset_entries e
      WHERE e.principal = $2
        AND e.id IN (
          SELECT named[1]
            FROM (SELECT data FROM document_stages WHERE id = $1
                  UNION ALL
                  SELECT data FROM document_scenes WHERE stage_id = $1) AS stored,
                 regexp_matches(stored.data::text, '"(ast_[0-9a-z]+)"', 'g') AS named
        )`,
    [courseId, LEGACY_SHARED_ASSET_PRINCIPAL],
  );
  return (rows as { id: string }[]).map((row) => row.id);
}

/**
 * Write a course in its transaction. Where a host decides who may read a
 * course, a legacy shared entry the write newly names is held to the read rule
 * above: the write is refused if the writer may read none of the courses that
 * use it, because its own course would make the entry readable. What the
 * course named before stays, and an entry no other course uses belongs to none.
 * Another owner's entry needs no question: naming it records no reference.
 */
export async function writeWithinReadableAssets<T>(
  db: OwnerAssetQueryable,
  courseId: string,
  writer: OwnerPrincipal | string,
  write: () => Promise<T>,
): Promise<T> {
  if (!hostAuthorizesCourseReads()) return write();
  const { rows } = await db.query('SELECT 1 FROM asset_entries WHERE principal = $1 LIMIT 1', [
    LEGACY_SHARED_ASSET_PRINCIPAL,
  ]);
  if (rows.length === 0) return write();
  // Asked first: the write marks the entries it names.
  const recorded = await courseReferencesRecorded(db);
  const before = new Set(await legacyAssetsNamedBy(db, courseId));
  const result = await write();
  for (const ref of await legacyAssetsNamedBy(db, courseId)) {
    if (before.has(ref)) continue;
    const readable = await hostAllowsAssetRead(
      db,
      ref,
      LEGACY_SHARED_ASSET_PRINCIPAL,
      writer,
      courseId,
      recorded,
    );
    if (!readable) {
      throw new DocumentWriteRefusedError(
        courseId,
        'ASSET_NOT_FOUND',
        `the course names a file that does not exist: ${JSON.stringify(ref)}`,
      );
    }
  }
  return result;
}

type EntryOwnership = 'own' | 'legacy' | 'foreign';

/** Whose partition holds `ref`, relative to the caller. Unknown ids are foreign. */
async function entryOwnership(
  queryable: OwnerAssetQueryable,
  ref: string,
  caller: AssetPrincipal,
  lock = false,
): Promise<EntryOwnership> {
  if (!isQueryableId(ref)) return 'foreign';
  const entry = await queryable.query(
    `SELECT principal, mime FROM asset_entries WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [ref],
  );
  const row = entry.rows[0] as { principal?: unknown; mime?: unknown } | undefined;
  const principal = row?.principal;
  if (principal === caller.key && row?.mime === 'application/vnd.openmaic.pbl-project+json')
    throw new AssetImmutableError();
  if (principal === caller.key) return 'own';
  return principal === LEGACY_SHARED_ASSET_PRINCIPAL ? 'legacy' : 'foreign';
}

/**
 * Every course referencing `ref` (at least one) belongs to `ownerId`, and no
 * reference root holds it.
 *
 * A root is refused outright rather than attributed: `root_kind` / `root_id`
 * name a record the asset layer does not interpret, so it cannot tell whose
 * the root is, and a `remove` or `replace` would take it (and with it whatever
 * relies on it) away. A shared entry something roots is therefore immutable
 * to every owner, however its courses are owned.
 */
async function ownsEveryReference(
  queryable: OwnerAssetQueryable,
  ref: string,
  ownerId: string,
): Promise<boolean> {
  const refs = await queryable.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE m.owner_id = $2)::int AS owned,
            EXISTS (SELECT 1 FROM asset_root_refs WHERE asset_id = $1) AS rooted
       FROM document_asset_refs r
       LEFT JOIN stage_meta m ON m.stage_id = r.stage_id
      WHERE r.asset_id = $1`,
    [ref, ownerId],
  );
  const counts = refs.rows[0] as { total?: unknown; owned?: unknown; rooted?: unknown } | undefined;
  const total = Number(counts?.total ?? 0);
  const owned = Number(counts?.owned ?? 0);
  return total > 0 && owned === total && counts?.rooted !== true;
}

/**
 * How this store runs a check and a write atomically: one transaction, and the
 * registry pinned to it. Used for every allocation (the owner's identity
 * fence and the `put` commit together) and for mutating a legacy entry (the
 * ownership check and the replace or delete commit together).
 */
export interface OwnerAssetTransactions {
  withTransaction: WithTransaction;
  /** The registry, running every statement on `queryable` (the open transaction). */
  storeIn(queryable: Queryable): AssetStore;
}

export interface OwnerAssetStoreOptions {
  /** The owner every principal passed to this store was derived from. */
  ownerId: string;
  /** That owner as its request resolved it, which a host that decides reads is told; else only its id. */
  reader?: OwnerPrincipal;
  queryable: OwnerAssetQueryable;
  /**
   * Required to allocate or to mutate legacy entries. Every `put` runs in a
   * transaction that first takes the owner's identity lock and refuses an
   * owner a claim retired (`./owner-merges.ts`), so an upload racing a claim
   * either lands before it (and is moved) or is refused -- never left behind
   * under the retired owner. A store built without it is read-only: `put`
   * throws rather than allocate unfenced, and legacy entries are refused.
   *
   * The fence is held for the whole allocation transaction, which (as the
   * registry requires) includes writing the bytes to the byte store. A claim
   * of the owner therefore waits for in-flight uploads, and waits at most
   * `OWNER_CLAIM_LOCK_WAIT_MS` before answering `OWNER_BUSY`; the lock is
   * shared, so uploads never wait for each other.
   */
  transactions?: OwnerAssetTransactions;
}

/**
 * Wrap the registry for one request owner with the read and mutation rules
 * above. Allocation goes to the principal the caller passes (the owner's own);
 * reads fall back to the foreign-read rule only after the caller's own
 * partition missed, so an owner's own reads cost no extra query.
 */
export function createOwnerAssetStore(
  inner: AssetStore,
  options: OwnerAssetStoreOptions,
): AssetStore {
  const { ownerId, queryable, transactions } = options;
  const reader = options.reader ?? ownerId;

  /**
   * Run `mutate` under the principal the caller may mutate `ref` as, or return
   * `refused()` when it may not. A legacy entry is re-checked under its row
   * lock inside the transaction the mutation commits in: adding a reference
   * row or a root row takes a key-share lock on the entry, so neither can
   * arrive between the check and the write.
   */
  async function withMutablePrincipal<T>(
    principal: AssetPrincipal,
    ref: AssetRef,
    mutate: (store: AssetStore, as: AssetPrincipal) => Promise<T>,
    refused: () => Promise<T>,
  ): Promise<T> {
    const ownership = await entryOwnership(queryable, ref, principal);
    if (ownership === 'own') return mutate(inner, principal);
    if (ownership === 'foreign' || transactions === undefined) return refused();
    return transactions.withTransaction(async (tx) => {
      if ((await entryOwnership(tx, ref, principal, true)) !== 'legacy') return refused();
      if (!(await ownsEveryReference(tx, ref, ownerId))) return refused();
      return mutate(transactions.storeIn(tx), { key: LEGACY_SHARED_ASSET_PRINCIPAL });
    });
  }

  async function readWithFallback<T>(
    principal: AssetPrincipal,
    ref: AssetRef,
    read: (principal: AssetPrincipal) => Promise<T | null>,
  ): Promise<T | null> {
    const own = await read(principal);
    if (own !== null) return own;
    const foreign = await foreignReadablePrincipal(queryable, ref, principal.key, reader);
    return foreign === undefined ? null : read({ key: foreign });
  }

  const store: AssetStore = {
    put: (principal: AssetPrincipal, data: BinaryBlob, meta?: AssetMeta) =>
      transactions === undefined
        ? Promise.reject(
            new Error('createOwnerAssetStore: allocating requires `transactions` (fenced writes)'),
          )
        : transactions.withTransaction(async (tx) => {
            await fenceOwnerWrite(tx, ownerId);
            return transactions.storeIn(tx).put(principal, data, meta);
          }),
    identify: (principal: AssetPrincipal, ref: AssetRef): Promise<AssetIdentity | null> =>
      readWithFallback(principal, ref, (as) => inner.identify(as, ref)),
    resolve: (principal: AssetPrincipal, ref: AssetRef): Promise<AssetBytes | null> =>
      readWithFallback(principal, ref, (as) => inner.resolve(as, ref)),
    remove: (principal: AssetPrincipal, ref: AssetRef): Promise<void> =>
      withMutablePrincipal(
        principal,
        ref,
        (store, as) => store.remove(as, ref),
        // Another owner's id is the same silent no-op as an unknown id.
        async () => undefined,
      ),
    replace: (principal, ref, data, meta) =>
      withMutablePrincipal(
        principal,
        ref,
        (store, as) => store.replace(as, ref as AssetId, data, meta),
        async () => {
          throw new AssetNotFoundError();
        },
      ),
  };
  if (typeof inner.resolveIndirect === 'function') {
    const resolveIndirect = inner.resolveIndirect.bind(inner);
    store.resolveIndirect = async (
      principal: AssetPrincipal,
      ref: AssetRef,
      request: AssetIndirectReadRequest,
    ): Promise<AssetIndirectRead | null | undefined> => {
      const own = await resolveIndirect(principal, ref, request);
      // `undefined` is "this byte layer cannot sign", independent of the entry.
      if (own !== null) return own;
      const foreign = await foreignReadablePrincipal(queryable, ref, principal.key, reader);
      return foreign === undefined ? null : resolveIndirect({ key: foreign }, ref, request);
    };
  }
  return store;
}
