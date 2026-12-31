import sharp from 'sharp';
import { extractImages, getDocumentProxy, getResolvedPDFJS } from 'unpdf';

import { createLogger } from '@/lib/logger';
import { MAX_DOCUMENT_IMAGES, prepareDerivedImage } from '../extractors/images';

const log = createLogger('LocalParser');

/**
 * The largest image, in pixels, the built-in parser decodes. An A3 page scanned
 * at 600 dpi is 7016 x 9921, about 69.6 million; the rest is room for a scan
 * slightly larger than the paper.
 */
export const MAX_PDF_IMAGE_PIXELS = 75_000_000;

export interface ParsedPdfImage {
  pageNumber: number;
  width: number;
  height: number;
  /** The image file as a data URL. */
  src: string;
}

type PDFDocumentProxy = Awaited<ReturnType<typeof getDocumentProxy>>;
type RawImage = Awaited<ReturnType<typeof extractImages>>[number];

/** A soft mask's images describe opacity. The same image can also be drawn visibly. */
async function visibleImages(
  page: Awaited<ReturnType<PDFDocumentProxy['getPage']>>,
  images: RawImage[],
) {
  if (!images.length) return images;

  // PDF.js caches the operator list already read by unpdf. Match each paint in
  // order by key, since unpdf skips images it cannot decode.
  const { OPS } = await getResolvedPDFJS();
  const { fnArray, argsArray } = await page.getOperatorList();
  const visible: RawImage[] = [];
  let maskDepth = 0;
  let next = 0;
  for (let i = 0; i < fnArray.length && next < images.length; i++) {
    const op = fnArray[i];
    if (op === OPS.beginGroup) {
      if (maskDepth || argsArray[i][0]?.smask) maskDepth++;
    } else if (op === OPS.endGroup && maskDepth) {
      maskDepth--;
    } else if (op === OPS.paintImageXObject && argsArray[i][0] === images[next].key) {
      if (!maskDepth) visible.push(images[next]);
      next++;
    }
  }
  return next === images.length ? visible : images;
}

async function pngDataUrl(image: RawImage): Promise<string> {
  const { width, height, channels } = image;
  const png = await sharp(Buffer.from(image.data), { raw: { width, height, channels } })
    .png()
    .toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}

async function derivedDataUrl(image: RawImage): Promise<string | null> {
  const { width, height, channels } = image;
  const prepared = await prepareDerivedImage(Buffer.from(image.data), { width, height, channels });
  return prepared && `data:${prepared.mime};base64,${prepared.buffer.toString('base64')}`;
}

/**
 * The text of all pages, as `extractText(pdf, { mergePages: true })` of unpdf
 * answers it. That reads every page at once, and a long document then needs
 * several times the memory.
 */
async function documentText(pdf: PDFDocumentProxy): Promise<string> {
  // Bytes, because a string that `replace` made from many small parts holds on to
  // many times the memory of its characters.
  const pages: Buffer[] = [];
  let endsInSpace = false;
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const { items } = await page.getTextContent();
    let text = pageNumber > 1 ? '\n' : '';
    for (const item of items) if ('str' in item) text += item.str + (item.hasEOL ? '\n' : '');
    text = text.replace(/\s+/g, ' ');
    if (endsInSpace) text = text.replace(/^ /, '');
    if (text) endsInSpace = text.endsWith(' ');
    pages.push(Buffer.from(text));
    page.cleanup();
    // Shared caches grow with every page read; the page's own cleanup leaves them.
    if (pageNumber % 20 === 0) await pdf.cleanup();
  }
  return Buffer.concat(pages).toString();
}

/**
 * Read a PDF's text and images. Each image goes to `onImage` as soon as it is
 * ready, so the images of a long scan are never held together.
 */
export async function parsePdf(
  bytes: Uint8Array,
  options: { textOnly: boolean; derivedImages: boolean },
  onImage: (image: ParsedPdfImage) => void,
): Promise<{ text: string; pageCount: number; imagesSkipped: number }> {
  // pdf.js compares the size an image declares before it decodes the image, and
  // goes on with the rest of the page without it. It writes its own warning to the
  // console for each image it leaves out; it reports nothing we could log here.
  const pdf = await getDocumentProxy(bytes, { maxImageSize: MAX_PDF_IMAGE_PIXELS });
  const text = await documentText(pdf);

  let kept = 0;
  let imagesSkipped = 0;
  for (let pageNumber = 1; !options.textOnly && pageNumber <= pdf.numPages; pageNumber++) {
    let page: Awaited<ReturnType<typeof pdf.getPage>> | undefined;
    let images: RawImage[] = [];
    try {
      page = await pdf.getPage(pageNumber);
      images = await extractImages(pdf, pageNumber);
      images = await visibleImages(page, images);
    } catch (error) {
      log.error(`Failed to extract images from page ${pageNumber}:`, error);
    }
    for (const [index, image] of images.entries()) {
      const { width, height } = image;
      let src: string | null = null;
      if (!options.derivedImages || kept < MAX_DOCUMENT_IMAGES) {
        try {
          src = options.derivedImages ? await derivedDataUrl(image) : await pngDataUrl(image);
        } catch (error) {
          log.error(`Failed to convert image ${index + 1} from page ${pageNumber}:`, error);
        }
      }
      if (src === null) {
        imagesSkipped += 1;
        continue;
      }
      kept += 1;
      onImage({ pageNumber, width, height, src });
    }
    // The page keeps its decoded images until it is cleaned up.
    page?.cleanup();
  }
  return { text, pageCount: pdf.numPages, imagesSkipped };
}

/** The first `maxPages` pages as a PDF of their own; null when the PDF has no more than that. */
export async function firstPdfPages(
  bytes: Uint8Array,
  maxPages: number,
): Promise<Uint8Array | null> {
  const { PDFDocument } = await import('pdf-lib');
  const source = await PDFDocument.load(bytes, { ignoreEncryption: true });
  if (source.getPageCount() <= maxPages) return null;
  const target = await PDFDocument.create();
  const copied = await target.copyPages(
    source,
    Array.from({ length: maxPages }, (_, index) => index),
  );
  for (const page of copied) target.addPage(page);
  return target.save();
}
