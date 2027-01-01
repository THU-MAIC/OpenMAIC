/**
 * The `exports` resource: courses as files. Another owner's export answers the
 * same 404 as an unknown one, and so does a course the caller may not read.
 */
import { hostErrorCode, type ErrorCode } from '@/runtime/contract';
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { courseExports, startExportOnce } from '@/lib/server/course-export/commands';
import { exportSnapshot, readExports } from '@/lib/server/course-export/read';
import { HostRefusedError } from '@/lib/server/generation-run-hooks/admission';
import { parseRangeHeader } from '@/lib/server/http-range';
import { contentDisposition } from '@/lib/server/materials/original-response';
import { readRenderRange, renderJobBytes } from '@/lib/server/render-queue/bytes';
import { RenderCommandError, type RenderRefusal } from '@/lib/server/render-queue/commands';
import { readRenderJob, renderQueuePersistence } from '@/lib/server/render-queue/store';

import { headersOf, requestHeaders } from './hook-headers';
import { commonRefusal, notFound, ownerCommand, unstorable } from './owner-command';

/** By the extension of the file. */
const CONTENT_TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  srt: 'application/x-subrip; charset=utf-8',
  vtt: 'text/vtt; charset=utf-8',
  zip: 'application/zip',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  html: 'text/html; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

/** The others are a 404. */
const REFUSALS: Partial<Record<RenderRefusal, readonly [number, ErrorCode, string]>> = {
  STORAGE_UNSUPPORTED: [
    501,
    'STORAGE_UNSUPPORTED',
    'The file storage of this installation cannot hold exported files',
  ],
  RENDER_UNAVAILABLE: [
    501,
    'RENDER_UNAVAILABLE',
    'Video export needs a render service of the same version. Start it and set RENDER_SERVICE_URL.',
  ],
  QUEUE_FULL: [429, 'EXPORT_QUEUE_FULL', 'Too many exports are waiting; try again shortly'],
  OWNER_LIMIT: [429, 'ACTIVE_EXPORT_LIMIT', 'A course export is already in progress'],
};

function exportRefusal(error: unknown): ErrorResult | undefined {
  if (error instanceof HostRefusedError) {
    return refuse(error.status, hostErrorCode(error.code), error.message, headersOf(error.headers));
  }
  if (!(error instanceof RenderCommandError)) return commonRefusal(error);
  const refusal = REFUSALS[error.code];
  return refusal ? refuse(...refusal) : notFound();
}

const command = (idempotencyKey: string, apply: () => Promise<AcceptedCommand>) =>
  ownerCommand('export', idempotencyKey, apply, exportRefusal);

async function readOwn(ownerId: string, id: string) {
  const { pool } = await renderQueuePersistence();
  return { pool, job: await readRenderJob(pool, 'export', id, ownerId) };
}

export const startExport: OperationHandler<'startExport'> = async ({
  caller,
  idempotencyKey,
  params,
  headers,
  body,
}) =>
  unstorable(params.id) ??
  command(idempotencyKey, () =>
    startExportOnce(caller.principal, idempotencyKey, params.id!, body, requestHeaders(headers)),
  );

export const listExports: OperationHandler<'listExports'> = async ({ caller }) =>
  json(200, await readExports(caller.principal.ownerId));

export const cancelExport: OperationHandler<'cancelExport'> = ({
  caller,
  idempotencyKey,
  params,
}) =>
  command(idempotencyKey, () => courseExports.cancel(caller.principal, idempotencyKey, params.id!));

export const getExportSnapshot: OperationHandler<'getExportSnapshot'> = async ({
  caller,
  params,
}) => {
  const { job } = await readOwn(caller.principal.ownerId, params.id!);
  return job ? json(200, await exportSnapshot(job)) : notFound();
};

export const getExportContent: OperationHandler<'getExportContent'> = async ({
  caller,
  params,
  headers: asked,
}) => {
  const { pool, job } = await readOwn(caller.principal.ownerId, params.id!);
  if (job?.status !== 'succeeded') return notFound();
  const size = job.outputBytes;
  // The file never changes, so its export names it.
  const etag = `"${job.id}"`;
  // `If-Range` names the file whose rest is wanted.
  const same = (asked['if-range'] ?? etag) === etag;
  const range = parseRangeHeader((same && asked.range) || null, size);
  if (range.kind === 'unsatisfiable') {
    return refuse(416, 'INVALID_REQUEST', 'The file has no such range', {
      'content-range': `bytes */${size}`,
    });
  }
  const partial = range.kind === 'range';
  const { start, end } = partial
    ? { start: range.start, end: range.end + 1 }
    : { start: 0, end: size };
  const { name } = job.options!;
  const extension = name.slice(name.lastIndexOf('.') + 1);
  const headers = new Headers({
    'Content-Type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
    'Content-Length': String(end - start),
    'Content-Disposition': contentDisposition('attachment', name, `${job.id}.${extension}`),
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  if (partial) headers.set('Content-Range', `bytes ${start}-${end - 1}/${size}`);
  return {
    kind: 'bytes',
    ...(partial ? { status: 206 as const } : {}),
    bytes: readRenderRange(await renderJobBytes(pool, job.id, 'output'), job.outputParts, {
      start,
      end,
    }),
    headers,
  };
};
