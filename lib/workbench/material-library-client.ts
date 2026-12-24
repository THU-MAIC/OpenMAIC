/**
 * The material library as the browser calls it (RFC #1716 §5, §8): the
 * `materials` and `material-folders` of the Runtime contract, which the web
 * server forwards under `/api/v1`. Pure apart from `fetch`, so the rules are
 * testable without a DOM. Uploading is `./material-upload.ts`.
 *
 * Each call of a command is one intent of the user (see `sendCommand`). A
 * refusal is the SDK's `RuntimeApiError`, with the `status` and `code` of the
 * answer.
 */
import {
  createRuntimeClient,
  operationUrl,
  RuntimeApiError,
  type MaterialFolder,
  type MaterialLimits,
  type MaterialListItem,
  type MaterialProcessing,
} from '@/runtime/contract/generated/sdk';
import { opensInline } from '@/lib/document/inline-types';
import { sendCommand } from '@/lib/utils/runtime-command';
import {
  extractionReasonCodeOf,
  extractionReasonValuesOf,
  type MaterialExtractionReasonCode,
  type MaterialExtractionReasonValues,
} from '@/lib/types/material-extraction-failure';
import type { WorkbenchMaterial } from '@/lib/workbench/session-store';

/** How many materials one listing request asks for: the contract's ceiling. */
export const MATERIAL_LIBRARY_PAGE_SIZE = 100;

/** The longest text the contract searches for. */
const QUERY_MAX_LENGTH = 200;

// No token: the web server resolves the owner from the page's own identity.
const runtime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (url, init) => fetch(url, { ...init, cache: 'no-store' }),
});

/** The longest display name a source may have (`MATERIAL_NAME_MAX_LENGTH` server-side). */
export const MATERIAL_NAME_MAX_LENGTH = 255;

export type MaterialExtractionStatus = MaterialProcessing;

/** The RFC #1716 §1 label for a source's extraction state. */
export function extractionLabelKey(
  status: MaterialExtractionStatus,
  reasonCode?: MaterialExtractionReasonCode,
): string {
  if (status === 'failed' && reasonCode)
    return `workspace.knowledgeBase.failure.${reasonCode}.label`;
  switch (status) {
    case 'pending':
    case 'running':
      return 'workspace.knowledgeBase.status.parsing';
    case 'done':
      return 'workspace.knowledgeBase.status.searchable';
    case 'failed':
      return 'workspace.knowledgeBase.status.failed';
    default:
      return 'workspace.knowledgeBase.status.stored';
  }
}

/** One material of the library, as the pages show it. */
export interface LibraryMaterial {
  readonly materialId: string;
  readonly name: string;
  readonly originalName?: string;
  readonly mime?: string;
  readonly bytes: number;
  readonly folderId: string | null;
  /** The original opens in the tab; otherwise it downloads. */
  readonly opensInline: boolean;
  readonly extraction: {
    readonly status: MaterialExtractionStatus;
    readonly reasonCode?: MaterialExtractionReasonCode;
    readonly reasonValues?: MaterialExtractionReasonValues;
    /** Read by the server's own parser because the configured service failed. */
    readonly parsedLocally?: true;
  };
  /** Milliseconds since 1970; absent on a row of an upload the list does not hold yet. */
  readonly createdAt?: number;
}

/** One folder of the library. */
export interface LibraryFolder {
  readonly id: string;
  readonly name: string;
  /** Ready sources filed in it (what the listing shows), not a deletion check. */
  readonly materialCount: number;
  /** Last renamed or created, epoch milliseconds. */
  readonly updatedAt: number;
}

/** The limits upload admission applies, and the owner's usage of them (§8). */
export type LibraryLimits = MaterialLimits;

/** Which sources the page shows. Unfiled is the absence of a folder, not a row. */
export type LibraryScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'unfiled' }
  | { readonly kind: 'folder'; readonly folderId: string };

export interface LibraryPage {
  readonly materials: readonly LibraryMaterial[];
  readonly limits: LibraryLimits;
  /** The cursor for the next page; absent on the last one. */
  readonly nextCursor?: string;
}

/**
 * The i18n key that says why an organizing write was refused: the library's
 * own code when it has one, otherwise what the status means.
 */
export function materialLibraryWriteErrorKey(error: unknown): string {
  if (error instanceof RuntimeApiError) {
    switch (error.code) {
      case 'FOLDER_NAME_DUPLICATE':
        return 'workspace.knowledgeBase.error.nameTaken';
      case 'INVALID_NAME':
        return 'workspace.knowledgeBase.error.invalidName';
      case 'FOLDER_NAME_EMPTY':
        return 'workspace.knowledgeBase.error.folderNameEmpty';
      case 'FOLDER_NAME_TOO_LONG':
        return 'workspace.knowledgeBase.error.folderNameTooLong';
      case 'FOLDER_LIMIT_REACHED':
        return 'workspace.knowledgeBase.error.folderLimit';
    }
    if (error.status === 404) return 'workspace.knowledgeBase.error.gone';
    if (error.status === 503) return 'workspace.knowledgeBase.error.busy';
    if (error.status === 401 || error.status === 403) {
      return 'workspace.knowledgeBase.error.identity';
    }
  }
  return 'workspace.knowledgeBase.error.save';
}

/** The i18n key that says why a library read failed. */
export function materialLibraryErrorKey(error: unknown): string {
  if (error instanceof RuntimeApiError) {
    if (error.status === 503) return 'workspace.knowledgeBase.error.busy';
    if (error.status === 401 || error.status === 403) {
      return 'workspace.knowledgeBase.error.identity';
    }
  }
  return 'workspace.knowledgeBase.error.load';
}

/** Where one source's extraction stands, as a composer pill follows it. */
export interface MaterialExtractionState {
  readonly status: MaterialExtractionStatus;
  readonly reasonCode?: MaterialExtractionReasonCode;
  readonly reasonValues?: MaterialExtractionReasonValues;
}

function extractionOf({ processing, failure }: MaterialListItem): MaterialExtractionState {
  const reasonCode = extractionReasonCodeOf(failure?.reasonCode);
  const reasonValues = extractionReasonValuesOf(reasonCode, failure?.reasonValues);
  return {
    status: processing,
    ...(reasonCode ? { reasonCode } : {}),
    ...(reasonValues ? { reasonValues } : {}),
  };
}

function materialOf(item: MaterialListItem): LibraryMaterial {
  return {
    materialId: item.id,
    name: item.name,
    ...(item.originalName ? { originalName: item.originalName } : {}),
    mime: item.mimeType,
    bytes: item.bytes,
    folderId: item.folderId,
    opensInline: opensInline(item.mimeType),
    extraction: {
      ...extractionOf(item),
      ...(item.parsedLocally ? { parsedLocally: true as const } : {}),
    },
    createdAt: item.createdAt,
  };
}

/** One page of the scope's sources, newest first. */
export async function fetchMaterialLibraryPage(input: {
  readonly scope: LibraryScope;
  readonly query: string;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}): Promise<LibraryPage> {
  const { scope, cursor, signal } = input;
  // A name may be longer than what the contract searches for; its beginning finds it.
  const query = Array.from(input.query.trim()).slice(0, QUERY_MAX_LENGTH).join('');
  const page = await runtime.listMaterials(
    {
      limit: MATERIAL_LIBRARY_PAGE_SIZE,
      ...(scope.kind === 'unfiled' ? { folderId: 'unfiled' } : {}),
      ...(scope.kind === 'folder' ? { folderId: scope.folderId } : {}),
      ...(query ? { query } : {}),
      ...(cursor ? { cursor } : {}),
    },
    { signal },
  );
  return { ...page, materials: page.materials.map(materialOf) };
}

/**
 * One course of the storage panel: what it holds in the asset pool. A course
 * that holds nothing is not listed.
 */
export interface LibraryStorageCourse {
  readonly courseId: string;
  readonly name: string;
  readonly bytes: number;
  readonly mediaCount: number;
}

/** What holds the owner's share of the asset pool, as `GET /api/materials/storage` returns it. */
export interface LibraryStorage {
  /** `null`: the deployment has no pool quota. */
  readonly quotaBytes: number | null;
  readonly usedBytes: number;
  /** Largest first. An asset two courses share is part of each course's bytes. */
  readonly courses: readonly LibraryStorageCourse[];
  /** Pool bytes held by the owner's materials: originals and what they were parsed into. */
  readonly materials: { readonly count: number; readonly bytes: number };
  /** Live bytes that no course and no material of the owner holds. */
  readonly otherBytes: number;
}

/** The owner's pool usage, split by what holds it. Read when the storage panel opens. */
export async function fetchLibraryStorage(signal?: AbortSignal): Promise<LibraryStorage> {
  const response = await fetch('/api/materials/storage', { cache: 'no-store', signal });
  // The panel says that the usage could not be read, whatever the reason was.
  if (!response.ok) throw new Error(`GET /api/materials/storage answered ${response.status}`);
  return (await response.json()) as LibraryStorage;
}

/** The owner's folders by name, each with its ready-source count. */
export async function fetchMaterialLibraryFolders(
  signal?: AbortSignal,
): Promise<readonly LibraryFolder[]> {
  const { folders } = await runtime.listMaterialFolders({}, { signal });
  return folders.map(({ id, name, materialCount, updatedAt }: MaterialFolder) => ({
    id,
    name,
    materialCount,
    updatedAt,
  }));
}

/** What matches `query` in the whole library, newest first, with the name of its folder. */
export async function searchMaterialLibrary(
  query: string,
  signal?: AbortSignal,
): Promise<(LibraryMaterial & { readonly folderName?: string })[]> {
  const [{ materials }, folders] = await Promise.all([
    fetchMaterialLibraryPage({ scope: { kind: 'all' }, query, signal }),
    fetchMaterialLibraryFolders(signal),
  ]);
  const names = new Map<string | null, string>(folders.map(({ id, name }) => [id, name]));
  return materials.map((material) => ({ ...material, folderName: names.get(material.folderId) }));
}

/** Where the browser reads the original of a material. */
export const materialContentUrl = (id: string): string =>
  operationUrl('/api', 'getMaterialContent', { id });

/** A source as a composer stages it: the same shape a finished upload or an `@` pick stages. */
export function stagedMaterialOfView(material: LibraryMaterial): WorkbenchMaterial {
  return {
    materialId: material.materialId,
    name: material.name,
    bytes: material.bytes,
    ...(material.mime ? { mimeType: material.mime } : {}),
    extractionStatus: material.extraction.status,
  };
}

/** Pages joined in order, a material listed twice kept at its first place. */
export function joinLibraryPages(
  pages: readonly (readonly LibraryMaterial[])[],
): readonly LibraryMaterial[] {
  const seen = new Set<string>();
  const joined: LibraryMaterial[] = [];
  for (const page of pages) {
    for (const material of page) {
      if (seen.has(material.materialId)) continue;
      seen.add(material.materialId);
      joined.push(material);
    }
  }
  return joined;
}

/** A byte count for people: B, KB, MB or GB with at most one decimal. */
export function formatMaterialBytes(bytes: number, locale: string): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  let number: string;
  try {
    number = new Intl.NumberFormat(locale, {
      maximumFractionDigits: unit === 0 ? 0 : 1,
    }).format(value);
  } catch {
    number = unit === 0 ? String(Math.round(value)) : value.toFixed(1);
  }
  return `${number} ${units[unit]}`;
}

/** One of the owner's sources' extraction, read again; `null` once the source is gone. */
export async function fetchMaterialExtractionState(
  materialId: string,
  signal?: AbortSignal,
): Promise<MaterialExtractionState | null> {
  try {
    return extractionOf(await runtime.getMaterialSnapshot({ id: materialId }, { signal }));
  } catch (error) {
    if (error instanceof RuntimeApiError && error.status === 404) return null;
    throw error;
  }
}

/** Process a source, or try again after a failure. One being processed already is left to it. */
export async function parseLibraryMaterial(materialId: string): Promise<void> {
  try {
    await sendCommand('process-material', (idempotencyKey) =>
      runtime.processMaterial({ id: materialId, idempotencyKey }),
    );
  } catch (error) {
    if (!(error instanceof RuntimeApiError && error.code === 'ALREADY_PROCESSING')) throw error;
  }
}

/** Rename a source's display name; its uploaded file name stays. */
export async function renameLibraryMaterial(materialId: string, name: string): Promise<void> {
  await sendCommand('rename-material', (idempotencyKey) =>
    runtime.renameMaterial({ id: materialId, idempotencyKey, body: { name } }),
  );
}

/** Move a source into a folder, or into Unfiled with `null`. */
export async function moveLibraryMaterial(
  materialId: string,
  folderId: string | null,
): Promise<void> {
  await sendCommand('move-material', (idempotencyKey) =>
    runtime.moveMaterial({ id: materialId, idempotencyKey, body: { folderId } }),
  );
}

/**
 * Delete a source and its derivatives. How a 404 after a failed attempt is
 * read is `deleteOutcomeOf`'s (MaterialLibraryDialogs).
 */
export async function deleteLibraryMaterial(materialId: string): Promise<void> {
  await sendCommand('delete-material', (idempotencyKey) =>
    runtime.deleteMaterial({ id: materialId, idempotencyKey }),
  );
}

/** Create a folder; answers its id. */
export async function createLibraryFolder(name: string): Promise<string> {
  const receipt = await sendCommand('create-material-folder', (idempotencyKey) =>
    runtime.createMaterialFolder({ idempotencyKey, body: { name } }),
  );
  return receipt.resource.id;
}

/** Rename a folder. */
export async function renameLibraryFolder(folderId: string, name: string): Promise<void> {
  await sendCommand('rename-material-folder', (idempotencyKey) =>
    runtime.renameMaterialFolder({ id: folderId, idempotencyKey, body: { name } }),
  );
}

/** Delete a folder, moving its contents to the top level in the same transaction. */
export async function deleteLibraryFolder(folderId: string): Promise<void> {
  await sendCommand('delete-material-folder', (idempotencyKey) =>
    runtime.deleteMaterialFolder({ id: folderId, idempotencyKey }),
  );
}
