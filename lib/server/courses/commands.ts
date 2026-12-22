/**
 * What an owner does to its courses and folders, one function per command and
 * one transaction per call. Callers check their input's shape and turn the
 * errors into their own responses; ownership, deletion, generation and the
 * host's create hooks are decided inside the transaction.
 *
 * Refusals: `DocumentNotFoundError` for a course that is missing, deleted or
 * another owner's; `FolderNameError` for a folder name or count; and
 * `DocumentWriteRefusedError` (see `ownerWriteErrorResponse`) for a retired
 * owner, a course still being generated and a create the host refuses.
 */
import { randomBytes } from 'node:crypto';

import type { DocumentFolder, DocumentSummary } from '@openmaic/storage';

import type { AppDocumentOutline } from '@/lib/document-store/persistence-types';
import { withOwnerDocuments } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { createFolderForOwner } from '@/lib/server/folder-persistence';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { FolderNameError } from '@/lib/utils/folder-name-validation';

/** Mint a fresh, collision-free course id in the same `stage-` family as the agent tools. */
function createCourseId(): string {
  return `stage-${randomBytes(9).toString('base64url')}`;
}

/** Create an empty course, ready to be planned. */
export async function createCourse(
  principal: OwnerPrincipal,
  input: { name: string; description?: string },
): Promise<DocumentSummary> {
  const now = Date.now();
  const stage = {
    id: createCourseId(),
    name: input.name,
    ...(input.description ? { description: input.description } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const outline: AppDocumentOutline = {
    outlines: [],
    requirement: input.name,
    generationComplete: false,
    createdAt: now,
    updatedAt: now,
  };
  await withOwnerDocuments(principal, (documents) =>
    documents.saveDocument({ stage, scenes: [], outline }),
  );
  return { ...stage, sceneCount: 0 };
}

export function renameCourse(
  principal: OwnerPrincipal,
  courseId: string,
  name: string,
): Promise<void> {
  return withOwnerDocuments(principal, (documents) => documents.renameStage(courseId, { name }));
}

/**
 * File the course in the owner's folder, or in none (`null`). Answers `false`,
 * having changed nothing, when there is no such folder or course to file.
 */
export function moveCourse(
  principal: OwnerPrincipal,
  courseId: string,
  folderId: string | null,
): Promise<boolean> {
  return withOwnerDocuments(principal, (documents) => documents.setStageFolder(courseId, folderId));
}

/** Delete the course for good: its id is never reused, and a run still generating it ends. */
export function deleteCourse(principal: OwnerPrincipal, courseId: string): Promise<void> {
  return withOwnerDocuments(principal, (documents) => documents.deleteDocument(courseId));
}

export function createFolder(principal: OwnerPrincipal, name: string): Promise<DocumentFolder> {
  return withOwnerDocuments(
    principal,
    async (documents) =>
      (await createFolderForOwner(documents, name, { reuseExisting: false })).folder,
  );
}

/** Rename the owner's folder; `null` when there is no such folder. */
export function renameFolder(
  principal: OwnerPrincipal,
  folderId: string,
  name: string,
): Promise<DocumentFolder | null> {
  return withOwnerDocuments(principal, async (documents) => {
    // Excluding itself, same case-insensitive rule as create.
    const clash = (await documents.listFolders()).some(
      (folder) => folder.id !== folderId && folder.name.toLowerCase() === name.toLowerCase(),
    );
    if (clash) throw new FolderNameError('A folder with this name already exists', 'duplicate');
    return documents.renameFolder(folderId, name);
  });
}

/**
 * Delete the owner's folder and unfile its courses; `null` when there is no
 * such folder. `remove` also names the courses it held, for the caller to
 * delete.
 */
export function deleteFolder(
  principal: OwnerPrincipal,
  folderId: string,
  mode: 'ungroup' | 'remove',
): Promise<{ removedStageIds: string[] } | null> {
  return withOwnerDocuments(principal, (documents) => documents.deleteFolder(folderId, mode));
}
