/**
 * An interactive page with everything it loads put into it, so it works without
 * the network. The libraries this deployment hosts are read from disk; anything
 * else is loaded from its public address (`./public-files.ts`), and what cannot
 * be is left as it was.
 */
import { createAssetFetcher, inlineExportHtmlAssets } from '@/lib/export/inline-assets';
import {
  hostedLibraryFetcher,
  LIBRARY_ORIGIN,
  readHostedInteractiveLibraryFile,
} from '@/lib/server/interactive-library-files';
import { INTERACTIVE_ASSET_PATH } from '@openmaic/generation/browser';

import { ownFile, publicFiles } from './public-files';

/** Where the hosted libraries are for a page that is not on this deployment. */
const PUBLIC_LIBRARIES = 'https://cdn.jsdelivr.net/npm/';

export interface InteractivePages {
  /** `skipMedia` leaves its audio and videos where they are. */
  inline(html: string, options?: { skipMedia?: boolean }): Promise<string>;
  /** The hosts something could not be loaded from, over all pages. */
  readonly unavailableHosts: ReadonlySet<string>;
  close(): void;
}

export function interactivePages(ownerId: string, signal: AbortSignal): InteractivePages {
  const files = publicFiles(ownerId, signal);
  const hosted = hostedLibraryFetcher(readHostedInteractiveLibraryFile, signal);
  // One for all pages: they share their libraries.
  const fetcher = createAssetFetcher({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      const library = await hosted(url);
      if (library) {
        const { bytes, contentType } = library;
        return new Response(new Uint8Array(bytes), { headers: { 'content-type': contentType } });
      }
      if (url.startsWith(`${LIBRARY_ORIGIN}/`)) {
        return (await ownFile(url, ownerId)) ?? new Response(null, { status: 404 });
      }
      return files.fetch(url);
    }) as typeof fetch,
  });
  const unavailableHosts = new Set<string>();
  const published = (text: string) =>
    text.replaceAll(`${LIBRARY_ORIGIN}${INTERACTIVE_ASSET_PATH}/`, PUBLIC_LIBRARIES);
  return {
    unavailableHosts,
    close: () => files.close(),
    async inline(html, { skipMedia } = {}) {
      const { html: inlined, report } = await inlineExportHtmlAssets(html, {
        baseUrl: LIBRARY_ORIGIN,
        fetcher,
        skipMedia,
      });
      signal.throwIfAborted();
      for (const { url } of report.failed) {
        const address = published(url);
        if (/^https?:/i.test(address)) unavailableHosts.add(new URL(address).host);
      }
      return published(inlined);
    },
  };
}
