/** What a client reads of the owner's materials and of the folders they are filed in. */
import type { Queryable } from '@openmaic/storage/document/pg';

import type {
  MaterialFolder,
  MaterialList,
  MaterialListItem,
  MaterialSnapshot,
} from '@/runtime/contract';
import {
  libraryExtractionStatus,
  isHostExtractionCode,
  publicExtractionFailure,
} from '@/lib/persistence/material-extraction-format';
import { resolveAssetQuotaBytes } from '@/lib/persistence/asset-quota';
import { listMaterialFolders, ownerLibraryUsage } from '@/lib/persistence/material-library';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import {
  MATERIAL_FOLDER_RESOURCE,
  readResourceRevisions,
} from '@/lib/persistence/resource-revisions';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  getOwnerMaterialTree,
  listOwnerLibrary,
  type OwnerMaterialEntry,
} from '@/lib/persistence/session-material-links';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import { MATERIAL_PART_BYTES } from '@/runtime/contract/schema/materials';

import { uploadExpiresAt, uploadParts } from './uploads';

const database = async () =>
  (await getServerPersistenceProvider(process.env.DATABASE_URL ?? '')).pool;

const UNKNOWN_TYPE = 'application/octet-stream';

function itemOf(source: OwnerMaterialEntry): MaterialListItem {
  const processing = libraryExtractionStatus(source.extraction?.status);
  const item = {
    id: source.id,
    seq: source.rev,
    name: source.displayName ?? source.originalName ?? source.id,
    originalName: source.originalName,
    mimeType: source.mime ?? UNKNOWN_TYPE,
    bytes: source.bytes,
    folderId: source.folderId,
    createdAt: source.createdAt,
    processing,
  };
  const result = source.extractionResult;
  if (processing === 'done' && result) {
    const { pages } = result.stats;
    return {
      ...item,
      ...(result.fallback ? { parsedLocally: true as const } : {}),
      textChars: result.text.chars,
      ...(typeof pages === 'number' && pages > 0 ? { pageCount: pages } : {}),
    };
  }
  if (processing !== 'failed') return item;
  const { reasonCode, reasonValues, errorCode, error } = publicExtractionFailure(
    source.extraction!,
  );
  return {
    ...item,
    failure: {
      ...(reasonCode ? { reasonCode } : {}),
      ...(reasonValues ? { reasonValues: { ...reasonValues } } : {}),
      ...(isHostExtractionCode(errorCode) ? { errorCode } : {}),
      message: error,
    },
  };
}

/** The limits upload admission applies to the owner, and what the owner uses of them. */
async function libraryLimits(
  queryable: Queryable,
  ownerId: string,
): Promise<MaterialList['limits']> {
  const usage = await ownerLibraryUsage(queryable, ownerId, assetPrincipalForOwner(ownerId).key);
  return {
    documentMaxBytes: Math.min(
      agentRuntimeConfig.maxDocumentBytes,
      agentRuntimeConfig.maxUploadBytes,
    ),
    mediaMaxBytes: agentRuntimeConfig.maxUploadBytes,
    maxCount: agentRuntimeConfig.maxMaterialsPerOwner,
    maxTotalBytes: agentRuntimeConfig.maxMaterialBytesPerOwner,
    usedCount: usage.usedCount,
    usedBytes: usage.usedBytes,
    assetQuotaBytes: resolveAssetQuotaBytes() ?? null,
    assetUsedBytes: usage.assetUsedBytes,
  };
}

/** A page of the owner's complete sources, newest first; `cursor` is the last id of the one before. */
export async function listMaterials(
  ownerId: string,
  page: { limit: number; cursor?: string; folderId?: string | null; query?: string },
): Promise<MaterialList> {
  const pool = await database();
  const [found, limits] = await Promise.all([
    // One more than asked for says whether another page follows.
    listOwnerLibrary(pool, ownerId, {
      sourcesOnly: true,
      limit: page.limit + 1,
      before: page.cursor,
      folderId: page.folderId,
      query: page.query,
    }),
    libraryLimits(pool, ownerId),
  ]);
  const materials = found.slice(0, page.limit).map(itemOf);
  return {
    materials,
    limits,
    ...(found.length > page.limit ? { nextCursor: materials.at(-1)!.id } : {}),
  };
}

/** One of the owner's materials, or an upload in progress; `null` when there is no such source. */
export async function readMaterialSnapshot(
  ownerId: string,
  id: string,
): Promise<MaterialSnapshot | null> {
  const tree = await getOwnerMaterialTree(await database(), ownerId, id);
  if (!tree) return null;
  const { source, derivatives, upload } = tree;
  const expiresAt = uploadExpiresAt(source.createdAt);
  if (source.status === 'uploading' && (!upload || Date.now() >= expiresAt)) return null;
  return {
    ...itemOf(source),
    images: derivatives.map((image) => ({
      id: image.id,
      mimeType: image.mime ?? UNKNOWN_TYPE,
      bytes: image.bytes,
      ...image.lineage,
    })),
    ...(upload
      ? { upload: { partBytes: MATERIAL_PART_BYTES, expiresAt, parts: uploadParts(upload) } }
      : {}),
  };
}

export async function readMaterialFolders(ownerId: string): Promise<MaterialFolder[]> {
  const pool = await database();
  // The numbers first: a folder renamed in between is newer than its number
  // says, so a client that follows the numbers still reads it again.
  const seqs = await readResourceRevisions(pool, ownerId, MATERIAL_FOLDER_RESOURCE);
  const folders = await listMaterialFolders(pool, ownerId);
  return folders.map((folder) => ({ ...folder, seq: seqs.get(folder.id) ?? 0 }));
}
