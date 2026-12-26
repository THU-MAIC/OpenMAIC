/**
 * The owner's materials: every uploaded file is a durable source of its
 * owner's knowledge base, whatever it was uploaded for.
 *
 * A source's bytes live in the asset pool, under the owner's own partition:
 * the row's `asset_id` points at the entry and a `('material', id)` reference
 * root keeps it alive. Rows from before the pool hold a private object key in
 * the material byte store (`oss_key`) instead, until the backfill moves them;
 * readers take the pool pointer first.
 *
 * ## Upload lifecycle
 *
 * An upload reserves a row with `status = 'uploading'`, quota-checked against
 * the owner's active sources, and keeps the parts it receives on it
 * (`upload`, see `lib/server/materials/uploads.ts`). Completing it publishes
 * the pointer, the root and `'ready'` in one transaction
 * ({@link publishOwnerMaterialUploadIn}). One never completed is removed
 * after 24 hours, by the owner's next upload or by the clean-up
 * ({@link sweepUnusedOwnerMaterials}). Rows reserved before the pool may name
 * an object, which is deleted before the row, so a crash in between never
 * loses the pointer to the bytes.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';
import { encodeJson } from '@openmaic/storage/pg-json';
import type { WithTransaction } from '@openmaic/storage/document/pg';
import type { AssetStore } from '@openmaic/storage';

import { MATERIAL_ROOT_KIND, withMaterialRoots, type MaterialRootScope } from './material-roots';
import { startExtractionSql, statusJson } from './owner-material-extraction';
import { ensureOwnerMergeSchema } from './owner-merges';

export const OWNER_MATERIAL_STATUSES = ['uploading', 'ready'] as const;
export type OwnerMaterialStatus = (typeof OWNER_MATERIAL_STATUSES)[number];

/** `image` rows are extraction derivatives of a source (`derivedFrom`). */
export const OWNER_MATERIAL_KINDS = ['source', 'web', 'image'] as const;
export type OwnerMaterialKind = (typeof OWNER_MATERIAL_KINDS)[number];

// `ready` is a finished extraction in the older result format.
export const OWNER_MATERIAL_EXTRACTION_STATUSES = [
  'idle',
  'pending',
  'running',
  'done',
  'ready',
  'failed',
] as const;
export type OwnerMaterialExtractionStatus = (typeof OWNER_MATERIAL_EXTRACTION_STATUSES)[number];

/**
 * A material's extraction: `idle` until it is started, then `pending`,
 * `running`, and `done` or `failed` (`./owner-material-extraction.ts`).
 * `ready` is a finished one from before extractions were kept in the asset
 * pool: `resultKey` names its result, in the material byte store.
 */
export interface OwnerMaterialExtraction {
  reasonCode?: import('@/lib/types/material-extraction-failure').MaterialExtractionReasonCode;
  /** The numbers a failure's explanation states (`too_many_pages`: pages, the service's limit). */
  reasonValues?: import('@/lib/types/material-extraction-failure').MaterialExtractionReasonValues;
  status: OwnerMaterialExtractionStatus;
  /** Why it failed: a host's own message; in older rows, what the extractor said. */
  error?: string;
  /** The failure's kind, in older rows and from a host. */
  errorCode?: string;
  /** HTTP status of a provider authorization refusal. */
  httpStatus?: number;
  /** Whether trying again may succeed. */
  retryable?: boolean;
  /** The host allowed the file itself (`authorizeMaterial`) before its extraction failed. */
  originalAllowed?: true;
  /** The object holding the result of a `ready` extraction (internal). */
  resultKey?: string;
  /** That object's size: it counts against the owner's byte quota. */
  resultBytes?: number;
}

export interface OwnerMaterialRecord {
  id: string;
  ownerId: string;
  kind: OwnerMaterialKind;
  derivedFrom: string | null;
  mime: string | null;
  bytes: number;
  originalName: string | null;
  /** Private material-byte-store object key of a pre-pool row; `''` once in the pool or never stored. */
  ossKey: string;
  /** The asset pool entry holding the original, or `null` for a row not in the pool. */
  assetId: string | null;
  /** Null only while status=uploading; finalized ready rows always carry a digest. */
  sha256: string | null;
  status: OwnerMaterialStatus;
  extraction: OwnerMaterialExtraction | null;
  extractionResult?: import('./owner-material-extraction').OwnerExtractionResult | null;
  createdAt: number;
  deletedAt: number | null;
}

export class MaterialQuotaExceededError extends Error {
  constructor(
    readonly quota: 'count' | 'bytes',
    readonly maximum: number,
  ) {
    super(
      quota === 'count'
        ? `material count quota exceeded (maximum ${maximum})`
        : `material byte quota exceeded (maximum ${maximum} bytes)`,
    );
    this.name = 'MaterialQuotaExceededError';
  }
}

export interface OwnerMaterialRegistrationLimits {
  maxCount: number;
  maxTotalBytes: number;
}

export interface RegisterOwnerMaterialInput {
  id: string;
  ownerId: string;
  kind: OwnerMaterialKind;
  derivedFrom?: string;
  mime?: string;
  bytes: number;
  originalName?: string;
  ossKey: string;
  extraction?: OwnerMaterialExtraction;
  /** A folder of the owner's, which the caller holds a lock on. */
  folderId?: string | null;
  /** Set for an upload sent in parts. */
  upload?: OwnerMaterialUpload;
  /** What a host attached to it. */
  hostAttributes?: Readonly<Record<string, string>>;
}

/** One part received: a pending entry of the owner's pool. */
export interface OwnerMaterialUploadPart {
  assetId: string;
  bytes: number;
  sha256: string;
}

/** An upload sent in parts, as its row records it until it is complete. */
export interface OwnerMaterialUpload {
  /** The whole file's digest, when the uploader declared it. */
  sha256?: string;
  /** By part number, from 1. */
  parts: Record<string, OwnerMaterialUploadPart>;
}

export const OWNER_MATERIAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS owner_material (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  derived_from TEXT,
  mime TEXT,
  bytes DOUBLE PRECISION NOT NULL,
  original_name TEXT,
  oss_key TEXT NOT NULL,
  sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'ready',
  extraction JSONB,
  created_at DOUBLE PRECISION NOT NULL,
  deleted_at DOUBLE PRECISION
);

CREATE INDEX IF NOT EXISTS owner_material_owner_created_idx
  ON owner_material (owner_id, created_at);
`;

/**
 * Version 2, the byte-store model. Databases created before it have this table
 * without oss_key (they tracked an asset id instead); CREATE TABLE IF NOT
 * EXISTS leaves such tables untouched, so the column must be added here. The
 * '' default is the existing "no bytes recorded" sentinel the stale-upload
 * sweeper already understands. The old NOT NULL asset_id column must also go,
 * or its constraint rejects every insert of the new row shape. Destructive, so
 * it runs once per database rather than on every start.
 */
const OWNER_MATERIAL_BYTE_STORE_KEY = `
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS oss_key TEXT NOT NULL DEFAULT '';
ALTER TABLE owner_material DROP COLUMN IF EXISTS asset_id;
`;

/**
 * Version 3, extraction at upload: the lease of the background extractor
 * that held a material's extraction (unused since version 7),
 * and the index its claim scans. The extraction states of earlier versions
 * (never written past `idle`) become `idle`, so such a material is extracted
 * when a run first uses it.
 */
const OWNER_MATERIAL_EXTRACTION_LEASE = `
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS extraction_worker TEXT;
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS extraction_heartbeat_at DOUBLE PRECISION;
UPDATE owner_material
   SET extraction = '{"status":"idle"}'::jsonb
 WHERE extraction IS NULL
    OR extraction->>'status' NOT IN ('idle', 'extracting', 'ready', 'failed');
CREATE INDEX IF NOT EXISTS owner_material_extracting_idx
  ON owner_material (created_at)
  WHERE extraction->>'status' = 'extracting' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS owner_material_owner_sha256_idx
  ON owner_material (owner_id, sha256)
  WHERE extraction->>'status' = 'ready' AND deleted_at IS NULL;
`;

/**
 * Version 4: when the owner last showed a material is still in use (a
 * composer that holds it reads it), so the unused-upload sweep counts its age
 * from then rather than from the upload.
 */
const OWNER_MATERIAL_TOUCHED_AT = `
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS touched_at DOUBLE PRECISION;
`;

const OWNER_MATERIAL_LIBRARY = `
-- Library columns. Optional pointers and a defaulted retention class keep
-- existing main uploads temporary. asset_id is the pool pointer library readers
-- take first; folder_id files a material (NULL is Unfiled) and display_name
-- is the name it was renamed to (./material-library.ts).
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS asset_id TEXT;
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS retention TEXT NOT NULL DEFAULT 'temporary'
  CHECK (retention IN ('temporary', 'library'));
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS folder_id TEXT;
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS display_name TEXT;

-- Owner-level extraction (./owner-material-extraction.ts). The status stays in
-- the existing extraction JSONB, the one value the public view already
-- shows; everything below is private bookkeeping the view never selects.
-- Nullable or defaulted, so a process that predates them still inserts.
-- extraction_token names the current claim; every claim gets a fresh one,
-- so a superseded worker can never be mistaken for the current one.
-- extraction_claims counts claims since the last explicit start (the
-- budget); extraction_lease_at is the claim's last heartbeat in epoch ms.
-- extraction_result is the latest successful extraction, its revision
-- included; extraction_cache_key is what another source of the same owner
-- looks it up by.
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS extraction_token TEXT;
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS extraction_claims INTEGER NOT NULL DEFAULT 0;
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS extraction_lease_at DOUBLE PRECISION;
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS extraction_error TEXT;
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS extraction_result JSONB;
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS extraction_cache_key TEXT;

CREATE INDEX IF NOT EXISTS owner_material_extraction_queue_idx
  ON owner_material (created_at)
  WHERE kind = 'source' AND (extraction->>'status') IN ('pending', 'running');

CREATE INDEX IF NOT EXISTS owner_material_extraction_cache_idx
  ON owner_material (owner_id, extraction_cache_key)
  WHERE extraction_cache_key IS NOT NULL;

-- A source's derivatives: what a conversation's link reaches, and what moving
-- or deleting a source must take along.
CREATE INDEX IF NOT EXISTS owner_material_derived_from_idx
  ON owner_material (derived_from)
  WHERE derived_from IS NOT NULL;

-- A folder's materials: listing and counting by folder, and the check the
-- folder foreign key's ON DELETE RESTRICT runs when a folder is deleted,
-- which would otherwise scan every owner's materials.
CREATE INDEX IF NOT EXISTS owner_material_owner_folder_idx
  ON owner_material (owner_id, folder_id)
  WHERE folder_id IS NOT NULL;

-- Flat, owner-scoped material folders. Unfiled is folder_id IS NULL, not a
-- row. Names are unique per owner by their normalized form, as course folders
-- are.
CREATE TABLE IF NOT EXISTS material_folders (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  created_at DOUBLE PRECISION NOT NULL,
  updated_at DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (owner_id, id),
  UNIQUE (owner_id, normalized_name)
);

-- A material may only be filed in a folder of its own owner, and a folder
-- that still holds a material cannot be deleted. ADD CONSTRAINT has no IF NOT
-- EXISTS, hence the guard. A NULL folder_id is not checked (MATCH SIMPLE).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'owner_material_folder_fk'
       AND conrelid = 'owner_material'::regclass
  ) THEN
    ALTER TABLE owner_material
      ADD CONSTRAINT owner_material_folder_fk
      FOREIGN KEY (owner_id, folder_id)
      REFERENCES material_folders (owner_id, id)
      ON DELETE RESTRICT;
  END IF;
END
$$;

`;

/**
 * Version 6: a sequence number for readers, and uploads sent in parts.
 *
 * `rev` goes up by one with every change a reader sees, whoever makes it: a
 * trigger counts, so the extraction workers, the older routes and a process
 * of an earlier version all do. A worker's heartbeat is not such a change.
 *
 * `upload` is set only while a material is being sent in parts
 * (`lib/server/materials/uploads.ts`): the declared digest, if any, and the
 * pending pool entry, size and digest of each part received.
 */
const OWNER_MATERIAL_REVISION = `
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS rev BIGINT NOT NULL DEFAULT 1;
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS upload JSONB;

CREATE OR REPLACE FUNCTION openmaic_bump_owner_material_revision() RETURNS trigger AS $$
BEGIN
  NEW.rev := OLD.rev + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS openmaic_owner_material_revision_trigger ON owner_material;

CREATE TRIGGER openmaic_owner_material_revision_trigger
BEFORE UPDATE ON owner_material
FOR EACH ROW
WHEN ((OLD.display_name, OLD.original_name, OLD.folder_id, OLD.status,
       OLD.extraction->>'status', OLD.deleted_at, OLD.upload)
  IS DISTINCT FROM
      (NEW.display_name, NEW.original_name, NEW.folder_id, NEW.status,
       NEW.extraction->>'status', NEW.deleted_at, NEW.upload))
EXECUTE FUNCTION openmaic_bump_owner_material_revision();
`;

/**
 * Version 7: an extraction in the older format that had not finished is
 * queued for the one extractor there is. Finished and failed ones stay as
 * they are: the first remain readable, the second wait for their owner's retry.
 */
const OWNER_MATERIAL_REQUEUE_UNFINISHED = `
UPDATE owner_material
   SET extraction = '{"status":"pending"}'::jsonb,
       extraction_worker = NULL, extraction_heartbeat_at = NULL,
       extraction_claims = 0, extraction_token = NULL,
       extraction_lease_at = NULL, extraction_error = NULL
 WHERE extraction->>'status' = 'extracting';
`;

/**
 * Version 8: what a host attached to an upload when it admitted it
 * (`authorizeUpload`, `lib/server/generation-run-hooks/types.ts`). For the host
 * alone: no reader of materials selects it.
 */
const OWNER_MATERIAL_HOST_ATTRIBUTES = `
ALTER TABLE owner_material ADD COLUMN IF NOT EXISTS host_attributes JSONB;
`;

// Historical v5 retention DDL remains unchanged for ledger compatibility;
// the column has no runtime membership, processing or lifecycle semantics.
export const OWNER_MATERIAL_MIGRATIONS: SchemaMigrationSet = {
  store: 'owner-material',
  migrations: [
    { version: 1, name: 'baseline', up: OWNER_MATERIAL_SCHEMA, transaction: false },
    { version: 2, name: 'byte_store_key', up: OWNER_MATERIAL_BYTE_STORE_KEY },
    { version: 3, name: 'extraction_lease', up: OWNER_MATERIAL_EXTRACTION_LEASE },
    { version: 4, name: 'touched_at', up: OWNER_MATERIAL_TOUCHED_AT },
    { version: 5, name: 'material_library', up: OWNER_MATERIAL_LIBRARY },
    { version: 6, name: 'revision', up: OWNER_MATERIAL_REVISION },
    { version: 7, name: 'requeue_unfinished', up: OWNER_MATERIAL_REQUEUE_UNFINISHED },
    { version: 8, name: 'host_attributes', up: OWNER_MATERIAL_HOST_ATTRIBUTES },
  ],
};

export async function ensureOwnerMaterialSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, OWNER_MATERIAL_MIGRATIONS);
  // Registration fences on the claim records (./owner-merges.ts).
  await ensureOwnerMergeSchema(queryable);
}

export interface RawOwnerMaterialRow extends Record<string, unknown> {
  id: string;
  owner_id: string;
  kind: string;
  derived_from: string | null;
  mime: string | null;
  bytes: number | string;
  original_name: string | null;
  oss_key: string;
  asset_id: string | null;
  sha256: string | null;
  status: string;
  extraction: unknown;
  extraction_result?: unknown;
  created_at: number | string;
  deleted_at: number | string | null;
}

/** The columns {@link ownerMaterialRowToRecord} reads, in `SELECT` order. */
export const OWNER_MATERIAL_COLUMNS = `id,
  owner_id,
  kind,
  derived_from,
  mime,
  bytes,
  original_name,
  oss_key,
  asset_id,
  sha256,
  status,
  extraction,
  extraction_result,
  created_at,
  deleted_at`;

export function ownerMaterialRowToRecord(row: RawOwnerMaterialRow): OwnerMaterialRecord {
  return {
    id: row.id,
    ownerId: row.owner_id,
    kind: row.kind as OwnerMaterialKind,
    derivedFrom: row.derived_from,
    mime: row.mime,
    bytes: Number(row.bytes),
    originalName: row.original_name,
    ossKey: row.oss_key,
    assetId: row.asset_id,
    sha256: row.sha256,
    status: row.status as OwnerMaterialStatus,
    extraction: extractionOf(row.extraction),
    extractionResult: (row.extraction_result ?? null) as
      | import('./owner-material-extraction').OwnerExtractionResult
      | null,
    createdAt: Number(row.created_at),
    deletedAt: row.deleted_at === null ? null : Number(row.deleted_at),
  };
}

function extractionOf(raw: unknown): OwnerMaterialExtraction | null {
  if (!raw || typeof raw !== 'object') return null;
  const { startedAt: _startedAt, ...value } = raw as Record<string, unknown>;
  if (!(OWNER_MATERIAL_EXTRACTION_STATUSES as readonly unknown[]).includes(value.status)) {
    return null;
  }
  return value as unknown as OwnerMaterialExtraction;
}

/** Whether a material of `mime` is audio or video, which extraction transcribes. */
export function materialMediaKind(mime: string | null | undefined): 'document' | 'media' {
  const value = (mime ?? '').toLowerCase();
  return value.startsWith('audio/') || value.startsWith('video/') ? 'media' : 'document';
}

const STALE_UPLOAD_AGE_MS = 24 * 60 * 60 * 1_000;

/**
 * Per-owner advisory-lock key that serializes quota reservations.
 *
 * The key namespaces the owner's id so two concurrent uploads for the same
 * owner queue behind the same transaction-scoped lock (see
 * {@link registerOwnerMaterialIn}). Reserving metadata and storing bytes are
 * separate operations; the lock protects the quota read-check-insert section.
 */
export function ownerMaterialQuotaLockKey(ownerId: string): string {
  return `owner-materials:${ownerId}:quota`;
}

/**
 * What the upload paths need of the server persistence provider: its pool, its
 * transactions, and the asset registry pinned to one of them.
 */
export interface OwnerMaterialPersistence {
  pool: Queryable;
  withTransaction: WithTransaction;
  assetStoreIn(queryable: Queryable): AssetStore;
}

/**
 * Reclaim uploads that crashed before they were published and are older than
 * the sweep horizon.
 *
 * Order is load-bearing for a reservation made before the asset pool, which
 * still names an object in the material byte store: that object is removed
 * first, and only then is the reservation deleted. Deleting the reservation
 * first would lose the pointer to its bytes on a crash between the two, so the
 * object would remain orphaned forever. A reservation whose byte deletion
 * throws is left in place (still quota-counted) and the next pass retries it.
 * A reservation made since names no object (`oss_key = ''`); the pending pool
 * entry its upload may have allocated expires on its own.
 *
 * @param deleteBytes Reclaims one recorded object key; must resolve when the
 *   object is removed or confirmed already absent, and throw to keep the
 *   reservation for the next pass.
 */
export async function reclaimStaleOwnerMaterialUploads(
  persistence: Pick<OwnerMaterialPersistence, 'pool' | 'withTransaction'>,
  ownerId: string,
  deleteBytes: (ossKey: string) => Promise<void>,
): Promise<void> {
  const staleBefore = Date.now() - STALE_UPLOAD_AGE_MS;
  const stale = await persistence.pool.query<{ id: string; oss_key: string }>(
    `SELECT id, oss_key
       FROM owner_material
      WHERE owner_id = $1
        AND status = 'uploading' AND created_at < $2`,
    [ownerId, staleBefore],
  );
  for (const row of stale.rows) {
    await deleteUploadingRow(persistence, ownerId, row.id, false, { deleteBytes, staleBefore });
  }
}

/**
 * Reserve one uploading row under the owner's quota, in a transaction that
 * holds the owner's write fence (./owner-merges.ts).
 *
 * Takes a transaction-scoped advisory lock keyed on the owner before the
 * quota read. Under READ COMMITTED the aggregate query alone locks no row, so
 * two concurrent uploads could both see the same remaining slot or bytes and
 * both insert. Stale `uploading` rows are reclaimed by the caller first
 * ({@link reclaimStaleOwnerMaterialUploads}).
 */
export async function registerOwnerMaterialIn(
  tx: Queryable,
  input: RegisterOwnerMaterialInput,
  limits: OwnerMaterialRegistrationLimits,
): Promise<OwnerMaterialRecord> {
  // hashtextextended is 64-bit (hashtext is 32-bit and could block unrelated
  // owners on a collision); the lock is transaction-scoped and releases on
  // commit or rollback.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    ownerMaterialQuotaLockKey(input.ownerId),
  ]);

  // An extraction's stored result counts as the owner's bytes too.
  const usage = await tx.query<{ count: number | string; total_bytes: number | string }>(
    `SELECT COUNT(*)::text AS count,
              COALESCE(SUM(bytes + COALESCE((extraction->>'resultBytes')::double precision, 0)), 0)::text
                AS total_bytes
         FROM owner_material
        WHERE owner_id = $1 AND kind = 'source' AND deleted_at IS NULL`,
    [input.ownerId],
  );
  const count = Number(usage.rows[0]?.count ?? 0);
  const totalBytes = Number(usage.rows[0]?.total_bytes ?? 0);
  if (count >= limits.maxCount) {
    throw new MaterialQuotaExceededError('count', limits.maxCount);
  }
  if (totalBytes + input.bytes > limits.maxTotalBytes) {
    throw new MaterialQuotaExceededError('bytes', limits.maxTotalBytes);
  }

  const inserted = await tx.query<RawOwnerMaterialRow>(
    `INSERT INTO owner_material
         (id, owner_id, kind, derived_from, mime, bytes, original_name,
          oss_key, sha256, status, extraction, created_at, folder_id, upload, host_attributes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, 'uploading', $9::jsonb, $10, $11, $12::jsonb,
               $13::jsonb)
       RETURNING ${OWNER_MATERIAL_COLUMNS}`,
    [
      input.id,
      input.ownerId,
      input.kind,
      input.derivedFrom ?? null,
      input.mime ?? null,
      input.bytes,
      input.originalName ?? null,
      input.ossKey,
      input.extraction ? encodeJson(input.extraction, 'owner material extraction') : null,
      Date.now(),
      input.folderId ?? null,
      input.upload ? JSON.stringify(input.upload) : null,
      Object.keys(input.hostAttributes ?? {}).length > 0
        ? JSON.stringify(input.hostAttributes)
        : null,
    ],
  );
  return ownerMaterialRowToRecord(inserted.rows[0]);
}

/** An upload's bytes, stored in a pending entry of the owner's pool. */
export interface StoredOwnerMaterialBytes {
  assetId: string;
  bytes: number;
  sha256: string;
}

/**
 * Publish an upload: its pool pointer, its `('material', id)` root, `'ready'`
 * and its extraction queued, in a transaction that locked the material (see
 * `./material-roots.ts` for the fence and lock order); its one root call.
 * Refused, writing nothing, unless the row is still this owner's live
 * reservation with room for the bytes and no pointer yet: a publication never
 * replaces a pointer. Reserved bytes may only shrink.
 */
export async function publishOwnerMaterialUploadIn(
  { tx, ownerId: owner, changeRoots }: MaterialRootScope,
  materialId: string,
  input: StoredOwnerMaterialBytes,
): Promise<OwnerMaterialRecord | 'refused'> {
  const current = await tx.query<{
    owner_id: string;
    status: string;
    deleted_at: number | string | null;
    bytes: number | string;
    asset_id: string | null;
  }>(
    `SELECT owner_id, status, deleted_at, bytes, asset_id
           FROM owner_material
          WHERE id = $1`,
    [materialId],
  );
  const row = current.rows[0];
  if (
    !row ||
    row.owner_id !== owner ||
    row.status !== 'uploading' ||
    row.deleted_at !== null ||
    Number(row.bytes) < input.bytes ||
    row.asset_id !== null
  ) {
    return 'refused' as const;
  }
  await changeRoots({ add: [{ materialId, assetIds: [input.assetId] }] });
  const published = await tx.query<RawOwnerMaterialRow>(
    `UPDATE owner_material
            SET bytes = $2, sha256 = $3, status = 'ready', asset_id = $4,
                extraction = $5::jsonb, upload = NULL
          WHERE id = $1
          RETURNING ${OWNER_MATERIAL_COLUMNS}`,
    [materialId, input.bytes, input.sha256, input.assetId, statusJson('pending')],
  );
  return ownerMaterialRowToRecord(published.rows[0]!);
}

/**
 * Delete one reservation that is still `uploading`, withdrawing any material
 * root it holds in the same transaction. A published upload never matches, so
 * this is safe to call when it is not known whether a publication committed.
 *
 * The fence follows a claim (`'background'`): a claim moves reservations with
 * the rest of the owner's materials, and removing the moved row for the
 * account is what the cleanup is for. Uploads write no root before they are
 * published, so the withdrawal normally finds none; it is there so that a
 * deleted row can never leave a root holding its bytes and quota.
 */
async function deleteUploadingRow(
  persistence: Pick<OwnerMaterialPersistence, 'withTransaction'>,
  ownerId: string,
  materialId: string,
  includeDeleted = false,
  cleanup?: { deleteBytes: (key: string) => Promise<void>; staleBefore?: number },
): Promise<void> {
  await withMaterialRoots(
    persistence,
    { ownerId, fence: 'background', materialIds: [materialId] },
    async ({ tx, changeRoots }) => {
      const current = await tx.query<{
        status: string;
        deleted_at: number | null;
        oss_key: string;
        created_at: string | number;
      }>('SELECT status, deleted_at, oss_key, created_at FROM owner_material WHERE id = $1', [
        materialId,
      ]);
      const row = current.rows[0];
      if (!row || (row.status !== 'uploading' && !(includeDeleted && row.deleted_at !== null)))
        return;
      if (cleanup?.staleBefore !== undefined && Number(row.created_at) >= cleanup.staleBefore)
        return;
      // The row lock is held through deletion: publication cannot turn a
      // previously selected reservation into a ready source meanwhile.
      if (cleanup && row.oss_key) {
        try {
          await cleanup.deleteBytes(row.oss_key);
        } catch {
          return;
        } // Keep its key for the next reservation cleanup.
      }
      const roots = await tx.query<{ asset_id: string }>(
        `SELECT asset_id FROM asset_root_refs
          WHERE root_kind = $1 AND root_id = $2
          ORDER BY asset_id`,
        [MATERIAL_ROOT_KIND, materialId],
      );
      if (roots.rows.length > 0) {
        await changeRoots({
          remove: [{ materialId, assetIds: roots.rows.map((root) => root.asset_id) }],
        });
      }
      await tx.query(
        `DELETE FROM owner_material WHERE id = $1 AND (status = 'uploading' OR ($2::boolean AND deleted_at IS NOT NULL))`,
        [materialId, includeDeleted],
      );
    },
  );
}

/** Resolve selected ready materials without exposing another owner's rows. */
export async function getReadyOwnerMaterials(
  queryable: Queryable,
  ownerId: string,
  materialIds: readonly string[],
): Promise<OwnerMaterialRecord[]> {
  if (materialIds.length === 0) return [];
  const result = await queryable.query<RawOwnerMaterialRow>(
    `SELECT ${OWNER_MATERIAL_COLUMNS}
       FROM owner_material
      WHERE owner_id = $1
        AND id = ANY($2::text[])
        AND status = 'ready'
        AND deleted_at IS NULL`,
    [ownerId, [...materialIds]],
  );
  return result.rows.map(ownerMaterialRowToRecord);
}

/** What {@link reassignMaterialFolders} did with one of the source owner's folders. */
export interface MaterialFolderReassignment {
  /** The source owner's folder id. */
  fromFolderId: string;
  /** The target owner's folder its materials are filed in now. */
  toFolderId: string;
  /**
   * `moved`: the folder moved as it was. `merged`: the target already had a
   * folder of the same normalized name, so the materials joined it and the
   * source folder is gone. `renumbered`: the target already used the folder's
   * id for a differently named folder, so the folder moved under a fresh id.
   */
  outcome: 'moved' | 'merged' | 'renumbered';
}

interface MaterialFolderRow extends Record<string, unknown> {
  owner_id: string;
  id: string;
  name: string;
  normalized_name: string;
  created_at: number | string;
  updated_at: number | string;
}

/**
 * Move every material and material folder of one owner to another: the
 * material half of a claim (`./owner-claims.ts`). `tx` must be the claim's
 * open transaction, after the owners' identity and quota locks.
 *
 * Folder collisions resolve the way course folders do
 * (`reassignDocumentFolders` in the storage package): a source folder whose
 * normalized name the target already uses is merged into the target's folder;
 * otherwise one whose id the target already uses moves under a fresh id;
 * otherwise it moves unchanged. Every material moves, filed or not --
 * `folder_id IS NULL` is Unfiled and stays Unfiled -- and a filed one follows
 * its folder's mapping.
 *
 * The statement order is what the `ON DELETE RESTRICT` folder foreign key
 * requires: the target folders exist before any material points at them, and
 * the source folders are deleted only after no material does. Reference roots
 * are keyed by material id, which does not change, so none is touched here.
 */
export async function reassignMaterialFolders(
  tx: Queryable,
  fromOwnerId: string,
  toOwnerId: string,
  createFolderId: () => string = () => globalThis.crypto.randomUUID(),
): Promise<{ materials: number; folders: MaterialFolderReassignment[] }> {
  // As `reassignDocumentFolders`: moving an owner onto itself moves nothing.
  // Without this, the final DELETE would drop the owner's own folders.
  if (fromOwnerId === toOwnerId) return { materials: 0, folders: [] };
  // Both owners' folder rows, then the source's material rows, each in one
  // ordered statement before anything is written.
  const folderRows = await tx.query<MaterialFolderRow>(
    `SELECT owner_id, id, name, normalized_name, created_at, updated_at
       FROM material_folders
      WHERE owner_id IN ($1, $2)
      ORDER BY owner_id, id
        FOR UPDATE`,
    [fromOwnerId, toOwnerId],
  );
  await tx.query('SELECT id FROM owner_material WHERE owner_id = $1 ORDER BY id FOR UPDATE', [
    fromOwnerId,
  ]);

  const target = folderRows.rows.filter((row) => row.owner_id === toOwnerId);
  const source = folderRows.rows
    .filter((row) => row.owner_id === fromOwnerId)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const targetByName = new Map(target.map((row) => [row.normalized_name, row.id]));
  const usedIds = new Set(target.map((row) => row.id));
  const plan: MaterialFolderReassignment[] = [];
  const inserts: MaterialFolderRow[] = [];
  for (const folder of source) {
    const merged = targetByName.get(folder.normalized_name);
    if (merged !== undefined) {
      plan.push({ fromFolderId: folder.id, toFolderId: merged, outcome: 'merged' });
      continue;
    }
    let id = folder.id;
    let outcome: MaterialFolderReassignment['outcome'] = 'moved';
    if (usedIds.has(id)) {
      do id = createFolderId();
      while (usedIds.has(id));
      outcome = 'renumbered';
    }
    usedIds.add(id);
    targetByName.set(folder.normalized_name, id);
    inserts.push({ ...folder, id });
    plan.push({ fromFolderId: folder.id, toFolderId: id, outcome });
  }

  // Every filed material must have a mapping. The foreign key already makes
  // this so; checking it here turns a violation into a loud rollback instead
  // of a material silently landing Unfiled below.
  const mapped = new Set(plan.map((entry) => entry.fromFolderId));
  const filed = await tx.query<{ folder_id: string } & Record<string, unknown>>(
    `SELECT DISTINCT folder_id FROM owner_material
      WHERE owner_id = $1 AND folder_id IS NOT NULL`,
    [fromOwnerId],
  );
  if (filed.rows.some((row) => !mapped.has(row.folder_id))) {
    throw new Error('owner materials: a filed material names a folder its owner does not have');
  }

  for (const folder of inserts) {
    await tx.query(
      `INSERT INTO material_folders
         (owner_id, id, name, normalized_name, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        toOwnerId,
        folder.id,
        folder.name,
        folder.normalized_name,
        Number(folder.created_at),
        Number(folder.updated_at),
      ],
    );
  }
  // One statement over every source material, Unfiled included: an inner
  // join against the mapping would skip folder_id IS NULL and leave those
  // rows under the retired owner.
  const moved = await tx.query<{ id: string } & Record<string, unknown>>(
    `UPDATE owner_material AS material
        SET owner_id = $2,
            folder_id = CASE
              WHEN material.folder_id IS NULL THEN NULL
              ELSE (SELECT moves.to_id
                      FROM unnest($3::text[], $4::text[]) AS moves(from_id, to_id)
                     WHERE moves.from_id = material.folder_id)
            END
      WHERE material.owner_id = $1
      RETURNING material.id`,
    [
      fromOwnerId,
      toOwnerId,
      plan.map((entry) => entry.fromFolderId),
      plan.map((entry) => entry.toFolderId),
    ],
  );
  await tx.query('DELETE FROM material_folders WHERE owner_id = $1', [fromOwnerId]);
  return { materials: moved.rows.length, folders: plan };
}

/**
 * Start the extraction of the given ready materials of `ownerId` whose
 * extraction is in one of the `from` states: `idle` (a run starts what was
 * never started), `failed` (a Retry). Answers the ids it started.
 */
export async function startOwnerMaterialExtractions(
  queryable: Queryable,
  ownerId: string,
  materialIds: readonly string[],
  from: readonly ('idle' | 'failed')[],
): Promise<string[]> {
  if (materialIds.length === 0 || from.length === 0) return [];
  const result = await queryable.query<{ id: string }>(
    `UPDATE owner_material
        SET ${startExtractionSql('$3')}
      WHERE id = ANY($1::text[])
        AND kind = 'source'
        AND status = 'ready'
        AND deleted_at IS NULL
        AND COALESCE(extraction->>'status', 'idle') = ANY($2::text[])
        AND owner_id = $4
      RETURNING id`,
    [[...materialIds], [...from], statusJson('pending'), ownerId],
  );
  return result.rows.map((row) => row.id);
}

/** Cleanup of unfinished reservations and already-deleted objects. */
export interface UnusedOwnerMaterialSweep {
  /** Unfinished uploads created before this epoch-ms horizon may be reclaimed. */
  untouchedBefore: number;
  /** Deletes one material's objects; throws to keep its row for the next pass. */
  deleteObjects: (ossKey: string) => Promise<void>;
  /** At most this many rows per pass. */
  limit?: number;
}

/**
 * Expire unfinished reservations with an atomic status recheck, then finish
 * byte cleanup for tombstones. Successful uploads never expire. Ready-source
 * tombstones remain for library deletion semantics; abandoned reservations go.
 */
export async function sweepUnusedOwnerMaterials(
  queryable: Queryable,
  sweep: UnusedOwnerMaterialSweep,
): Promise<{ marked: number; removed: number }> {
  const limit = sweep.limit ?? 200;
  const marked = await queryable.query<{ id: string }>(
    `UPDATE owner_material m SET deleted_at = $2
      WHERE m.id IN (SELECT id FROM owner_material
        WHERE status = 'uploading' AND deleted_at IS NULL AND created_at < $1
        ORDER BY created_at LIMIT $3)
        AND m.status = 'uploading' AND m.deleted_at IS NULL AND m.created_at < $1
      RETURNING m.id`,
    [sweep.untouchedBefore, Date.now(), limit],
  );
  const doomed = await queryable.query<{ id: string; oss_key: string }>(
    `SELECT id, oss_key FROM owner_material
      WHERE deleted_at IS NOT NULL AND (oss_key <> '' OR status = 'uploading')
      ORDER BY deleted_at
      LIMIT $1`,
    [limit],
  );
  let removed = 0;
  for (const row of doomed.rows) {
    if (row.oss_key !== '') {
      try {
        await sweep.deleteObjects(row.oss_key);
      } catch {
        // Not confirmed gone: the row keeps the pointer for the next pass.
        continue;
      }
    }
    await queryable.query(
      `UPDATE owner_material SET oss_key = '' WHERE id = $1 AND deleted_at IS NOT NULL`,
      [row.id],
    );
    await queryable.query(
      `DELETE FROM owner_material WHERE id = $1 AND status = 'uploading' AND deleted_at IS NOT NULL`,
      [row.id],
    );
    removed += 1;
  }
  return { marked: marked.rows.length, removed };
}
