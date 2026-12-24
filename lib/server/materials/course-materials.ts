/**
 * What a course reads of one extracted material: its text and its images, as
 * the document bundle takes them, whichever format the extraction is stored in.
 *
 * - An extraction in the asset pool (`extraction_result`: a text entry and
 *   image derivatives with entries of their own) is put back together here.
 *   Its text names a derivative as `material:<id>`; a course numbers its
 *   images, so those references become the image's number.
 * - One from before uploads shared that format is one stored object, read as
 *   it always was (`./classic-result.ts`).
 */
import sharp from 'sharp';

import { materialMediaKind, type OwnerMaterialRecord } from '@/lib/persistence/owner-materials';

import { readMaterialExtractionResult, type MaterialExtractionResult } from './classic-result';
import { readOwnerMaterialBytes } from './owner-material-bytes';
import { readOwnerMaterialText } from './owner-material-text';

/** Images read at once. */
const IMAGE_READS = 8;

/**
 * A recording's text for a course. The stored text gives each segment its
 * start and end to the millisecond, for tools that cite them; a course shares
 * one text budget among its materials, so it gets the start to the second.
 */
export function courseMediaText(text: string): string {
  const compact = text
    .replace(
      /^\[(\d{2,}):(\d\d):(\d\d)\.\d{3}(?: - [\d:.]+)?\] /gm,
      (_marker, hours: string, minutes: string, seconds: string) =>
        hours === '00' ? `[${minutes}:${seconds}] ` : `[${hours}:${minutes}:${seconds}] `,
    )
    .replace(/\n\n(?=\[\d\d:)/g, '\n')
    .replace(/^(## (?:Transcript|Keyframes))\n(?=\[)/gm, '$1\n\n');
  return compact.startsWith('## ') ? compact : `## Transcript\n\n${compact}`;
}

/** The text and images of a material whose extraction has finished. */
export async function readCourseMaterial(
  material: OwnerMaterialRecord,
  { signal, warn }: { signal?: AbortSignal; warn: (message: string) => void },
): Promise<MaterialExtractionResult> {
  const stored = material.extractionResult;
  if (!stored) return readMaterialExtractionResult(material);
  const read = await readOwnerMaterialText({ ...material, extractionResult: stored }, signal);
  if (!read) throw new Error(`The extracted text of material ${material.id} is not readable`);
  // The keyframes of a recording are its owner's materials; a course gets
  // what they show as text.
  if (materialMediaKind(material.mime) === 'media') {
    return { version: 1, text: courseMediaText(read.text), images: [] };
  }

  const images: MaterialExtractionResult['images'] = [];
  const numbers = new Map<string, string>();
  for (let at = 0; at < stored.derivatives.length; at += IMAGE_READS) {
    signal?.throwIfAborted();
    const batch = stored.derivatives.slice(at, at + IMAGE_READS);
    const loaded = await Promise.all(
      batch.map((image) =>
        readOwnerMaterialBytes({
          id: image.id,
          ownerId: material.ownerId,
          assetId: image.assetId,
          ossKey: '',
          sha256: image.sha256,
        }).catch(() => null),
      ),
    );
    for (const [index, bytes] of loaded.entries()) {
      const image = batch[index]!;
      if (!bytes) {
        warn(`Material ${material.id}: image ${image.id} is not readable; left out`);
        continue;
      }
      const id = `img_${images.length + 1}`;
      numbers.set(image.id, id);
      images.push({
        id,
        src: `data:${image.mime};base64,${bytes.toString('base64')}`,
        pageNumber: image.pageNumber ?? 1,
        ...(image.description ? { description: image.description } : {}),
        ...(await sizeOf(image, bytes)),
      });
    }
  }
  const pages = stored.stats.pages;
  return {
    version: 1,
    text: read.text.replace(
      /\bmaterial:([\w-]+)/g,
      (reference, id: string) => numbers.get(id) ?? reference,
    ),
    ...(typeof pages === 'number' && pages > 0 ? { pageCount: pages } : {}),
    images,
  };
}

/** The image's size, read from its header for a result stored before sizes were. */
async function sizeOf(
  image: { width?: number; height?: number },
  bytes: Buffer,
): Promise<{ width?: number; height?: number }> {
  if (image.width && image.height) return { width: image.width, height: image.height };
  try {
    const { width, height } = await sharp(bytes).metadata();
    return { width, height };
  } catch {
    return {};
  }
}
