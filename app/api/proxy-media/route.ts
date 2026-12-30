/**
 * Media Proxy API
 *
 * Server-side proxy for fetching remote media URLs (images/videos).
 * Required because browser fetch() to remote CDN URLs fails with CORS errors.
 * The media orchestrator uses this to download generated media as blobs
 * for IndexedDB persistence.
 *
 * POST /api/proxy-media
 * Body: { url: string }
 * Response: Binary blob with appropriate Content-Type
 */

import { NextRequest, NextResponse } from 'next/server';
import type { Dispatcher } from 'undici';
import { findUnsafeNetworkTargetError, validateUrlForSSRF } from '@/lib/server/ssrf-guard';
import { createValidatedDispatcher } from '@/lib/server/pinned-dispatcher';
import { apiError } from '@/lib/server/api-response';
import { DownloadSizeLimitError, readResponseBodyWithLimit } from '@/lib/server/bounded-download';

const MAX_REDIRECTS = 5;
const MAX_BYTES = 25 * 1024 * 1024;

async function mediaResponse(response: Response) {
  if (!response.ok) {
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    return apiError('UPSTREAM_ERROR', status, 'Media request failed');
  }
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_BYTES)
    return apiError('UPSTREAM_ERROR', 502, 'Media exceeds the download limit');
  const bytes = response.body
    ? await readResponseBodyWithLimit(response, { maxBytes: MAX_BYTES })
    : new Uint8Array();
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      'Content-Type': response.headers.get('content-type') || 'application/octet-stream',
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, max-age=3600',
    },
  });
}

export async function POST(request: NextRequest) {
  let dispatcher: Dispatcher | undefined;
  let deadline: AbortSignal | undefined;
  try {
    const body = await request.json();
    if (typeof body?.url !== 'string' || !body.url)
      return apiError('MISSING_REQUIRED_FIELD', 400, 'A media URL is required');
    let target: string = body.url;
    for (let hop = 0; ; hop++) {
      const problem = await validateUrlForSSRF(target);
      if (problem) return apiError('INVALID_URL', 403, problem);
      deadline ??= AbortSignal.timeout(60_000);
      dispatcher ??= createValidatedDispatcher();
      const init: RequestInit & { dispatcher: Dispatcher } = {
        dispatcher,
        signal: deadline,
        redirect: 'manual',
      };
      const response = await fetch(target, init);
      if (response.status < 300 || response.status >= 400) return await mediaResponse(response);
      if (hop >= MAX_REDIRECTS)
        return apiError('TOO_MANY_REDIRECTS', 502, 'Media redirect limit exceeded');
      const location = response.headers.get('location');
      if (!location) return apiError('UPSTREAM_ERROR', 502, 'Missing redirect location');
      const next = URL.parse(location, target);
      if (!next) return apiError('INVALID_URL', 502, 'Invalid redirect location');
      target = next.href;
    }
  } catch (error) {
    const unsafe = findUnsafeNetworkTargetError(error);
    if (unsafe) return apiError('INVALID_URL', 403, unsafe.message);
    if (error instanceof DownloadSizeLimitError)
      return apiError('UPSTREAM_ERROR', 502, 'Media exceeds the download limit');
    if (deadline?.aborted) return apiError('UPSTREAM_ERROR', 504, 'Media download timed out');
    return apiError('INTERNAL_ERROR', 500, 'Media download failed');
  } finally {
    void dispatcher?.destroy().catch(() => undefined);
  }
}
