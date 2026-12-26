/**
 * The `renders` resource: the owner's video exports. Another owner's export
 * answers the same 404 as an unknown one.
 */
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { contentDisposition } from '@/lib/server/materials/original-response';
import { readRenderParts, renderJobBytes } from '@/lib/server/render-queue/bytes';
import {
  cancelRenderOnce,
  completeRenderOnce,
  receiveRenderPart,
  registerRenderOnce,
  RenderCommandError,
  type RenderRefusal,
} from '@/lib/server/render-queue/commands';
import { readRenders, renderSnapshot } from '@/lib/server/render-queue/read';
import { readRenderJob, renderQueuePersistence } from '@/lib/server/render-queue/store';

import { commonRefusal, notFound, ownerCommand, unstorable } from './owner-command';

const REFUSALS = {
  RENDER_UNAVAILABLE: [501, 'This installation cannot render videos'],
  RENDER_QUEUE_FULL: [429, 'The render queue is full; try again shortly'],
  ACTIVE_RENDER_LIMIT: [429, 'A video export is already in progress'],
  INVALID_SIZE: [413, 'The archive is too large'],
  INVALID_PART: [400, 'The archive has no such part, or the part has another size or content'],
  UPLOAD_INCOMPLETE: [409, 'Parts of the archive are missing'],
} as const satisfies Record<Exclude<RenderRefusal, 'RENDER_NOT_FOUND'>, readonly [number, string]>;

function renderRefusal(error: unknown): ErrorResult | undefined {
  if (!(error instanceof RenderCommandError)) return undefined;
  if (error.code === 'RENDER_NOT_FOUND') return notFound();
  const [status, message] = REFUSALS[error.code];
  return refuse(status, error.code, message);
}

const command = (idempotencyKey: string, apply: () => Promise<AcceptedCommand>) =>
  ownerCommand('render', idempotencyKey, apply, renderRefusal);

async function readOwn(ownerId: string, id: string) {
  const { pool } = await renderQueuePersistence();
  return { pool, job: await readRenderJob(pool, id, ownerId) };
}

export const listRenders: OperationHandler<'listRenders'> = async ({ caller }) =>
  json(200, await readRenders(caller.principal.ownerId));

export const registerRender: OperationHandler<'registerRender'> = async ({
  caller,
  idempotencyKey,
  body,
}) =>
  unstorable(body.courseId, body.name) ??
  command(idempotencyKey, () => registerRenderOnce(caller.principal, idempotencyKey, body));

export const putRenderPart: OperationHandler<'putRenderPart'> = async ({
  caller,
  params,
  body,
}) => {
  try {
    const number = Number(params.number);
    const job = await receiveRenderPart(caller.principal, params.id!, number, body);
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
}) =>
  command(idempotencyKey, () => completeRenderOnce(caller.principal, idempotencyKey, params.id!));

export const cancelRender: OperationHandler<'cancelRender'> = ({
  caller,
  idempotencyKey,
  params,
}) => command(idempotencyKey, () => cancelRenderOnce(caller.principal, idempotencyKey, params.id!));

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
