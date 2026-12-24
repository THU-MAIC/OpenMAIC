/**
 * The `folders` resource: the owner's course folders. Another owner's folder
 * answers the same 404 as an unknown one.
 */
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import {
  createFolderOnce,
  deleteFolderOnce,
  FolderNotFoundError,
  renameFolderOnce,
} from '@/lib/server/courses/keyed-commands';
import { listOwnFolders } from '@/lib/server/courses/read';
import { FolderNameError } from '@/lib/utils/folder-name-validation';

import { notFound, ownerCommand, unstorable } from './owner-command';

const NAME_REFUSALS = {
  empty: [400, 'FOLDER_NAME_EMPTY'],
  tooLong: [400, 'FOLDER_NAME_TOO_LONG'],
  duplicate: [409, 'FOLDER_NAME_DUPLICATE'],
  limit: [409, 'FOLDER_LIMIT_REACHED'],
} as const satisfies Record<FolderNameError['kind'], readonly [number, string]>;

/** The refusal of a folder's name; the material folders have the same rules. */
export function folderNameRefusal(error: unknown): ErrorResult | undefined {
  if (!(error instanceof FolderNameError)) return undefined;
  const [status, code] = NAME_REFUSALS[error.kind];
  return refuse(status, code, error.message);
}

const folderRefusal = (error: unknown) =>
  error instanceof FolderNotFoundError ? notFound() : folderNameRefusal(error);

const folderCommand = (idempotencyKey: string, apply: () => Promise<AcceptedCommand>) =>
  ownerCommand('folder', idempotencyKey, apply, folderRefusal);

export const listFolders: OperationHandler<'listFolders'> = async ({ caller }) =>
  json(200, { folders: await listOwnFolders(caller.principal) });

export const createFolder: OperationHandler<'createFolder'> = async ({
  caller,
  idempotencyKey,
  body,
}) =>
  unstorable(body.name) ??
  folderCommand(idempotencyKey, () =>
    createFolderOnce(caller.principal, idempotencyKey, body.name),
  );

export const renameFolder: OperationHandler<'renameFolder'> = async ({
  caller,
  idempotencyKey,
  params,
  body,
}) =>
  unstorable(body.name) ??
  folderCommand(idempotencyKey, () =>
    renameFolderOnce(caller.principal, idempotencyKey, params.id!, body.name),
  );

export const deleteFolder: OperationHandler<'deleteFolder'> = ({
  caller,
  idempotencyKey,
  params,
}) =>
  folderCommand(idempotencyKey, () =>
    deleteFolderOnce(caller.principal, idempotencyKey, params.id!),
  );
