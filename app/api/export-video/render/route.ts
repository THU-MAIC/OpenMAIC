import { type NextRequest } from 'next/server';
import { apiError } from '@/lib/server/api-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { submitQueuedRender } from '@/lib/server/render-queue/routes';
import {
  isRenderServiceConfigured,
  withRenderOwnerResponseHeaders,
} from '@/lib/server/render-service';

/** Reject uploads larger than this (compressed ZIP bytes), enforced on real bytes. */
const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;

/**
 * Submit an export ZIP for MP4 rendering: the multipart body is stored as it
 * arrives (no `formData()` buffering here) and the job queued in PostgreSQL
 * (`lib/server/render-queue/`). Returns 501 when no render service is
 * configured so the client can degrade to a local ZIP download.
 */
export async function POST(req: NextRequest) {
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    const answer = (response: Response) =>
      withRenderOwnerResponseHeaders(response, responseHeaders);
    if (!isRenderServiceConfigured()) {
      return answer(apiError('PROVIDER_DISABLED', 501, 'Render service is not configured'));
    }

    // Fast-path reject an oversized body by its declared length. This is only a
    // courtesy 413 for honest clients — `Content-Length` is client-supplied and
    // omitted on chunked uploads, so the real bound is the byte-counting cap in
    // `submitQueuedRender` (belt-and-suspenders with the service's own archive guards).
    const contentLength = Number(req.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
      return answer(apiError('INVALID_REQUEST', 413, 'Export archive is too large'));
    }

    const contentType = req.headers.get('content-type') ?? '';
    if (!contentType.includes('multipart/form-data') || !req.body) {
      return answer(apiError('INVALID_REQUEST', 400, 'Expected multipart/form-data'));
    }
    return answer(await submitQueuedRender(req, req.body, ownerId, MAX_UPLOAD_BYTES));
  });
}
