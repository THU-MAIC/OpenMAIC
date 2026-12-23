/**
 * Uploading a material in parts: register it, send the parts in any order,
 * complete it. A client that lost its connection reads which parts arrived
 * (`./read.ts`) and sends the others.
 *
 * Registering reserves the material against its owner's quota. Each part is a
 * pending entry of the owner's asset pool, recorded on the material's row
 * (`OwnerMaterialUpload`), so an upload survives a restart, continues on
 * another server and moves with its owner when the owner is claimed.
 * Completing checks the whole file, then publishes it and releases the parts
 * in one transaction.
 *
 * Nothing here runs in the background. An upload that is never completed ends
 * with its parts, which expire like any pending entry; the row is removed with
 * the other abandoned reservations (`reclaimStaleOwnerMaterialUploads`).
 */
import { createHash } from 'node:crypto';

import type { Queryable } from '@openmaic/storage/document/pg';

import { resolveAssetPendingTtlMs } from '@/lib/persistence/asset-pending-ttl';
import { withMaterialRoots } from '@/lib/persistence/material-roots';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import {
  publishOwnerMaterialUploadIn,
  type OwnerMaterialUpload,
  type OwnerMaterialUploadPart,
} from '@/lib/persistence/owner-materials';
import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { createSemaphore } from '@/lib/utils/concurrency';

import { MaterialCommandError } from './command-error';
import { wakeOwnerMaterialExtractor } from './extractor-wake';

/** Every part of an upload has this size, except the last. */
export const MATERIAL_PART_BYTES = 8 * 1024 * 1024;

const STALE_RESERVATION_MS = 24 * 60 * 60 * 1000;

/** When an upload ends: before its first part can expire, and before its row is removed. */
export function uploadExpiresAt(createdAt: number): number {
  return createdAt + Math.min(STALE_RESERVATION_MS, resolveAssetPendingTtlMs());
}

export interface MaterialPart {
  readonly number: number;
  readonly bytes: number;
  readonly sha256: string;
}

/** The parts received so far, in order. */
export function uploadParts(upload: OwnerMaterialUpload): MaterialPart[] {
  return Object.entries(upload.parts)
    .map(([number, { bytes, sha256 }]) => ({ number: Number(number), bytes, sha256 }))
    .sort((a, b) => a.number - b.number);
}

interface UploadRow {
  status: 'uploading' | 'ready';
  mime: string;
  bytes: number;
  upload: OwnerMaterialUpload | null;
}

/** The owner's upload, or the material it became. Refuses anything else. */
async function readUpload(db: Queryable, ownerId: string, id: string): Promise<UploadRow> {
  const { rows } = await db.query<{
    status: UploadRow['status'];
    mime: string | null;
    bytes: number | string;
    upload: OwnerMaterialUpload | null;
    created_at: number | string;
  }>(
    `SELECT status, mime, bytes, upload, created_at FROM owner_material
      WHERE id = $1 AND owner_id = $2 AND kind = 'source' AND deleted_at IS NULL
        AND (status = 'ready' OR upload IS NOT NULL)`,
    [id, ownerId],
  );
  const row = rows[0];
  if (!row || (row.status !== 'ready' && Date.now() >= uploadExpiresAt(Number(row.created_at)))) {
    throw new MaterialCommandError('MATERIAL_NOT_FOUND');
  }
  return {
    status: row.status,
    mime: row.mime ?? '',
    bytes: Number(row.bytes),
    upload: row.upload,
  };
}

type Provider = Awaited<ReturnType<typeof getServerPersistenceProvider>>;

const persistence = () => getServerPersistenceProvider(process.env.DATABASE_URL ?? '');

/** Run `body` as one write of the owner to its materials. */
export function withMaterialTransaction<T>(
  principal: OwnerPrincipal,
  body: (tx: OwnerTransaction) => Promise<T>,
): Promise<T> {
  return withOwnerTransaction({ source: 'request', ownerId: principal.ownerId, principal }, body);
}

const sha256Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Allocates the prepared bytes in the owner's pool, in the given transaction. */
type Put = (db: Queryable, ownerId: string) => Promise<string>;

/**
 * Run `body` with a `put` for `bytes`. To an object store they are uploaded
 * first, so that no transaction stays open meanwhile; what `body` does not
 * allocate is given back.
 */
async function withStoredBytes<T>(
  provider: Provider,
  bytes: Buffer,
  mime: string,
  body: (put: Put) => Promise<T>,
): Promise<T> {
  const { assetStore, assetStoreIn } = provider;
  const view = new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
  const blob = new Blob([view], { type: mime });
  const meta = { contentType: mime };
  if (!assetStore.stagesByteWrites()) {
    return body((db, ownerId) => assetStoreIn(db).put(assetPrincipalForOwner(ownerId), blob, meta));
  }
  const staged = await assetStore.stageBytes(blob);
  try {
    return await body((db, ownerId) =>
      assetStoreIn(db).putStaged(assetPrincipalForOwner(ownerId), staged, meta),
    );
  } finally {
    await assetStore.releaseStaged(staged);
  }
}

/** Release parts, in one order for every writer: equal files share their stored bytes. */
export async function releaseParts(
  db: Queryable,
  ownerId: string,
  parts: readonly OwnerMaterialUploadPart[],
): Promise<void> {
  const store = (await persistence()).assetStoreIn(db);
  const ordered = [...parts].sort((a, b) => (a.sha256 < b.sha256 ? -1 : 1));
  for (const { assetId } of ordered) {
    await store.releasePending(assetPrincipalForOwner(ownerId), assetId);
  }
}

/**
 * Store part `number` (from 1), in place of what was sent for it before.
 * Sending the same bytes again changes nothing.
 */
export async function receiveMaterialPart(
  principal: OwnerPrincipal,
  id: string,
  number: number,
  bytes: Buffer,
): Promise<MaterialPart> {
  const { ownerId } = principal;
  const provider = await persistence();
  const part: MaterialPart = { number, bytes: bytes.byteLength, sha256: sha256Of(bytes) };

  /** The part sent before, if any. */
  const accept = (row: UploadRow): OwnerMaterialUploadPart | undefined => {
    if (!row.upload) throw new MaterialCommandError('MATERIAL_NOT_FOUND');
    const offset = (number - 1) * MATERIAL_PART_BYTES;
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      offset >= row.bytes ||
      part.bytes !== Math.min(MATERIAL_PART_BYTES, row.bytes - offset)
    ) {
      throw new MaterialCommandError('INVALID_PART');
    }
    return row.upload.parts[number];
  };

  // Before the bytes go anywhere; the transaction checks again.
  const earlier = accept(await readUpload(provider.pool, ownerId, id));
  if (earlier?.sha256 === part.sha256) return part;

  await withStoredBytes(provider, bytes, 'application/octet-stream', (put) =>
    withMaterialTransaction(principal, async ({ db }) => {
      await db.query('SELECT id FROM owner_material WHERE id = $1 FOR UPDATE', [id]);
      const replaced = accept(await readUpload(db, ownerId, id));
      if (replaced?.sha256 === part.sha256) return;
      if (replaced) await releaseParts(db, ownerId, [replaced]);
      const stored: OwnerMaterialUploadPart = {
        assetId: await put(db, ownerId),
        bytes: part.bytes,
        sha256: part.sha256,
      };
      await db.query(
        `UPDATE owner_material SET upload = jsonb_set(upload, ARRAY['parts', $2], $3::jsonb)
          WHERE id = $1`,
        [id, String(number), JSON.stringify(stored)],
      );
    }),
  );
  return part;
}

/** Whether a file starts the way its type does; true for a type without a signature. */
function looksLike(mime: string, bytes: Buffer): boolean {
  const starts = (signature: string, at = 0) =>
    bytes.toString('latin1', at, at + signature.length) === signature;
  if (mime === 'application/pdf') return bytes.subarray(0, 1024).includes('%PDF-');
  if (mime.startsWith('application/vnd.openxmlformats-officedocument.'))
    return starts('PK\x03\x04');
  if (mime === 'image/png') return starts('\x89PNG\r\n\x1a\n');
  if (mime === 'image/jpeg') return starts('\xff\xd8\xff');
  if (mime === 'image/webp') return starts('RIFF') && starts('WEBP', 8);
  return true;
}

/** The whole file in memory: at most two at once, the others wait. */
const assembling = createSemaphore(2);

interface AssembledUpload {
  bytes: Buffer;
  sha256: string;
  mime: string;
  parts: OwnerMaterialUploadPart[];
}

/** Read the parts and check the file they make; `null` when it was already published. */
async function assemble(
  provider: Provider,
  ownerId: string,
  id: string,
): Promise<AssembledUpload | null> {
  const row = await readUpload(provider.pool, ownerId, id);
  if (!row.upload) return null;
  const count = Math.ceil(row.bytes / MATERIAL_PART_BYTES);
  const numbers = Array.from({ length: count }, (_, index) => index + 1);
  const { parts: received, sha256: declared } = row.upload;
  const missingParts = numbers.filter((number) => !received[number]);
  if (missingParts.length > 0)
    throw new MaterialCommandError('UPLOAD_INCOMPLETE', { missingParts });

  const bytes = Buffer.allocUnsafe(row.bytes);
  for (const number of numbers) {
    const read = await provider.assetStore.resolve(
      assetPrincipalForOwner(ownerId),
      received[number]!.assetId,
    );
    // Replaced or released since the row was read.
    if (!read) throw new MaterialCommandError('CONTENT_MISMATCH');
    bytes.set(read.bytes, (number - 1) * MATERIAL_PART_BYTES);
  }

  const sha256 = sha256Of(bytes);
  if ((declared !== undefined && declared !== sha256) || !looksLike(row.mime, bytes)) {
    throw new MaterialCommandError('CONTENT_MISMATCH');
  }
  return { bytes, sha256, mime: row.mime, parts: numbers.map((number) => received[number]!) };
}

/**
 * Check a finished upload and run `commit`, whose transaction calls `publish`
 * to turn it into a ready material queued for processing. A refusal comes from
 * `publish`, so that the repeat of an accepted command is still answered.
 */
export async function completeUpload<T>(
  principal: OwnerPrincipal,
  id: string,
  commit: (publish: (tx: OwnerTransaction) => Promise<void>) => Promise<T>,
): Promise<T> {
  const { ownerId } = principal;
  const provider = await persistence();
  return assembling.run(async () => {
    const file = await assemble(provider, ownerId, id).then(
      (assembled) => ({ assembled }),
      (refusal: unknown) => ({ refusal }),
    );
    const publish = (tx: OwnerTransaction, put?: Put) =>
      withMaterialRoots(
        { withTransaction: (body) => body(tx.db) },
        { ownerId, fence: 'request', materialIds: [id] },
        async (scope) => {
          const row = await readUpload(tx.db, ownerId, id);
          // Published already, perhaps while this one was checked.
          if (!row.upload) return;
          if ('refusal' in file) throw file.refusal;
          const { assembled } = file;
          // A part sent again meanwhile: what was checked is not what is there.
          const same = assembled?.parts.every(
            ({ assetId }, index) => row.upload!.parts[index + 1]?.assetId === assetId,
          );
          if (!assembled || !put || !same) throw new MaterialCommandError('CONTENT_MISMATCH');
          // Released first, so that an upload never needs its size in quota twice.
          await releaseParts(tx.db, ownerId, assembled.parts);
          const published = await publishOwnerMaterialUploadIn(scope, id, {
            assetId: await put(tx.db, ownerId),
            bytes: row.bytes,
            sha256: assembled.sha256,
          });
          if (published === 'refused') throw new Error(`material ${id} cannot be published`);
          tx.afterCommit(wakeOwnerMaterialExtractor);
        },
      );
    const ready = 'assembled' in file ? file.assembled : null;
    if (!ready) return commit((tx) => publish(tx));
    return withStoredBytes(provider, ready.bytes, ready.mime, (put) =>
      commit((tx) => publish(tx, put)),
    );
  });
}
