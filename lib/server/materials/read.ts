/** What a client reads of one material, with the number its next change will exceed. */
import {
  libraryExtractionStatus,
  publicExtractionFailure,
} from '@/lib/persistence/material-extraction-format';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { getOwnerMaterialTree } from '@/lib/persistence/session-material-links';

import { MATERIAL_PART_BYTES, uploadExpiresAt, uploadParts, type MaterialPart } from './uploads';

export interface MaterialImage {
  readonly id: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly pageNumber?: number;
  readonly timeMs?: number;
}

export interface MaterialSnapshot {
  readonly id: string;
  readonly seq: number;
  /** The display name, or the file's name until it is renamed. */
  readonly name: string;
  readonly originalName: string | null;
  readonly mimeType: string;
  readonly bytes: number;
  readonly folderId: string | null;
  readonly createdAt: number;
  readonly processing: 'idle' | 'pending' | 'running' | 'done' | 'failed';
  /** Why processing failed. */
  readonly failure?: ReturnType<typeof publicExtractionFailure>;
  /** The images found in the material. */
  readonly images: readonly MaterialImage[];
  /** Only while the file is being sent. */
  readonly upload?: {
    readonly partBytes: number;
    readonly expiresAt: number;
    readonly parts: readonly MaterialPart[];
  };
}

/** One of the owner's materials, or an upload in progress; `null` when there is no such source. */
export async function readMaterialSnapshot(
  ownerId: string,
  id: string,
): Promise<MaterialSnapshot | null> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const tree = await getOwnerMaterialTree(pool, ownerId, id);
  if (!tree) return null;
  const { source, derivatives, rev, upload } = tree;
  const expiresAt = uploadExpiresAt(source.createdAt);
  if (source.status === 'uploading' && (!upload || Date.now() >= expiresAt)) return null;
  const processing = libraryExtractionStatus(source.extraction?.status);
  return {
    id,
    seq: rev,
    name: source.displayName ?? source.originalName ?? id,
    originalName: source.originalName,
    mimeType: source.mime ?? 'application/octet-stream',
    bytes: source.bytes,
    folderId: source.folderId,
    createdAt: source.createdAt,
    processing,
    ...(processing === 'failed' ? { failure: publicExtractionFailure(source.extraction!) } : {}),
    images: derivatives.map((image) => ({
      id: image.id,
      mimeType: image.mime ?? 'application/octet-stream',
      bytes: image.bytes,
      ...image.lineage,
    })),
    ...(upload
      ? { upload: { partBytes: MATERIAL_PART_BYTES, expiresAt, parts: uploadParts(upload) } }
      : {}),
  };
}
