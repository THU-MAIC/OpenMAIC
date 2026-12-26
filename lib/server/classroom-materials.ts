import { extractionFinished } from '@/lib/persistence/material-extraction-format';
/**
 * Uploaded materials for a generation run (`POST /api/generation-runs`,
 * `POST /api/generate-classroom`).
 *
 * A caller uploads each file to the owner's knowledge base and passes the
 * returned ids as `materialIds`; any source of it can be used, wherever it was
 * uploaded. The route
 * checks the selection up front ({@link resolveClassroomMaterials}); the run's
 * material-analysis step checks it again, then extracts and bundles the
 * uploads in the order given, as classic browser generation bundles several
 * course documents.
 */
import {
  MAX_DOCUMENT_BUNDLE_FILES,
  MAX_DOCUMENT_BUNDLE_TOTAL_SIZE_BYTES,
} from '@/lib/document/bundle';
import {
  getReadyOwnerMaterials,
  type OwnerMaterialRecord,
} from '@/lib/persistence/owner-materials';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { resolveExtractableMimeTypes } from '@/lib/server/material-extraction/availability';

/**
 * The attachment count is configurable; the independent byte cap and shared
 * prompt budget still apply to all course materials together.
 */
export const MAX_CLASSROOM_MATERIALS = (() => {
  const raw = process.env.OPENMAIC_MAX_CLASSROOM_MATERIALS?.trim();
  if (!raw) return MAX_DOCUMENT_BUNDLE_FILES;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('OPENMAIC_MAX_CLASSROOM_MATERIALS must be a positive integer');
  }
  return value;
})();
export const MAX_CLASSROOM_MATERIAL_TOTAL_BYTES = MAX_DOCUMENT_BUNDLE_TOTAL_SIZE_BYTES;

/** A `materialIds` selection that cannot be generated from; the message is caller-facing. */
export class ClassroomMaterialsRejectedError extends Error {
  override readonly name: string = 'ClassroomMaterialsRejectedError';
}

/**
 * One or more requested materials do not resolve to a ready upload of the
 * request owner. Missing, foreign, unfinished and deleted ids are deliberately
 * indistinguishable (no existence oracle).
 */
export class ClassroomMaterialsUnavailableError extends ClassroomMaterialsRejectedError {
  override readonly name = 'ClassroomMaterialsUnavailableError';

  constructor() {
    super('One or more materials are unavailable');
  }
}

/**
 * Resolve the owner's ready uploads for `materialIds`, in the given order, and
 * check that this server can generate from them: every id resolves for the
 * owner, every material is extracted or its type has an extractor available
 * here, and the total
 * size stays within the bundle cap. The route runs this at submit time so a
 * run never fails late for these reasons; the run runs it again because the
 * configuration or the library may change in between.
 */
export async function resolveClassroomMaterials(
  ownerId: string,
  materialIds: readonly string[],
  /** False for a request's own owner, which must not follow a claim. */
  { forward = true }: { forward?: boolean } = {},
): Promise<OwnerMaterialRecord[]> {
  if (materialIds.length === 0) return [];
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const found = await getReadyOwnerMaterials(pool, ownerId, materialIds);
  const byId = new Map(found.map((record) => [record.id, record]));
  const records = materialIds.map((id) => {
    const record = byId.get(id);
    if (!record || record.kind !== 'source') throw new ClassroomMaterialsUnavailableError();
    return record;
  });

  const waiting = records.filter((record) => !extractionFinished(record));
  const extractable = waiting.length
    ? await resolveExtractableMimeTypes({ ownerId, forward })
    : new Set<string>();
  if (waiting.some((record) => !record.mime || !extractable.has(record.mime.toLowerCase()))) {
    throw new ClassroomMaterialsRejectedError(
      'One or more materials have a type this server cannot extract; see GET /api/generate-classroom/capabilities',
    );
  }
  const totalBytes = records.reduce((sum, record) => sum + record.bytes, 0);
  if (totalBytes > MAX_CLASSROOM_MATERIAL_TOTAL_BYTES) {
    throw new ClassroomMaterialsRejectedError(
      `Materials exceed the ${MAX_CLASSROOM_MATERIAL_TOTAL_BYTES}-byte total for one classroom`,
    );
  }
  return records;
}
