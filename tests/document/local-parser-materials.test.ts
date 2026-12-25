/** What the knowledge base keeps of a PDF the local parser read, and how long a service may take. */
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getDocumentExtractorProvider } from '@/lib/document';
import * as images from '@/lib/document/extractors/images';
import { ownerDocumentOutcome } from '@/lib/server/material-extraction/document-images';
import {
  decodeMediaAssetData,
  extractWithDocumentProvider,
} from '@/lib/server/material-extraction/extract';
import { withServiceTimeout } from '@/lib/server/material-extraction/owner-extraction';

import { pdfWithImages } from '../helpers/pdf';

describe('the images of a PDF in the knowledge base', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('are prepared by the parser process, not again by the server', async () => {
    const prepare = vi.spyOn(images, 'prepareDerivedImage');
    const provider = getDocumentExtractorProvider('unpdf')!;
    const buffer = pdfWithImages([[{ width: 3000, height: 40 }], [{ width: 50, height: 20 }]]);
    const artifact = await extractWithDocumentProvider(provider, {
      kind: 'document',
      candidates: [provider],
      services: { document: null },
      input: { buffer, mimeType: 'application/pdf' },
    });
    const outcome = await ownerDocumentOutcome(artifact, provider);

    expect(outcome.text).toContain('Lesson 2');
    expect(outcome.stats).toMatchObject({ pages: 2, imageCount: 2 });
    expect(
      outcome.images.map(({ key, pageNumber, mimeType }) => [key, pageNumber, mimeType]),
    ).toEqual([
      ['img-1', 1, 'image/webp'],
      ['img-2', 2, 'image/webp'],
    ]);
    const first = await sharp(decodeMediaAssetData(outcome.images[0]!.data)).metadata();
    expect(first).toMatchObject({ format: 'webp', width: 2048 });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('are kept up to the limit, and the rest is reported', async () => {
    const provider = getDocumentExtractorProvider('unpdf')!;
    const image = { width: 8, height: 8 };
    const buffer = pdfWithImages(
      Array.from({ length: images.MAX_DOCUMENT_IMAGES + 2 }, () => [image]),
    );
    const artifact = await extractWithDocumentProvider(provider, {
      kind: 'document',
      candidates: [provider],
      services: { document: null },
      input: { buffer, mimeType: 'application/pdf' },
    });
    const outcome = await ownerDocumentOutcome(artifact, provider);

    expect(outcome.images).toHaveLength(images.MAX_DOCUMENT_IMAGES);
    expect(outcome.stats.diagnostics).toEqual([
      '2 document image(s) not kept (limit 300, or unreadable)',
    ]);
  });
});

describe('the time a parsing service gets', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A provider that ends only when it is told to. */
  const waits = (signal: AbortSignal | undefined) =>
    new Promise<never>((_, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  it('ends in a failure that is not tried again', async () => {
    const limit = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    const run = withServiceTimeout('mineru', undefined, waits);
    limit.abort(new DOMException('timed out', 'TimeoutError'));

    await expect(run).rejects.toMatchObject({
      message: 'mineru did not finish within 30 minutes',
      retryable: false,
    });
  });

  it('leaves a cancelled run cancelled, and the local parser to its own limit', async () => {
    const cancelled = new Error('deleted');
    await expect(withServiceTimeout('mineru', AbortSignal.abort(cancelled), waits)).rejects.toBe(
      cancelled,
    );
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await withServiceTimeout('unpdf', undefined, async () => undefined);
    expect(timeout).not.toHaveBeenCalled();
  });
});
