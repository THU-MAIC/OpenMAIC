/**
 * The writes of the Runtime's course and folder commands
 * (`./keyed-commands.ts`) that are more than one call of the owner's document
 * store. Each runs in the caller's transaction, where ownership and the host's
 * create hooks are decided.
 *
 * Refusals: `FolderNameError` for a folder name or count, and
 * `DocumentWriteRefusedError` for a retired owner and a create the host refuses.
 */
import { randomBytes } from 'node:crypto';

import type { DocumentFolder, DocumentSummary } from '@openmaic/storage';

import type { AppDocumentOutline } from '@/lib/document-store/persistence-types';
import type { OwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { createFolderForOwner } from '@/lib/server/folder-persistence';
import { FolderNameError } from '@/lib/utils/folder-name-validation';

/** Mint a fresh, collision-free course id in the same `stage-` family as the agent tools. */
function createCourseId(): string {
  return `stage-${randomBytes(9).toString('base64url')}`;
}

export interface NewCourse {
  name: string;
  description?: string;
}

/** Create an empty course, ready to be planned. */
export async function createCourseIn(
  documents: OwnerScopedDocumentStore,
  input: NewCourse,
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
  await documents.saveDocument({ stage, scenes: [], outline });
  return { ...stage, sceneCount: 0 };
}

export async function createFolderIn(
  documents: OwnerScopedDocumentStore,
  name: string,
): Promise<DocumentFolder> {
  return (await createFolderForOwner(documents, name, { reuseExisting: false })).folder;
}

/** Rename the owner's folder; `null` when there is no such folder. */
export async function renameFolderIn(
  documents: OwnerScopedDocumentStore,
  folderId: string,
  name: string,
): Promise<DocumentFolder | null> {
  // Excluding itself, same case-insensitive rule as create.
  const clash = (await documents.listFolders()).some(
    (folder) => folder.id !== folderId && folder.name.toLowerCase() === name.toLowerCase(),
  );
  if (clash) throw new FolderNameError('A folder with this name already exists', 'duplicate');
  return documents.renameFolder(folderId, name);
}
