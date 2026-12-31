import { expect, it } from 'vitest';
import sharp from 'sharp';

import { parsePdf, type ParsedPdfImage } from '@/lib/document/local-parser/pdf';
import { pdfWithSoftMask } from '../helpers/pdf';

it.each([false, true])('omits only soft-mask paints (derivedImages: %s)', async (derivedImages) => {
  const images: ParsedPdfImage[] = [];
  const result = await parsePdf(
    new Uint8Array(pdfWithSoftMask()),
    { textOnly: false, derivedImages },
    (image) => images.push(image),
  );

  // Keep the figure, the visible copy of the grayscale mask and the icon with inline alpha.
  expect(images.map((image) => image.width)).toEqual([3, 2, 2]);
  expect(result.imagesSkipped).toBe(0);
  const icon = Buffer.from(images[2].src.split(',')[1], 'base64');
  expect(await sharp(icon).metadata()).toMatchObject({
    format: derivedImages ? 'webp' : 'png',
    hasAlpha: true,
  });
});
