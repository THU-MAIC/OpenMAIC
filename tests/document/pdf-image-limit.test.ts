import { deflateSync } from 'node:zlib';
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

import { MAX_PDF_IMAGE_PIXELS, parsePDF } from '@/lib/pdf/pdf-providers';

interface TestImage {
  width: number;
  height: number;
}

/** A PDF with one line of text and the given images on each page. An image used twice is one object. */
function pdfWith(pages: TestImage[][]): Buffer {
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  const stream = (dictionary: string, data: string) =>
    `<< ${dictionary} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(''); // the page tree, once the pages are known
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const imageIds = new Map<TestImage, number>();
  for (const image of new Set(pages.flat())) {
    const { width, height } = image;
    // An image over the limit gets one row of data: it is not meant to be decoded.
    const rows = width * height > MAX_PDF_IMAGE_PIXELS ? 1 : height;
    const data = deflateSync(Buffer.alloc(width * rows * 3, 120)).toString('latin1');
    imageIds.set(
      image,
      add(
        stream(
          `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
          data,
        ),
      ),
    );
  }
  const pageIds = pages.map((images, index) => {
    const draw = images.map((_, i) => `q 100 0 0 100 ${20 + i * 110} 100 cm /Im${i} Do Q`);
    const content = add(
      stream('', [`BT /F1 12 Tf 20 20 Td (Lesson ${index + 1}) Tj ET`, ...draw].join('\n')),
    );
    const xObjects = images.map((image, i) => `/Im${i} ${imageIds.get(image)} 0 R`).join(' ');
    return add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${content} 0 R /Resources << /Font << /F1 3 0 R >> /XObject << ${xObjects} >> >> >>`,
    );
  });
  objects[1] = `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`;

  let file = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  file += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  file += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(file, 'latin1');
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
    const parsed = await parsePDF(
      { providerId: 'unpdf' },
      pdfWith([[{ width: 40, height: 30 }, OVERSIZED, { width: 50, height: 20 }], [OVERSIZED]]),
    );

    expect(parsed.text).toContain('Lesson 1');
    expect(parsed.text).toContain('Lesson 2');
    expect(parsed.metadata?.pdfImages?.map(({ id, width, height }) => [id, width, height])).toEqual(
      [
        ['img_1', 40, 30],
        ['img_2', 50, 20],
      ],
    );
    // pdf.js itself leaves a trace of the skipped images in the server log.
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('Image exceeded maximum allowed size'),
    );
  });

  it('returns no image for a page whose only image is over the limit', async () => {
    const parsed = await parsePDF({ providerId: 'unpdf' }, pdfWith([[OVERSIZED]]));

    expect(parsed.images).toEqual([]);
    expect(parsed.metadata?.pageCount).toBe(1);
  });

  it('applies the same limit when only the text is read', async () => {
    const parsed = await parsePDF(
      { providerId: 'unpdf', textOnly: true },
      pdfWith([[OVERSIZED, { width: 40, height: 30 }]]),
    );

    expect(parsed.text).toContain('Lesson 1');
    expect(parsed.images).toEqual([]);
  });

  it('releases the decoded images of every page, and still reads one used on several pages', async () => {
    const logo = { width: 60, height: 60 };
    const parsed = await parsePDF(
      { providerId: 'unpdf' },
      pdfWith([[logo], [logo, { width: 40, height: 30 }], [logo]]),
    );

    expect(parsed.metadata?.pdfImages?.map(({ pageNumber, width }) => [pageNumber, width])).toEqual(
      [
        [1, 60],
        [2, 60],
        [2, 40],
        [3, 60],
      ],
    );
    expect(opened).toHaveLength(1);
    const pdf = opened[0] as PdfDocument;
    for (let pageNumber = 1; pageNumber <= 3; pageNumber++) {
      expect([...(await pdf.getPage(pageNumber)).objs]).toEqual([]);
    }
  });
});
