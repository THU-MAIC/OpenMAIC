/**
 * The interactive libraries this deployment hosts (`public/vendor/interactive`),
 * read from disk for a page that is made self-contained on the server.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  INTERACTIVE_ASSET_PATH,
  interactiveAssetBaseUrl,
  isHostedInteractiveLibraryDirectory,
} from '@openmaic/generation/browser';

import type { FetchAsset } from '@/lib/export/inline-assets';

/** Read one file of a deployment-hosted interactive library (`<package>@<version>`, file). */
export type InteractiveLibraryFileReader = (
  libraryDirectory: string,
  file: string,
  signal?: AbortSignal,
) => Promise<Uint8Array | null>;

/** Settle with `work`, or reject with the signal's reason as soon as it aborts. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Origin the hosted library URLs are resolved against while inlining. It is
 * never fetched: {@link hostedLibraryFetcher} answers hosted-library URLs from disk.
 */
export const LIBRARY_ORIGIN = 'https://openmaic-preview.invalid';

/** The deployment's `public/vendor/interactive`, as the app serves it. */
export const readHostedInteractiveLibraryFile: InteractiveLibraryFileReader = async (
  libraryDirectory,
  file,
  signal,
) => {
  const root = path.join(process.cwd(), 'public', 'vendor', 'interactive', libraryDirectory);
  const target = path.resolve(root, file);
  if (!target.startsWith(`${root}${path.sep}`)) return null;
  try {
    return new Uint8Array(await readFile(target, { signal }));
  } catch {
    return null;
  }
};

const LIBRARY_CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

/**
 * Serve the hosted interactive libraries from disk and nothing else: every
 * other URL is a miss, so it never fetches over the network.
 */
export function hostedLibraryFetcher(
  read: InteractiveLibraryFileReader,
  signal?: AbortSignal,
): FetchAsset {
  // Relative bases are resolved against the preview origin; a configured
  // absolute base (a CDN mirror of the same files) is served from disk too.
  const bases = [
    ...new Set(
      [INTERACTIVE_ASSET_PATH, interactiveAssetBaseUrl()].map(
        (base) => new URL(`${base.replace(/\/$/, '')}/`, LIBRARY_ORIGIN).href,
      ),
    ),
  ];
  return async (url) => {
    // Once aborted, every remaining fetch the inliner makes ends at once.
    if (signal?.aborted) return null;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.search || parsed.hash) return null;
    const href = parsed.href;
    const base = bases.find((candidate) => href.startsWith(candidate));
    if (!base) return null;
    const match = /^((?:@[^/]+\/)?[^/@]+@[^/]+)\/(.+)$/.exec(
      decodeURIComponent(href.slice(base.length)),
    );
    if (!match || !isHostedInteractiveLibraryDirectory(match[1]!)) return null;
    const bytes = await untilAborted(read(match[1]!, match[2]!, signal), signal).catch(() => null);
    if (!bytes) return null;
    const contentType =
      LIBRARY_CONTENT_TYPES[path.extname(match[2]!).toLowerCase()] ?? 'application/octet-stream';
    return { bytes, contentType };
  };
}
