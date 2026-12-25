/**
 * The material and material folder commands of the Runtime contract, each
 * applied once per idempotency key. The key's record and the change share one
 * transaction (`lib/persistence/runtime-commands.ts`), so every refusal
 * throws, and gives the key back:
 *
 * - `CommandKeyReusedError`: the key was accepted for another command.
 * - `MaterialCommandError`, with its reason.
 * - `FolderNameError`, `MaterialQuotaExceededError`, `AssetQuotaExceededError`.
 *
 * Sending a part of an upload is not a command (`receiveMaterialPart`): a
 * repeat of it changes nothing by itself.
 */
import { createMaterialId } from '@openmaic/storage';
import type { Queryable, WithTransaction } from '@openmaic/storage/document/pg';

import {
  createMaterialFolder,
  deleteMaterialFolder,
  deleteMaterialRows,
  MATERIAL_NAME_MAX_LENGTH,
  moveMaterials,
  removeDeletedOriginal,
  renameMaterial,
  renameMaterialFolder,
} from '@/lib/persistence/material-library';
import {
  ensureOwnerMaterialExtraction,
  stopOwnerMaterialExtraction,
} from '@/lib/persistence/owner-material-extraction';
import {
  materialMediaKind,
  reclaimStaleOwnerMaterialUploads,
  registerOwnerMaterialIn,
  type OwnerMaterialUpload,
} from '@/lib/persistence/owner-materials';
import type { OwnerTransaction } from '@/lib/persistence/owner-transaction';
import {
  MATERIAL_FOLDER_RESOURCE,
  readResourceRevisions,
} from '@/lib/persistence/resource-revisions';
import {
  acceptCommandIn,
  findAcceptedCommand,
  type AcceptedCommand,
} from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import { admitUpload, asksAboutUploads } from '@/lib/server/generation-run-hooks/upload';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { FolderNameError } from '@/lib/utils/folder-name-validation';
import {
  isWorkbenchMaterialMime,
  resolveWorkbenchMaterialMime,
} from '@/lib/workbench/material-upload-policy';

import { deleteMaterialObjects, getMaterialByteStore } from './bytes';
import { MaterialCommandError } from './command-error';
import { wakeOwnerMaterialExtractor } from './extractor-wake';
import { MATERIAL_DOCUMENT_UPLOAD_LIMIT, MATERIAL_MEDIA_UPLOAD_LIMIT } from './upload-limits';
import { completeUpload, releaseParts, withMaterialTransaction } from './uploads';

interface Command {
  readonly action: string;
  readonly target?: string;
  readonly key: string;
  readonly request?: unknown;
}

/** Apply a command on a material; `apply` answers the material's id. */
function once(
  principal: OwnerPrincipal,
  command: Command,
  apply: (tx: OwnerTransaction) => Promise<string>,
): Promise<AcceptedCommand> {
  return withMaterialTransaction(principal, (tx) =>
    acceptCommandIn(tx, { type: 'material', ...command }, async () => {
      const id = await apply(tx);
      const { rows } = await tx.db.query<{ rev: string }>(
        'SELECT rev FROM owner_material WHERE id = $1',
        [id],
      );
      return { id, seq: Number(rows[0]!.rev) };
    }),
  );
}

/** Apply a command on a material folder; `apply` answers the folder's id. */
function onceOnFolder(
  principal: OwnerPrincipal,
  command: Command,
  apply: (tx: OwnerTransaction) => Promise<string>,
): Promise<AcceptedCommand> {
  return withMaterialTransaction(principal, (tx) =>
    acceptCommandIn(tx, { type: MATERIAL_FOLDER_RESOURCE, ...command }, async () => {
      const id = await apply(tx);
      const seqs = await readResourceRevisions(tx.db, principal.ownerId, MATERIAL_FOLDER_RESOURCE);
      return { id, seq: seqs.get(id) ?? 0 };
    }),
  );
}

/** What the library's functions take, on the command's own transaction. */
const within = ({ db }: OwnerTransaction): { withTransaction: WithTransaction } => ({
  withTransaction: (body) => body(db),
});

/** Refuse a material that is not a ready source of the owner's, by what it is. */
async function refuseMaterial({ db, actor }: OwnerTransaction, id: string): Promise<never> {
  const { rows } = await db.query(
    `SELECT id FROM owner_material
      WHERE id = $1 AND owner_id = $2 AND status = 'uploading' AND upload IS NOT NULL
        AND deleted_at IS NULL`,
    [id, actor.ownerId],
  );
  throw new MaterialCommandError(rows.length > 0 ? 'UPLOAD_INCOMPLETE' : 'MATERIAL_NOT_FOUND');
}

export interface NewMaterialUpload {
  readonly name: string;
  readonly bytes: number;
  readonly mimeType?: string;
  readonly folderId?: string | null;
  /** The whole file's SHA-256 in hexadecimal, checked when the upload completes. */
  readonly sha256?: string;
}

/** The file name without the folders a client may send, for either path separator. */
function fileName(raw: string): string {
  const name = raw.split(/[\\/]/).at(-1)!.trim().slice(0, 512);
  if (!name) throw new MaterialCommandError('INVALID_NAME');
  return name;
}

/** Remove the owner's abandoned reservations, which would still count against the quota. */
async function reclaimUploads(ownerId: string): Promise<void> {
  try {
    await reclaimStaleOwnerMaterialUploads(
      await getServerPersistenceProvider(process.env.DATABASE_URL ?? ''),
      ownerId,
      (key) => deleteMaterialObjects(getMaterialByteStore(), key),
    );
  } catch (error) {
    console.warn('[materials] reclaiming abandoned uploads failed; the next upload retries', error);
  }
}

/**
 * Reserve a material for a file that is then sent in parts (`./uploads.ts`),
 * once the host let it through: `headers` are the request's, for the host.
 */
export async function registerMaterialUploadOnce(
  principal: OwnerPrincipal,
  key: string,
  file: NewMaterialUpload,
  headers: Headers,
): Promise<AcceptedCommand> {
  const { ownerId } = principal;
  const name = fileName(file.name);
  const mime = resolveWorkbenchMaterialMime({ mimeType: file.mimeType, fileName: name });
  if (!isWorkbenchMaterialMime(mime)) throw new MaterialCommandError('UNSUPPORTED_TYPE');
  const maxBytes =
    materialMediaKind(mime) === 'media'
      ? MATERIAL_MEDIA_UPLOAD_LIMIT
      : MATERIAL_DOCUMENT_UPLOAD_LIMIT;
  if (!Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > maxBytes) {
    throw new MaterialCommandError('INVALID_SIZE', { maxBytes });
  }
  const folderId = file.folderId ?? null;
  const sha256 = file.sha256?.toLowerCase();
  const upload: OwnerMaterialUpload = { ...(sha256 ? { sha256 } : {}), parts: {} };
  const request = { name, mime, bytes: file.bytes, folderId, sha256: sha256 ?? null };

  const command = { action: 'create', key, request };

  let hostAttributes: Readonly<Record<string, string>> | undefined;
  if (asksAboutUploads()) {
    // The repeat of an accepted command is not asked about.
    const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
    const earlier = await findAcceptedCommand(pool, ownerId, { type: 'material', ...command });
    if (earlier) return earlier;
    // Before the transaction, which would otherwise hold the owner for as long as the host takes.
    const { bytes } = file;
    hostAttributes = await admitUpload({
      principal,
      ownerId,
      name,
      mimeType: mime,
      bytes,
      headers,
    });
  }
  await reclaimUploads(ownerId);
  return once(principal, command, async ({ db }) => {
    if (folderId !== null) {
      // Held until the commit, so the folder cannot go while the material is filed in it.
      const { rows } = await db.query(
        'SELECT id FROM material_folders WHERE owner_id = $1 AND id = $2 FOR SHARE',
        [ownerId, folderId],
      );
      if (rows.length === 0) throw new MaterialCommandError('FOLDER_NOT_FOUND');
    }
    const id = createMaterialId();
    await registerOwnerMaterialIn(
      db,
      {
        id,
        ownerId,
        kind: 'source',
        mime,
        bytes: file.bytes,
        originalName: name,
        ossKey: '',
        extraction: { status: 'idle' },
        folderId,
        upload,
        hostAttributes,
      },
      {
        maxCount: agentRuntimeConfig.maxMaterialsPerOwner,
        maxTotalBytes: agentRuntimeConfig.maxMaterialBytesPerOwner,
      },
    );
    return id;
  });
}

/** Turn a finished upload into a material, and queue it for processing. */
export function completeMaterialUploadOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return completeUpload(principal, id, (publish) =>
    once(principal, { action: 'complete', target: id, key }, async (tx) => {
      await publish(tx);
      return id;
    }),
  );
}

export async function renameMaterialOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
  rawName: string,
): Promise<AcceptedCommand> {
  const name = rawName.trim();
  if (!name || name.length > MATERIAL_NAME_MAX_LENGTH) {
    throw new MaterialCommandError('INVALID_NAME');
  }
  const command = { action: 'rename', target: id, key, request: { name } };
  return once(principal, command, async (tx) => {
    const outcome = await renameMaterial(within(tx), {
      ownerId: principal.ownerId,
      materialId: id,
      name,
      fence: 'request',
    });
    if (outcome.status !== 'renamed' && outcome.status !== 'unchanged') {
      return refuseMaterial(tx, id);
    }
    return id;
  });
}

/** File the material in a folder; `null` takes it out of its folder. */
export function moveMaterialOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
  folderId: string | null,
): Promise<AcceptedCommand> {
  const command = { action: 'move', target: id, key, request: { folderId } };
  return once(principal, command, async (tx) => {
    const outcome = await moveMaterials(within(tx), {
      ownerId: principal.ownerId,
      materialIds: [id],
      folderId,
      fence: 'request',
    });
    if (outcome.status === 'folder_not_found') throw new MaterialCommandError('FOLDER_NOT_FOUND');
    if (outcome.status !== 'moved' && outcome.status !== 'unchanged') return refuseMaterial(tx, id);
    return id;
  });
}

/** Process the material, or try again after a failure. One already processed stays as it is. */
export function processMaterialOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(principal, { action: 'process', target: id, key }, async (tx) => {
    const { withTransaction } = within(tx);
    const outcome = await ensureOwnerMaterialExtraction(withTransaction, principal.ownerId, id);
    if (!outcome) return refuseMaterial(tx, id);
    if (outcome.queued) tx.afterCommit(wakeOwnerMaterialExtractor);
    else if (outcome.status !== 'done') throw new MaterialCommandError('ALREADY_PROCESSING');
    return id;
  });
}

export function stopMaterialProcessingOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(principal, { action: 'stop-processing', target: id, key }, async (tx) => {
    if (await stopOwnerMaterialExtraction(tx.db, principal.ownerId, id)) return id;
    const { rows } = await tx.db.query(
      `SELECT id FROM owner_material
        WHERE id = $1 AND owner_id = $2 AND kind = 'source' AND status = 'ready'
          AND deleted_at IS NULL`,
      [id, principal.ownerId],
    );
    if (rows.length === 0) return refuseMaterial(tx, id);
    throw new MaterialCommandError('NOT_PROCESSING');
  });
}

/** Give up an upload: its parts and its place in the quota are free at once. */
async function abandonUploadIn({ db, actor }: OwnerTransaction, id: string): Promise<boolean> {
  const { rows } = await db.query<{ upload: OwnerMaterialUpload }>(
    `SELECT upload FROM owner_material
      WHERE id = $1 AND owner_id = $2 AND status = 'uploading' AND upload IS NOT NULL
        AND deleted_at IS NULL
        FOR UPDATE`,
    [id, actor.ownerId],
  );
  if (!rows[0]) return false;
  await releaseParts(db, actor.ownerId, Object.values(rows[0].upload.parts));
  await db.query('UPDATE owner_material SET deleted_at = $2, upload = NULL WHERE id = $1', [
    id,
    Date.now(),
  ]);
  return true;
}

/** Delete the material and what was extracted from it, or give up its upload. */
export function deleteMaterialOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(principal, { action: 'delete', target: id, key }, async (tx) => {
    if (await abandonUploadIn(tx, id)) return id;
    const { ownerId } = principal;
    const outcome = await deleteMaterialRows(within(tx), {
      ownerId,
      materialId: id,
      fence: 'request',
    });
    if (outcome.status !== 'deleted') throw new MaterialCommandError('MATERIAL_NOT_FOUND');
    tx.afterCommit(async () => {
      const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
      await removeDeletedOriginal(pool as unknown as Queryable, id);
    });
    return id;
  });
}

function refuseFolderName(kind: FolderNameError['kind']): never {
  const messages = {
    empty: 'The folder name is empty',
    tooLong: 'The folder name is too long',
    duplicate: 'A folder with this name already exists',
    limit: 'There are too many folders',
  };
  throw new FolderNameError(messages[kind], kind);
}

export function createMaterialFolderOnce(
  principal: OwnerPrincipal,
  key: string,
  rawName: string,
): Promise<AcceptedCommand> {
  const name = rawName.trim();
  return onceOnFolder(principal, { action: 'create', key, request: { name } }, async (tx) => {
    const { ownerId } = principal;
    const outcome = await createMaterialFolder(within(tx), { ownerId, name, fence: 'request' });
    if (outcome.status === 'invalid_name') return refuseFolderName(outcome.reason);
    if (outcome.status === 'limit') return refuseFolderName('limit');
    if (!outcome.created) return refuseFolderName('duplicate');
    return outcome.folder.id;
  });
}

export function renameMaterialFolderOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
  rawName: string,
): Promise<AcceptedCommand> {
  const name = rawName.trim();
  const command = { action: 'rename', target: id, key, request: { name } };
  return onceOnFolder(principal, command, async (tx) => {
    const { ownerId } = principal;
    const outcome = await renameMaterialFolder(within(tx), {
      ownerId,
      folderId: id,
      name,
      fence: 'request',
    });
    if (outcome.status === 'invalid_name') return refuseFolderName(outcome.reason);
    if (outcome.status === 'name_taken') return refuseFolderName('duplicate');
    if (outcome.status === 'not_found') throw new MaterialCommandError('FOLDER_NOT_FOUND');
    return id;
  });
}

/** Delete the folder; its materials stay, in no folder. */
export function deleteMaterialFolderOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return onceOnFolder(principal, { action: 'delete', target: id, key }, async (tx) => {
    const { ownerId } = principal;
    const outcome = await deleteMaterialFolder(within(tx), {
      ownerId,
      folderId: id,
      fence: 'request',
    });
    if (outcome.status === 'not_found') throw new MaterialCommandError('FOLDER_NOT_FOUND');
    return id;
  });
}
