/**
 * Owner materials for tests, each step in a transaction of its own: what an
 * upload does in parts (`lib/server/materials/uploads.ts`), and rows as they
 * were stored before the asset pool.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import {
  nodePostgresTransaction,
  type ConnectableQueryable,
} from '@openmaic/storage/server/reference';

import { withMaterialRoots } from '@/lib/persistence/material-roots';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import {
  getReadyOwnerMaterials,
  OWNER_MATERIAL_COLUMNS,
  ownerMaterialRowToRecord,
  publishOwnerMaterialUploadIn,
  registerOwnerMaterialIn,
  type OwnerMaterialPersistence,
  type OwnerMaterialRecord,
  type OwnerMaterialRegistrationLimits,
  type RawOwnerMaterialRow,
  type RegisterOwnerMaterialInput,
  type StoredOwnerMaterialBytes,
} from '@/lib/persistence/owner-materials';
import { fenceOwnerWrite } from '@/lib/persistence/owner-merges';

/** Reserve an upload. */
export function registerOwnerMaterial(
  queryable: ConnectableQueryable,
  input: RegisterOwnerMaterialInput,
  limits: OwnerMaterialRegistrationLimits,
): Promise<OwnerMaterialRecord> {
  return nodePostgresTransaction(queryable)(async (tx) => {
    await fenceOwnerWrite(tx, input.ownerId);
    return registerOwnerMaterialIn(tx, input, limits);
  });
}

/** Store an upload's bytes in a pending entry of the owner's pool. */
export function allocateOwnerMaterialBytes(
  persistence: Pick<OwnerMaterialPersistence, 'withTransaction' | 'assetStoreIn'>,
  ownerId: string,
  bytes: Buffer,
  mime: string,
): Promise<string> {
  return persistence.withTransaction(async (tx) => {
    await fenceOwnerWrite(tx, ownerId);
    return persistence
      .assetStoreIn(tx)
      .put(assetPrincipalForOwner(ownerId), new Blob([new Uint8Array(bytes)], { type: mime }), {
        contentType: mime,
      });
  });
}

/** Publish an upload. */
export function publishOwnerMaterialUpload(
  persistence: Pick<OwnerMaterialPersistence, 'withTransaction'>,
  ownerId: string,
  materialId: string,
  input: StoredOwnerMaterialBytes,
): Promise<OwnerMaterialRecord | 'refused'> {
  return withMaterialRoots(
    persistence,
    { ownerId, fence: 'request', materialIds: [materialId] },
    (scope) => publishOwnerMaterialUploadIn(scope, materialId, input),
  );
}

/** Make a reservation a ready row of before the pool: its bytes at `oss_key`, never extracted. */
export async function finalizeOwnerMaterial(
  queryable: Queryable,
  materialId: string,
  bytes: number,
  sha256: string,
): Promise<OwnerMaterialRecord> {
  const result = await queryable.query<RawOwnerMaterialRow>(
    `UPDATE owner_material
        SET bytes = $2, sha256 = $3, status = 'ready',
            extraction = COALESCE(extraction, '{"status":"idle"}'::jsonb)
      WHERE id = $1 AND status = 'uploading' AND deleted_at IS NULL AND bytes >= $2
      RETURNING ${OWNER_MATERIAL_COLUMNS}`,
    [materialId, bytes, sha256],
  );
  if (!result.rows[0]) throw new Error(`material ${materialId} cannot be finalized`);
  return ownerMaterialRowToRecord(result.rows[0]);
}

export async function getOwnerMaterial(
  queryable: Queryable,
  ownerId: string,
  materialId: string,
): Promise<OwnerMaterialRecord | null> {
  return (await getReadyOwnerMaterials(queryable, ownerId, [materialId]))[0] ?? null;
}
