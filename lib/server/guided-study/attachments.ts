import 'server-only';

import { toAssetId } from '@openmaic/storage';
import { AssetRootTargetError, changeAssetRoots } from '@openmaic/storage/asset/pg';
import type { Queryable } from '@openmaic/storage/document/pg';

import { SUBMISSION_FILE_BYTES } from '@/lib/pbl/v2/operations/runtime/file-validation';
import { GUIDED_KIND, GUIDED_PREFIX } from '@/lib/persistence/guided-study-log';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import { getReadyOwnerMaterials } from '@/lib/persistence/owner-materials';
import { canonicalizeStoredOwner } from '@/lib/persistence/owner-merges';
import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  assertOriginalAllowed,
  MaterialWithheldError,
} from '@/lib/server/material-extraction/authorize';
import { SandboxError } from '@/lib/sandbox/errors';
import { base64ImageMimeType } from '@/lib/utils/base64';

const rootKind = 'pbl-submission';
const persistence = () => getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
const invalid = () => new SandboxError('INVALID_REQUEST', 400, 'Invalid submission file.');

function matchesType(bytes: Uint8Array, mime: string) {
  const head = Buffer.from(bytes.subarray(0, 1024));
  if (mime === 'application/pdf') return head.includes('%PDF-');
  const brand = head.toString('latin1', 4, 12);
  if (mime === 'image/avif') return /^ftypavi[fs]$/.test(brand);
  if (mime === 'image/heic' || mime === 'image/heif')
    return /^ftyp(hei[csx]|hev[csx]|mif1|msf1)$/.test(brand);
  return base64ImageMimeType(head.subarray(0, 24).toString('base64')) === mime;
}

/** Read the owner's own partition, never shared course media or a caller's URL.
 * Do the potentially remote byte read before taking the study lock. */
export async function inspectSubmissionFile(
  ownerId: string,
  input: { fileAssetId?: string; materialId?: string; mimeType?: string; filename?: string },
) {
  const { assetStore, pool } = await persistence();
  let { fileAssetId: id, mimeType: mime, filename } = input;
  if (input.materialId !== undefined) {
    if (id !== undefined || mime !== undefined || filename !== undefined) throw invalid();
    const [source] = await getReadyOwnerMaterials(pool, ownerId, [input.materialId]);
    if (source?.kind !== 'source' || !source.assetId || !source.mime) throw invalid();
    try {
      assertOriginalAllowed(source);
    } catch (error) {
      if (error instanceof MaterialWithheldError) throw invalid();
      throw error;
    }
    id = source.assetId;
    mime = source.mime;
    filename = source.originalName ?? undefined;
  }
  if (!id || !mime) throw invalid();
  const principal = assetPrincipalForOwner(ownerId);
  const ref = toAssetId(id);
  const info = await assetStore.identify(principal, ref);
  if (!info || info.mime !== mime || info.byteLength > SUBMISSION_FILE_BYTES) throw invalid();
  const file = await assetStore.resolve(principal, ref);
  if (
    !file ||
    file.revision !== info.revision ||
    file.bytes.length !== info.byteLength ||
    !matchesType(file.bytes, mime)
  )
    throw invalid();
  return { id, revision: file.revision, mimeType: mime, filename };
}

/** Called with the owning study locked. A root makes the original immutable
 * and keeps it alive until the study releases it. */
export async function retainSubmissionFile(
  tx: OwnerTransaction,
  rootId: string,
  file: { id: string; revision: number },
) {
  const principal = assetPrincipalForOwner(tx.actor.ownerId);
  try {
    await changeAssetRoots(tx.db, {
      principals: [principal.key],
      add: [{ rootKind, rootId, assetIds: [file.id] }],
    });
  } catch (error) {
    if (error instanceof AssetRootTargetError) throw invalid();
    throw error;
  }
  // A replacement between inspection and the entry lock invalidates the submission.
  const current = await (await persistence())
    .assetStoreIn(tx.db)
    .identify(principal, toAssetId(file.id));
  if (current?.revision !== file.revision) throw invalid();
}

export async function releaseSubmissionFiles(tx: OwnerTransaction, rootId: string) {
  const { rows } = await tx.db.query<{ asset_id: string }>(
    'SELECT asset_id FROM asset_root_refs WHERE root_kind=$1 AND root_id=$2',
    [rootKind, rootId],
  );
  if (!rows.length) return;
  await changeAssetRoots(tx.db, {
    principals: [assetPrincipalForOwner(tx.actor.ownerId).key],
    remove: [{ rootKind, rootId, assetIds: rows.map((r) => r.asset_id) }],
  });
}

/** Course deletion already locks the document's assets. Release study roots
 * separately, in bounded batches, under the current learner's identity fence. */
export async function releaseDeletedStudyFiles(db: Queryable) {
  const { rows } = await db.query<{ ownerId: string; id: string }>(
    `SELECT s.learner_key AS "ownerId", substr(s.id,length($2)+1) AS id
       FROM stage_meta m JOIN runtime_sessions s ON s.stage_id=m.stage_id
      WHERE m.deleted_at IS NOT NULL AND s.kind=$3 AND starts_with(s.id,$2)
        AND EXISTS (SELECT 1 FROM asset_root_refs r
                     WHERE r.root_kind=$1 AND r.root_id=substr(s.id,length($2)+1))
      LIMIT 8`,
    [rootKind, GUIDED_PREFIX, GUIDED_KIND],
  );
  for (const { ownerId, id } of rows) {
    await withOwnerTransaction({ source: 'background', ownerId }, async (tx) => {
      const locked = await tx.db.query(
        `SELECT s.id FROM runtime_sessions s
           JOIN stage_meta m ON m.stage_id=s.stage_id AND m.deleted_at IS NOT NULL
          WHERE s.id=$1 AND s.kind=$2 AND s.learner_key=$3 FOR UPDATE OF s`,
        [GUIDED_PREFIX + id, GUIDED_KIND, ownerId],
      );
      if (locked.rows.length) await releaseSubmissionFiles(tx, id);
    });
  }
}

/** Only the evaluator's transient prompt copy receives the image bytes. */
export async function submissionImage(ownerId: string, id: string, mime: string) {
  const { assetStore } = await persistence();
  const read = (owner: string) => assetStore.resolve(assetPrincipalForOwner(owner), toAssetId(id));
  let file = await read(ownerId);
  // Sign-in moves the retained original with the study. Only the worker may
  // follow that claim, and only for the file already bound to this attempt.
  if (!file) {
    const current = await canonicalizeStoredOwner(ownerId);
    if (current !== ownerId) file = await read(current);
  }
  if (!file || file.mime !== mime) throw invalid();
  return `data:${mime};base64,${Buffer.from(file.bytes).toString('base64')}`;
}
