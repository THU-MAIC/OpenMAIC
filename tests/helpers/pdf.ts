/** Small PDF files made as a test needs them. */
import { deflateSync } from 'node:zlib';

import { MAX_PDF_IMAGE_PIXELS } from '@/lib/document/local-parser/pdf';

const stream = (dictionary: string, data: string) =>
  `<< ${dictionary} /Length ${data.length} >>\nstream\n${data}\nendstream`;

function assemble(objects: string[]): Buffer {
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

export interface TestImage {
  width: number;
  height: number;
  /** The compressed pixels, instead of plain grey ones made here. */
  data?: string;
}

/**
 * A PDF with one line of text and the given images on each page. An image used
 * twice is one object.
 */
export function pdfWithImages(pages: TestImage[][]): Buffer {
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(''); // the page tree, once the pages are known
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const imageIds = new Map<TestImage, number>();
  for (const image of new Set(pages.flat())) {
    const { width, height } = image;
    // An image over the limit gets one row of data: it is not meant to be decoded.
    const rows = width * height > MAX_PDF_IMAGE_PIXELS ? 1 : height;
    const data = image.data ?? deflateSync(Buffer.alloc(width * rows * 3, 120)).toString('latin1');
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

  return assemble(objects);
}

/** A PDF of `pages` pages, each with `lines` lines of text: work for the parser. */
export function textPdf(pages: number, lines: number): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const kids: string[] = [];
  for (let page = 1; page <= pages; page++) {
    const text = Array.from(
      { length: lines },
      (_, line) =>
        `1 0 0 1 20 ${(line * 9) % 800} Tm (Page ${page} line ${line} of this lesson) Tj`,
    ).join('\n');
    const content = objects.push(
      stream(
        '/Filter /FlateDecode',
        deflateSync(`BT /F1 8 Tf\n${text}\nET`, { level: 1 }).toString('latin1'),
      ),
    );
    const id = objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${content} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
    );
    kids.push(`${id} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Count ${pages} /Kids [${kids.join(' ')}] >>`;
  return assemble(objects);
}

/** A soft mask paints a transparency group, then the page draws that group visibly too. */
export function pdfWithSoftMask(): Buffer {
  const group = '/Subtype /Form /BBox [0 0 1 1] /Group << /S /Transparency /CS /DeviceGray >>';
  const gray = '/Subtype /Image /ColorSpace /DeviceGray /BitsPerComponent 8 /Height 2';
  return assemble([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R
        /Resources << /ExtGState << /Fade << /SMask << /S /Luminosity /G 5 0 R >> >> >>
                      /XObject << /Figure 8 0 R /Group 6 0 R /Icon 9 0 R >> >> >>`,
    stream(
      '',
      '100 0 0 100 0 0 cm q /Fade gs /Figure Do Q 1 0 0 1 1 0 cm /Group Do 1 0 0 1 1 0 cm /Icon Do',
    ),
    stream(
      `${group} /Resources << /XObject << /Nested 6 0 R /Gray 7 0 R >> >>`,
      '/Nested Do /Gray Do',
    ),
    stream(`${group} /Resources << /XObject << /Gray 7 0 R >> >>`, '/Gray Do'),
    stream(`${gray} /Width 2`, '\x00\xff\xff\x00'),
    stream(`${gray} /Width 3`, 'abcdef'),
    stream(`${gray} /Width 2 /SMask 7 0 R`, 'abcd'),
  ]);
}
