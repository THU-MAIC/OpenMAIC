/**
 * The `renders` resource: the owner's video exports. Another owner's export
 * answers the same 404 as an unknown one.
 */
import { hostErrorCode, type ErrorCode } from '@/runtime/contract';
import { HostRefusedError } from '@/lib/server/generation-run-hooks/admission';
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { contentDisposition } from '@/lib/server/materials/original-response';
import { readRenderParts, renderJobBytes } from '@/lib/server/render-queue/bytes';
import {
  registerRenderOnce,
  RenderCommandError,
  renders,
  type RenderRefusal,
} from '@/lib/server/render-queue/commands';
import { readRenders, renderSnapshot } from '@/lib/server/render-queue/read';
import { readRenderJob, renderQueuePersistence } from '@/lib/server/render-queue/store';

import { headersOf, requestHeaders } from './hook-headers';
import { commonRefusal, notFound, ownerCommand, unstorable } from './owner-command';

/** The others are a 404. */
const REFUSALS: Partial<Record<RenderRefusal, readonly [number, ErrorCode, string]>> = {
  RENDER_UNAVAILABLE: [501, 'RENDER_UNAVAILABLE', 'This installation cannot render videos'],
  QUEUE_FULL: [429, 'RENDER_QUEUE_FULL', 'The render queue is full; try again shortly'],
  OWNER_LIMIT: [429, 'ACTIVE_RENDER_LIMIT', 'A video export is already in progress'],
  INVALID_SIZE: [413, 'INVALID_SIZE', 'The archive is too large'],
  INVALID_PART: [
    400,
    'INVALID_PART',
    'The archive has no such part, or the part has another size or content',
  ],
  UPLOAD_INCOMPLETE: [409, 'UPLOAD_INCOMPLETE', 'Parts of the archive are missing'],
};

function renderRefusal(error: unknown): ErrorResult | undefined {
  if (error instanceof HostRefusedError) {
    return refuse(error.status, hostErrorCode(error.code), error.message, headersOf(error.headers));
  }
  if (!(error instanceof RenderCommandError)) return undefined;
  const refusal = REFUSALS[error.code];
  return refusal ? refuse(...refusal) : notFound();
}

const command = (idempotencyKey: string, apply: () => Promise<AcceptedCommand>) =>
  ownerCommand('render', idempotencyKey, apply, renderRefusal);

async function readOwn(ownerId: string, id: string) {
  const { pool } = await renderQueuePersistence();
  return { pool, job: await readRenderJob(pool, 'video', id, ownerId) };
}

export const listRenders: OperationHandler<'listRenders'> = async ({ caller }) =>
  json(200, await readRenders(caller.principal.ownerId));

export const registerRender: OperationHandler<'registerRender'> = async ({
  caller,
  idempotencyKey,
  headers,
  body,
}) =>
  unstorable(body.courseId, body.name) ??
  command(idempotencyKey, () =>
    registerRenderOnce(caller.principal, idempotencyKey, body, requestHeaders(headers)),
  );

export const putRenderPart: OperationHandler<'putRenderPart'> = async ({
  caller,
  params,
  body,
}) => {
  try {
    const number = Number(params.number);
    const job = await renders.receivePart(caller.principal, params.id!, number, body);
    return json(200, await renderSnapshot(job));
  } catch (error) {
    const refusal = renderRefusal(error) ?? commonRefusal(error);
    if (!refusal) throw error;
    return refusal;
  }
};

export const completeRender: OperationHandler<'completeRender'> = ({
  caller,
  idempotencyKey,
  params,
}) => command(idempotencyKey, () => renders.complete(caller.principal, idempotencyKey, params.id!));

export const cancelRender: OperationHandler<'cancelRender'> = ({
  caller,
  idempotencyKey,
  params,
}) => command(idempotencyKey, () => renders.cancel(caller.principal, idempotencyKey, params.id!));

export const getRenderSnapshot: OperationHandler<'getRenderSnapshot'> = async ({
  caller,
  params,
}) => {
  const { job } = await readOwn(caller.principal.ownerId, params.id!);
  return job ? json(200, await renderSnapshot(job)) : notFound();
};

export const getRenderContent: OperationHandler<'getRenderContent'> = async ({
  caller,
  params,
}) => {
  const { pool, job } = await readOwn(caller.principal.ownerId, params.id!);
  if (job?.status !== 'succeeded') return notFound();
  return {
    kind: 'bytes',
    bytes: readRenderParts(await renderJobBytes(pool, job.id, 'output'), job.outputParts),
    headers: new Headers({
      'Content-Type': 'video/mp4',
      'Content-Length': String(job.outputBytes),
      'Content-Disposition': contentDisposition('attachment', job.options!.name, `${job.id}.mp4`),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    }),
  };
};
