/**
 * What a course names by its address: the scripts, styles and images of an
 * interactive page, and media outside the asset pool. A file of this
 * installation (`classroom-media-files.ts`) is read from disk. The other
 * addresses come from the course, so each one, every redirect and the address it resolves to go through
 * the SSRF guard, and an export loads only so much for only so long.
 */
import { openAsBlob } from 'node:fs';

import {
  DownloadByteBudget,
  DownloadSizeLimitError,
  readResponseBodyWithLimit,
} from '@/lib/server/bounded-download';
import { classroomMediaAt } from '@/lib/server/classroom-media-files';
import { ARCHIVE_LIMITS } from '@/lib/server/course-import/archive';
import { fetchWithRedirectValidation } from '@/lib/server/fetch-with-redirect-validation';
import { createValidatedDispatcher } from '@/lib/server/pinned-dispatcher';
import { findUnsafeNetworkTargetError, validateUrlForSSRF } from '@/lib/server/ssrf-guard';

export const PUBLIC_FILE_LIMITS = {
  /** One file. */
  fileBytes: 8 * 1024 * 1024,
  /** All files of one export. */
  totalBytes: 32 * 1024 * 1024,
  /** One file, its redirects included. */
  fileTimeoutMs: 15_000,
  /** All files of one export. */
  totalTimeoutMs: 60_000,
  /** At once. */
  concurrency: 6,
};
export type PublicFileLimits = typeof PUBLIC_FILE_LIMITS;

export interface PublicFiles {
  /** The file, or a refusal with a 4xx status. Throws when it could not be loaded. */
  fetch(url: string): Promise<Response>;
  /** Local files stay on disk until the archive writer reads them. */
  blob(url: string): Promise<Blob | null>;
  close(): void;
}

const refused = (status: number) => new Response(null, { status });

async function ownBlob(url: string, ownerId: string, budget?: DownloadByteBudget) {
  const file = await classroomMediaAt(url, ownerId);
  if (!file) return null;
  if (file.size > ARCHIVE_LIMITS.fileBytes || (budget && !budget.consume(file.size)))
    return refused(413);
  return openAsBlob(file.path, { type: file.contentType });
}

/** The file of this installation at `url`, or null when it names none `ownerId` may read. */
export async function ownFile(url: string, ownerId: string): Promise<Response | null> {
  const file = await ownBlob(url, ownerId);
  return file instanceof Blob ? new Response(file) : file;
}

export function publicFiles(
  ownerId: string,
  signal: AbortSignal,
  limits = PUBLIC_FILE_LIMITS,
): PublicFiles {
  const dispatcher = createValidatedDispatcher();
  const budget = new DownloadByteBudget(limits.totalBytes);
  let timeLeft = limits.totalTimeoutMs;
  let active = 0;
  let since = 0;
  const waiting: (() => void)[] = [];

  async function load(url: string): Promise<Response | Blob> {
    const own = await ownBlob(url, ownerId, budget);
    if (own) return own;
    if (!/^https?:/i.test(url) || (await validateUrlForSSRF(url))) return refused(403);
    if (timeLeft <= 0 || budget.remainingBytes <= 0) return refused(413);
    const deadline = AbortSignal.timeout(Math.min(limits.fileTimeoutMs, timeLeft));
    const response = await fetchWithRedirectValidation(
      url,
      { signal: AbortSignal.any([signal, deadline]) },
      { dispatcher },
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return refused(response.status);
    }
    const bytes = response.body
      ? await readResponseBodyWithLimit(response, {
          maxBytes: limits.fileBytes,
          aggregateBudget: budget,
        })
      : new Uint8Array();
    const type = response.headers.get('content-type');
    return new Response(new Uint8Array(bytes), type ? { headers: { 'content-type': type } } : {});
  }

  async function request(url: string) {
    if (active >= limits.concurrency) await new Promise<void>((next) => waiting.push(next));
    // The time counts while anything is loading.
    if (active === 0) since = Date.now();
    active += 1;
    try {
      return await load(url);
    } catch (error) {
      // The same again would be refused again; the caller tries anything else again.
      if (error instanceof DownloadSizeLimitError) return refused(413);
      if (findUnsafeNetworkTargetError(error)) return refused(403);
      throw error;
    } finally {
      active -= 1;
      const now = Date.now();
      timeLeft -= now - since;
      since = now;
      waiting.shift()?.();
    }
  }
  return {
    async fetch(url) {
      const file = await request(url);
      return file instanceof Blob ? new Response(file) : file;
    },
    async blob(url) {
      const file = await request(url);
      if (file instanceof Blob) return file;
      return file.ok ? file.blob() : null;
    },
    close: () => void dispatcher.destroy().catch(() => undefined),
  };
}
