/**
 * The course and folder commands of the Runtime contract, each applied once per
 * idempotency key. The key's record and the change share one transaction
 * (`lib/persistence/runtime-commands.ts`), so every refusal throws, and gives
 * the key back:
 *
 * - `CommandKeyReusedError`: the key was accepted for another command.
 * - `DocumentNotFoundError`: no such course of the owner's, whether it is
 *   missing, deleted, another owner's or only listed to it by the host.
 * - {@link FolderNotFoundError}, `FolderNameError`, `DocumentWriteRefusedError`.
 */
import { isQueryableSegment } from '@/lib/persistence/document-access';
import { readResourceRevisions } from '@/lib/persistence/resource-revisions';
import { acceptCommandIn, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import type { OwnerTransaction } from '@/lib/persistence/owner-transaction';
import {
  withOwnerDocuments,
  type OwnerScopedDocumentStore,
} from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { AppDocument } from '@/lib/document-store/persistence-types';
import { FolderNameError, validateFolderName } from '@/lib/utils/folder-name-validation';

import { authorizeCourseWriteIn } from './access';
import { createCourseIn, createFolderIn, renameFolderIn, type NewCourse } from './commands';

/** The owner has no such folder. */
export class FolderNotFoundError extends Error {
  constructor() {
    super('No such folder');
    this.name = 'FolderNotFoundError';
  }
}

type Apply = (
  documents: OwnerScopedDocumentStore,
  tx: OwnerTransaction,
) => Promise<{ id: string; seq: number }>;

function once(
  principal: OwnerPrincipal,
  command: Parameters<typeof acceptCommandIn>[1],
  apply: Apply,
): Promise<AcceptedCommand> {
  return withOwnerDocuments(principal, (documents, tx) =>
    acceptCommandIn(tx, command, () => apply(documents, tx)),
  );
}

/** The course and the revision this transaction's write gave it. */
async function courseReceipt({ db }: OwnerTransaction, id: string) {
  const { rows } = await db.query<{ rev: string }>(
    'SELECT rev FROM document_stage_revision WHERE stage_id = $1',
    [id],
  );
  return { id, seq: Number(rows[0]?.rev ?? 0) };
}

async function folderReceipt({ db, actor }: OwnerTransaction, id: string) {
  return { id, seq: (await readResourceRevisions(db, actor.ownerId, 'folder')).get(id) ?? 0 };
}

export function createCourseOnce(
  principal: OwnerPrincipal,
  key: string,
  course: NewCourse,
): Promise<AcceptedCommand> {
  const command = { type: 'course', action: 'create', key, request: course };
  return once(principal, command, async (documents, tx) =>
    courseReceipt(tx, (await createCourseIn(documents, course)).id),
  );
}

/** Create the course `document` holds, under its own id. */
export function createCourseWithIdOnce(
  principal: OwnerPrincipal,
  key: string,
  document: AppDocument,
  request: unknown,
): Promise<AcceptedCommand> {
  const { id } = document.stage;
  const command = { type: 'course', action: 'add', target: id, key, request };
  return once(principal, command, async (documents, tx) => {
    await documents.createDocument(document);
    return courseReceipt(tx, id);
  });
}

export function renameCourseOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
  name: string,
): Promise<AcceptedCommand> {
  const command = { type: 'course', action: 'rename', target: id, key, request: { name } };
  return once(principal, command, async (documents, tx) => {
    await authorizeCourseWriteIn(tx, id);
    await documents.renameStage(id, { name });
    return courseReceipt(tx, id);
  });
}

export function moveCourseOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
  folderId: string | null,
): Promise<AcceptedCommand> {
  const command = { type: 'course', action: 'move', target: id, key, request: { folderId } };
  return once(principal, command, async (documents, tx) => {
    await authorizeCourseWriteIn(tx, id);
    // Held until the commit, so the folder cannot go while the course is filed in it.
    if (folderId !== null) await lockFolderIn(tx, folderId, 'SHARE');
    await documents.setStageFolder(id, folderId);
    return courseReceipt(tx, id);
  });
}

export function deleteCourseOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(
    principal,
    { type: 'course', action: 'delete', target: id, key },
    async (documents, tx) => {
      await authorizeCourseWriteIn(tx, id);
      await documents.deleteDocument(id);
      return courseReceipt(tx, id);
    },
  );
}

/** The name as it is stored, or the refusal of one that is empty or too wide. */
function folderName(name: string): string {
  const check = validateFolderName(name);
  if (!check.ok) {
    throw new FolderNameError(
      check.kind === 'empty' ? 'The folder name is empty' : 'The folder name is too long',
      check.kind,
    );
  }
  return name.trim();
}

/** Lock the owner's folder row, or refuse a folder the owner does not have. */
async function lockFolderIn(tx: OwnerTransaction, id: string, lock: 'SHARE' | 'UPDATE') {
  if (!isQueryableSegment(id)) throw new FolderNotFoundError();
  const { rows } = await tx.db.query(
    `SELECT id FROM document_folders WHERE owner_id = $1 AND id = $2 FOR ${lock}`,
    [tx.actor.ownerId, id],
  );
  if (rows.length === 0) throw new FolderNotFoundError();
}

export async function createFolderOnce(
  principal: OwnerPrincipal,
  key: string,
  rawName: string,
): Promise<AcceptedCommand> {
  const name = folderName(rawName);
  const command = { type: 'folder', action: 'create', key, request: { name } };
  return once(principal, command, async (documents, tx) =>
    folderReceipt(tx, (await createFolderIn(documents, name)).id),
  );
}

export async function renameFolderOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
  rawName: string,
): Promise<AcceptedCommand> {
  const name = folderName(rawName);
  const command = { type: 'folder', action: 'rename', target: id, key, request: { name } };
  return once(principal, command, async (documents, tx) => {
    await lockFolderIn(tx, id, 'UPDATE');
    await renameFolderIn(documents, id, name);
    return folderReceipt(tx, id);
  });
}

/** Delete the folder; its courses stay, in no folder. */
export function deleteFolderOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(
    principal,
    { type: 'folder', action: 'delete', target: id, key },
    async (documents, tx) => {
      // Before its courses are unfiled: a move into it either came first, and
      // is unfiled with the rest, or finds the folder gone.
      await lockFolderIn(tx, id, 'UPDATE');
      await documents.deleteFolder(id, 'ungroup');
      return folderReceipt(tx, id);
    },
  );
}
