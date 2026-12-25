/**
 * The `materials` resource: the files of the owner's library, and the folders
 * they are filed in. Another owner's material or folder answers the same 404
 * as an unknown one.
 */
import { DEFAULT_MATERIAL_PAGE, hostErrorCode } from '@/runtime/contract';
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import { isAssetQuotaExceededError } from '@/lib/persistence/asset-quota';
import { materialDisplayName } from '@/lib/persistence/material-library';
import {
  getReadyOwnerMaterials,
  MaterialQuotaExceededError,
} from '@/lib/persistence/owner-materials';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { HostRefusedError } from '@/lib/server/generation-run-hooks/admission';
import { MaterialCommandError, type MaterialRefusal } from '@/lib/server/materials/command-error';
import {
  completeMaterialUploadOnce,
  createMaterialFolderOnce,
  deleteMaterialFolderOnce,
  deleteMaterialOnce,
  moveMaterialOnce,
  processMaterialOnce,
  registerMaterialUploadOnce,
  renameMaterialFolderOnce,
  renameMaterialOnce,
  stopMaterialProcessingOnce,
} from '@/lib/server/materials/keyed-commands';
import {
  originalDownloadName,
  originalResponseHeaders,
} from '@/lib/server/materials/original-response';
import {
  OwnerMaterialBytesUnavailableError,
  readOwnerMaterialBytes,
} from '@/lib/server/materials/owner-material-bytes';
import {
  listMaterials as readMaterials,
  readMaterialFolders,
  readMaterialSnapshot,
} from '@/lib/server/materials/read';
import { receiveMaterialPart } from '@/lib/server/materials/uploads';

import { folderNameRefusal } from './folders';
import { headersOf, requestHeaders } from './hook-headers';
import { commonRefusal, notFound, ownerCommand, unstorable } from './owner-command';

const REFUSALS = {
  FOLDER_NOT_FOUND: [404, 'There is no such material folder'],
  INVALID_NAME: [400, 'The name is empty or too long'],
  UNSUPPORTED_TYPE: [415, 'Files of this type are not supported'],
  INVALID_SIZE: [413, 'The file is too large'],
  INVALID_PART: [400, 'The file has no such part, or the part has another size'],
  UPLOAD_INCOMPLETE: [409, 'The upload is not complete'],
  CONTENT_MISMATCH: [409, 'The content is not what was registered'],
  ALREADY_PROCESSING: [409, 'The material is being processed'],
  NOT_PROCESSING: [409, 'The material is not being processed'],
} as const satisfies Record<
  Exclude<MaterialRefusal, 'MATERIAL_NOT_FOUND'>,
  readonly [number, string]
>;

function materialRefusal(error: unknown): ErrorResult | undefined {
  if (error instanceof MaterialCommandError) {
    const { code, details } = error;
    if (code === 'MATERIAL_NOT_FOUND') return notFound();
    const [status, message] = REFUSALS[code];
    const limit = details.maxBytes === undefined ? '' : `: at most ${details.maxBytes} bytes`;
    return refuse(status, code, message + limit);
  }
  if (error instanceof HostRefusedError) {
    return refuse(error.status, hostErrorCode(error.code), error.message, headersOf(error.headers));
  }
  if (error instanceof MaterialQuotaExceededError) {
    return refuse(429, 'MATERIAL_QUOTA_EXCEEDED', error.message);
  }
  // By its code too, not only its class: under the web server the store can
  // come from another copy of `@openmaic/storage` (#2634).
  if (isAssetQuotaExceededError(error)) {
    return refuse(507, 'ASSET_QUOTA_EXCEEDED', 'The storage quota is used up');
  }
  return undefined;
}

const command = (idempotencyKey: string, apply: () => Promise<AcceptedCommand>) =>
  ownerCommand('material', idempotencyKey, apply, materialRefusal);

const folderCommand = (idempotencyKey: string, apply: () => Promise<AcceptedCommand>) =>
  ownerCommand('material-folder', idempotencyKey, apply, (error) =>
    error instanceof MaterialCommandError && error.code === 'FOLDER_NOT_FOUND'
      ? notFound()
      : folderNameRefusal(error),
  );

/** The answer to a failed request that is not a command; throws what is no refusal. */
function refused(error: unknown): ErrorResult {
  const refusal = materialRefusal(error) ?? commonRefusal(error);
  if (!refusal) throw error;
  return refusal;
}

export const listMaterials: OperationHandler<'listMaterials'> = async ({ caller, query }) =>
  unstorable(query.cursor, query.folderId, query.query) ??
  json(
    200,
    await readMaterials(caller.principal.ownerId, {
      limit: query.limit ?? DEFAULT_MATERIAL_PAGE,
      cursor: query.cursor,
      folderId: query.folderId === 'unfiled' ? null : query.folderId,
      query: query.query?.trim(),
    }),
  );

export const registerMaterial: OperationHandler<'registerMaterial'> = async ({
  caller,
  idempotencyKey,
  body,
  headers,
}) =>
  unstorable(body.name, body.mimeType) ??
  command(idempotencyKey, () =>
    registerMaterialUploadOnce(caller.principal, idempotencyKey, body, requestHeaders(headers)),
  );

export const putMaterialPart: OperationHandler<'putMaterialPart'> = async ({
  caller,
  params,
  body,
}) => {
  try {
    const number = Number(params.number);
    return json(200, await receiveMaterialPart(caller.principal, params.id!, number, body));
  } catch (error) {
    return refused(error);
  }
};

export const completeMaterial: OperationHandler<'completeMaterial'> = ({
  caller,
  idempotencyKey,
  params,
}) =>
  command(idempotencyKey, () =>
    completeMaterialUploadOnce(caller.principal, idempotencyKey, params.id!),
  );

export const getMaterialSnapshot: OperationHandler<'getMaterialSnapshot'> = async ({
  caller,
  params,
}) => {
  const snapshot = await readMaterialSnapshot(caller.principal.ownerId, params.id!);
  return snapshot ? json(200, snapshot) : notFound();
};

export const getMaterialContent: OperationHandler<'getMaterialContent'> = async ({
  caller,
  params,
}) => {
  const { ownerId } = caller.principal;
  const id = params.id!;
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const [material] = await getReadyOwnerMaterials(pool, ownerId, [id]);
  if (!material) return notFound();
  const displayName = (await materialDisplayName(pool, ownerId, id)) ?? null;
  try {
    const bytes = await readOwnerMaterialBytes(material);
    const headers = originalResponseHeaders({
      materialId: id,
      mime: material.mime,
      originalName: originalDownloadName(displayName, material.originalName),
      byteLength: bytes.byteLength,
    });
    return { kind: 'bytes', bytes, headers };
  } catch (error) {
    if (error instanceof OwnerMaterialBytesUnavailableError) {
      return refuse(503, 'CONTENT_UNAVAILABLE', 'The stored file cannot be read');
    }
    return refused(error);
  }
};

export const renameMaterial: OperationHandler<'renameMaterial'> = async ({
  caller,
  idempotencyKey,
  params,
  body,
}) =>
  unstorable(body.name) ??
  command(idempotencyKey, () =>
    renameMaterialOnce(caller.principal, idempotencyKey, params.id!, body.name),
  );

export const moveMaterial: OperationHandler<'moveMaterial'> = ({
  caller,
  idempotencyKey,
  params,
  body,
}) =>
  command(idempotencyKey, () =>
    moveMaterialOnce(caller.principal, idempotencyKey, params.id!, body.folderId),
  );

export const processMaterial: OperationHandler<'processMaterial'> = ({
  caller,
  idempotencyKey,
  params,
}) =>
  command(idempotencyKey, () => processMaterialOnce(caller.principal, idempotencyKey, params.id!));

export const stopMaterialProcessing: OperationHandler<'stopMaterialProcessing'> = ({
  caller,
  idempotencyKey,
  params,
}) =>
  command(idempotencyKey, () =>
    stopMaterialProcessingOnce(caller.principal, idempotencyKey, params.id!),
  );

export const deleteMaterial: OperationHandler<'deleteMaterial'> = ({
  caller,
  idempotencyKey,
  params,
}) =>
  command(idempotencyKey, () => deleteMaterialOnce(caller.principal, idempotencyKey, params.id!));

export const listMaterialFolders: OperationHandler<'listMaterialFolders'> = async ({ caller }) =>
  json(200, { folders: await readMaterialFolders(caller.principal.ownerId) });

export const createMaterialFolder: OperationHandler<'createMaterialFolder'> = async ({
  caller,
  idempotencyKey,
  body,
}) =>
  unstorable(body.name) ??
  folderCommand(idempotencyKey, () =>
    createMaterialFolderOnce(caller.principal, idempotencyKey, body.name),
  );

export const renameMaterialFolder: OperationHandler<'renameMaterialFolder'> = async ({
  caller,
  idempotencyKey,
  params,
  body,
}) =>
  unstorable(body.name) ??
  folderCommand(idempotencyKey, () =>
    renameMaterialFolderOnce(caller.principal, idempotencyKey, params.id!, body.name),
  );

export const deleteMaterialFolder: OperationHandler<'deleteMaterialFolder'> = ({
  caller,
  idempotencyKey,
  params,
}) =>
  folderCommand(idempotencyKey, () =>
    deleteMaterialFolderOnce(caller.principal, idempotencyKey, params.id!),
  );
