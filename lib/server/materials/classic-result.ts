/**
 * The stored result of a course upload from before every upload shared the
 * asset pool's format: one object next to the material's bytes, holding its
 * text and its images. Nothing writes this format any more; its results stay
 * readable.
 */
import type { ParsedDocumentImage } from '@/lib/document/bundle';
import type { OwnerMaterialRecord } from '@/lib/persistence/owner-materials';

import { getMaterialByteStore } from './bytes';

/** What a course reads of one extracted material. */
export interface MaterialExtractionResult {
  version: 1;
  text: string;
  pageCount?: number;
  /** Each image with its bytes as a data URL, or in an older result the extractor's link. */
  images: Array<Omit<ParsedDocumentImage, 'sourceDocumentId'>>;
}

/** The stored result of a material whose extraction is ready. */
export async function readMaterialExtractionResult(
  material: Pick<OwnerMaterialRecord, 'id' | 'extraction'>,
): Promise<MaterialExtractionResult> {
  const resultKey = material.extraction?.resultKey;
  if (material.extraction?.status !== 'ready' || !resultKey) {
    throw new Error(`Material ${material.id} has no stored extraction`);
  }
  const raw = await getMaterialByteStore().get(resultKey);
  const result = JSON.parse(raw.toString('utf8')) as MaterialExtractionResult;
  if (result?.version !== 1 || typeof result.text !== 'string' || !Array.isArray(result.images)) {
    throw new Error('The stored material extraction is not readable');
  }
  return result;
}
