import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { getDocumentProxy as GetDocumentProxy } from 'unpdf';

type PdfDocument = Awaited<ReturnType<typeof GetDocumentProxy>>;

const { opened } = vi.hoisted(() => ({ opened: [] as unknown[] }));

vi.mock('unpdf', async (importOriginal) => {
  const original = await importOriginal<typeof import('unpdf')>();
  return {
    ...original,
    getDocumentProxy: async (...args: Parameters<typeof original.getDocumentProxy>) => {
      const pdf = await original.getDocumentProxy(...args);
      opened.push(pdf);
      return pdf;
    },
  };
});

import {
  MAX_PDF_IMAGE_PIXELS,
  parsePdf,
  type ParsedPdfImage,
} from '@/lib/document/local-parser/pdf';

import { pdfWithImages, type TestImage } from '../helpers/pdf';

/** What the parser process does with a file, here in the test's own process. */
async function parse(pages: TestImage[][], textOnly = false) {
  const images: ParsedPdfImage[] = [];
  const parsed = await parsePdf(
    new Uint8Array(pdfWithImages(pages)),
    { textOnly, derivedImages: false },
    (image) => images.push(image),
  );
  return { ...parsed, images };
}

const OVERSIZED: TestImage = { width: 9000, height: 9000 };

describe('PDF image size limit', () => {
  beforeEach(() => {
    opened.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('leaves room for an A3 page scanned at 600 dpi', () => {
    expect(MAX_PDF_IMAGE_PIXELS).toBeGreaterThan(7016 * 9921);
    expect(MAX_PDF_IMAGE_PIXELS).toBeLessThan(OVERSIZED.width * OVERSIZED.height);
  });

  it('skips an image over the limit and keeps the text and the other images', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const parsed = await parse([
      [{ width: 40, height: 30 }, OVERSIZED, { width: 50, height: 20 }],
      [OVERSIZED],
    ]);

    expect(parsed.text).toContain('Lesson 1');
    expect(parsed.text).toContain('Lesson 2');
    expect(parsed.images.map(({ width, height }) => [width, height])).toEqual([
      [40, 30],
      [50, 20],
    ]);
    // pdf.js itself leaves a trace of the skipped images in the server log.
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('Image exceeded maximum allowed size'),
    );
  });

  it('returns no image for a page whose only image is over the limit', async () => {
    const parsed = await parse([[OVERSIZED]]);

    expect(parsed.images).toEqual([]);
    expect(parsed.pageCount).toBe(1);
  });

  it('applies the same limit when only the text is read', async () => {
    const parsed = await parse([[OVERSIZED, { width: 40, height: 30 }]], true);

    expect(parsed.text).toContain('Lesson 1');
    expect(parsed.images).toEqual([]);
  });

  it('releases the decoded images of every page, and still reads one used on several pages', async () => {
    const logo = { width: 60, height: 60 };
    const parsed = await parse([[logo], [logo, { width: 40, height: 30 }], [logo]]);

    expect(parsed.images.map(({ pageNumber, width }) => [pageNumber, width])).toEqual([
      [1, 60],
      [2, 60],
      [2, 40],
      [3, 60],
    ]);
    expect(opened).toHaveLength(1);
    const pdf = opened[0] as PdfDocument;
    for (let pageNumber = 1; pageNumber <= 3; pageNumber++) {
      expect([...(await pdf.getPage(pageNumber)).objs]).toEqual([]);
    }
  });
});
