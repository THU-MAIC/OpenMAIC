/**
 * The `imports` resource: the course packages the owner imports. Another
 * owner's import answers the same 404 as an unknown one.
 */
import { hostErrorCode, type ErrorCode } from '@/runtime/contract';
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { imports, registerImportOnce } from '@/lib/server/course-import/commands';
import { importSnapshot, readImports } from '@/lib/server/course-import/read';
import { HostRefusedError } from '@/lib/server/generation-run-hooks/admission';
import { RenderCommandError, type RenderRefusal } from '@/lib/server/render-queue/commands';
import { readRenderJob, renderQueuePersistence } from '@/lib/server/render-queue/store';

import { headersOf, requestHeaders } from './hook-headers';
import { commonRefusal, notFound, ownerCommand, unstorable } from './owner-command';

/** The others are a 404. */
const REFUSALS: Partial<Record<RenderRefusal, readonly [number, ErrorCode, string]>> = {
  FOLDER_NOT_FOUND: [404, 'FOLDER_NOT_FOUND', 'There is no such folder'],
  STORAGE_UNSUPPORTED: [
    501,
    'STORAGE_UNSUPPORTED',
    'The file storage of this installation cannot hold an uploaded package',
  ],
  QUEUE_FULL: [429, 'IMPORT_QUEUE_FULL', 'Too many courses are being imported; try again shortly'],
  OWNER_LIMIT: [429, 'ACTIVE_IMPORT_LIMIT', 'Three imports are already in progress'],
  INVALID_SIZE: [413, 'INVALID_SIZE', 'The package is too large'],
  INVALID_PART: [
    400,
    'INVALID_PART',
    'The package has no such part, or the part has another size or content',
  ],
  UPLOAD_INCOMPLETE: [409, 'UPLOAD_INCOMPLETE', 'Parts of the package are missing'],
};

function importRefusal(error: unknown): ErrorResult | undefined {
  if (error instanceof HostRefusedError) {
    return refuse(error.status, hostErrorCode(error.code), error.message, headersOf(error.headers));
  }
  if (!(error instanceof RenderCommandError)) return undefined;
  const refusal = REFUSALS[error.code];
  return refusal ? refuse(...refusal) : notFound();
}

const command = (idempotencyKey: string, apply: () => Promise<AcceptedCommand>) =>
  ownerCommand('import', idempotencyKey, apply, importRefusal);

export const listImports: OperationHandler<'listImports'> = async ({ caller }) =>
  json(200, await readImports(caller.principal.ownerId));

export const registerImport: OperationHandler<'registerImport'> = async ({
  caller,
  idempotencyKey,
  body,
  headers,
}) =>
  unstorable(body.name) ??
  command(idempotencyKey, () =>
    registerImportOnce(caller.principal, idempotencyKey, body, requestHeaders(headers)),
  );

export const putImportPart: OperationHandler<'putImportPart'> = async ({
  caller,
  params,
  body,
}) => {
  try {
    const number = Number(params.number);
    return json(
      200,
      importSnapshot(await imports.receivePart(caller.principal, params.id!, number, body)),
    );
  } catch (error) {
    const refusal = importRefusal(error) ?? commonRefusal(error);
    if (!refusal) throw error;
    return refusal;
  }
};

export const completeImport: OperationHandler<'completeImport'> = ({
  caller,
  idempotencyKey,
  params,
}) => command(idempotencyKey, () => imports.complete(caller.principal, idempotencyKey, params.id!));

export const cancelImport: OperationHandler<'cancelImport'> = ({
  caller,
  idempotencyKey,
  params,
}) => command(idempotencyKey, () => imports.cancel(caller.principal, idempotencyKey, params.id!));

export const getImportSnapshot: OperationHandler<'getImportSnapshot'> = async ({
  caller,
  params,
}) => {
  const { pool } = await renderQueuePersistence();
  const job = await readRenderJob(pool, 'course-import', params.id!, caller.principal.ownerId);
  return job ? json(200, importSnapshot(job)) : notFound();
};
