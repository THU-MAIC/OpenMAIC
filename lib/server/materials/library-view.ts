import { libraryExtractionStatus } from '@/lib/persistence/material-extraction-format';
/**
 * What the material library shows outside the agent: the public view of one
 * library material, and the limits and usage the page and the composer show
 * (RFC #1716 §8). Pool pointers, object keys and digests never leave the
 * server.
 */
import {
  extractionReasonCodeOf,
  extractionReasonValuesOf,
  type MaterialExtractionReasonCode,
  type MaterialExtractionReasonValues,
} from '@/lib/types/material-extraction-failure';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import { ownerLibraryUsage } from '@/lib/persistence/material-library';
import { ownerPoolUsage, type PoolUsageCourse } from '@/lib/persistence/pool-usage';
import type { OwnerMaterialEntry } from '@/lib/persistence/session-material-links';
import type { ResolvedMaterial } from '@/lib/server/agent-runtime/material-resolver';
import { publicMaterialView } from '@/lib/server/agent-runtime/session-materials';
import { opensInline } from '@/lib/document/inline-types';
import type { Queryable } from '@openmaic/storage/document/pg';
import { resolveAssetQuotaBytes } from '@/lib/persistence/asset-quota';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';

export interface LibraryMaterialView {
  materialId: string;
  kind: OwnerMaterialEntry['kind'];
  /** The display name, or the uploaded file name until it is renamed. */
  name: string;
  originalName?: string;
  mime?: string;
  bytes: number;
  folderId: string | null;
  /** The folder's name, when the listing knows it. */
  folderName?: string;
  /** Attached to the conversation the listing was asked about, when it was asked. */
  attached?: boolean;
  /** A source's original opens in the tab rather than downloading (the page's label). */
  opensInline?: boolean;
  derivedFrom?: string;
  pageNumber?: number;
  timeMs?: number;
  /** Only stable public reasons leave the server; diagnostic text stays private. */
  extraction?: {
    status: string;
    reasonCode?: MaterialExtractionReasonCode;
    /** Counts the reason's explanation states (`too_many_pages`), never provider text. */
    reasonValues?: MaterialExtractionReasonValues;
    /** The configured service failed, and the parser built into the server read it. */
    parsedLocally?: true;
  };
  createdAt: string;
}

export function libraryMaterialView(
  entry: OwnerMaterialEntry,
  context: { folderNames?: ReadonlyMap<string, string>; attached?: ReadonlySet<string> } = {},
): LibraryMaterialView {
  const status = libraryExtractionStatus(entry.extraction?.status);
  const reasonCode =
    status === 'failed' ? extractionReasonCodeOf(entry.extraction?.reasonCode) : undefined;
  const reasonValues = extractionReasonValuesOf(reasonCode, entry.extraction?.reasonValues);
  const folderName = entry.folderId ? context.folderNames?.get(entry.folderId) : undefined;
  return {
    materialId: entry.id,
    kind: entry.kind,
    name: entry.displayName ?? entry.originalName ?? entry.id,
    ...(entry.originalName ? { originalName: entry.originalName } : {}),
    ...(entry.mime ? { mime: entry.mime } : {}),
    bytes: entry.bytes,
    folderId: entry.folderId,
    ...(folderName ? { folderName } : {}),
    ...(context.attached ? { attached: context.attached.has(entry.id) } : {}),
    ...(entry.derivedFrom ? { derivedFrom: entry.derivedFrom } : {}),
    ...(entry.lineage ?? {}),
    ...(entry.kind === 'source' ? { opensInline: opensInline(entry.mime) } : {}),
    ...(entry.kind === 'source'
      ? {
          extraction: {
            status,
            ...(reasonCode ? { reasonCode } : {}),
            ...(reasonValues ? { reasonValues } : {}),
            ...(status === 'done' && entry.extractionResult?.fallback
              ? { parsedLocally: true as const }
              : {}),
          },
        }
      : {}),
    createdAt: new Date(entry.createdAt).toISOString(),
  };
}

/**
 * The public view of one material a conversation reaches, for the session
 * material routes: a session row as it always was, an owner material as the
 * library shows it.
 */
export function sessionScopeMaterialView(material: ResolvedMaterial): Record<string, unknown> {
  if (material.origin !== 'session') return { ...libraryMaterialView(material.entry) };
  const view = publicMaterialView(material.record);
  // Keep legacy HTTP metadata without diagnostics, whatever the status: a
  // retryable failure goes back to pending with its error. Model tools are unchanged.
  const extraction = { ...material.record.extraction };
  delete extraction.error;
  return { ...view, extraction };
}

export interface LibraryLimits {
  /** Largest document or image upload, in bytes. */
  documentMaxBytes: number;
  /** Largest audio or video upload, in bytes. */
  mediaMaxBytes: number;
  /** Most active sources, and their most bytes in total. */
  maxCount: number;
  maxTotalBytes: number;
  usedCount: number;
  usedBytes: number;
  /** The owner's pool quota, or `null` when the deployment has none. */
  assetQuotaBytes: number | null;
  assetUsedBytes: number;
}

/** The limits upload admission applies to the owner, and what the owner uses of them. */
export async function libraryLimits(queryable: Queryable, ownerId: string): Promise<LibraryLimits> {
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

export interface LibraryStorageView {
  /** The owner's pool quota, or `null` when the deployment has none. */
  quotaBytes: number | null;
  usedBytes: number;
  /** Largest first. */
  courses: PoolUsageCourse[];
  materials: { count: number; bytes: number };
  otherBytes: number;
}

/**
 * What holds the owner's share of the asset pool. Read when the storage panel
 * opens, not on every listing: the breakdown joins more than the total does.
 */
export async function libraryStorage(
  queryable: Queryable,
  ownerId: string,
): Promise<LibraryStorageView> {
  return {
    quotaBytes: resolveAssetQuotaBytes() ?? null,
    ...(await ownerPoolUsage(queryable, ownerId, assetPrincipalForOwner(ownerId).key)),
  };
}
