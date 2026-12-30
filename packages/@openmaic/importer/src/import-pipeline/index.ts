/**
 * High-level entry points converting parsed presentation JSON into OpenMAIC
 * canvas `Slide[]` documents.
 *
 * `parsedToSlides` accepts pre-parsed presentation JSON; `importPptx` runs
 * ZIP parsing, presentation assembly, and slide conversion end to end.
 *
 * Upload errors are swallowed per asset so original data URLs remain intact;
 * `Promise.allSettled` ensures a rejected upload never aborts the import.
 */
import { normalizeSlideWith, type Slide } from '@openmaic/dsl';
import type { Output } from '../adapter/types';
import { parseZip } from '../parser/ZipParser';
import { buildPresentation } from '../model/Presentation';
import { toPptxtojsonFormat } from '../adapter/toPptxtojson';
import type { ImportContext, ImportWarning } from './types';
import { transformParsedToSlides } from './transformParsedToSlides';
import { createMockImportContext } from './mockContext';
import { createMediaUploader } from '../utils/mediaWebConvert';

/**
 * Fallback viewport width in CSS pixels when the parsed deck lacks usable
 * slide dimensions (`json.size.width <= 0`). Valid decks derive their own
 * canvas width from `json.size.width * ratio` (e.g., 1280 for 16:9, 960 for 4:3).
 */
const FALLBACK_VIEWPORT_SIZE = 1280;

export type OssUpload = (blob: Blob, filename: string, dir?: string) => Promise<string>;

export interface ImportPptxOptions {
  /**
   * Optional media uploader returning a persistent URL for images, audio, and
   * video. When omitted, images stay as data URLs and media uses object URLs.
   */
  upload?: OssUpload;
  /**
   * Optional degrade-not-fail telemetry callback for partial-fidelity notices
   * (formula fallbacks, unconvertible WMF/EMF media, or dropped elements).
   */
  onWarning?: (warning: ImportWarning) => void;
}

/**
 * Convert pre-parsed presentation JSON into normalized OpenMAIC slides.
 * Resolves once all queued media uploads have settled.
 */
export async function parsedToSlides(
  json: Output,
  options: ImportPptxOptions = {},
): Promise<Slide[]> {
  const baseCtx = createMockImportContext(buildContextOverrides(options.upload, options.onWarning));
  const deckViewportWidth =
    json.size.width > 0 ? json.size.width * baseCtx.ratio : FALLBACK_VIEWPORT_SIZE;
  const ctx: ImportContext = { ...baseCtx, viewportWidth: deckViewportWidth };

  const { slides, uploadTasks } = await transformParsedToSlides(
    json as unknown as Parameters<typeof transformParsedToSlides>[0],
    ctx,
  );

  await Promise.allSettled(uploadTasks);

  return normalizeImportedSlides(slides, options.onWarning);
}

const normalizeImportedSlide = normalizeSlideWith({
  onInvalid: 'drop',
  onDropped: (_element, error) => {
    console.warn(
      `[@openmaic/importer] dropping element that fails DSL normalization: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  },
});

export function normalizeImportedSlides(
  slides: Slide[],
  onWarning?: (warning: ImportWarning) => void,
): Slide[] {
  if (!onWarning) return slides.map(normalizeImportedSlide);
  return slides.map((slide, slideIndex) =>
    normalizeSlideWith({
      onInvalid: 'drop',
      onDropped: (element, error) => {
        console.warn(
          `[@openmaic/importer] dropping element that fails DSL normalization: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        try {
          onWarning({
            code: 'element-dropped',
            slideIndex,
            message: `A ${String((element as { type?: string }).type ?? 'unknown')} element failed DSL normalization and was dropped: ${
              error instanceof Error ? error.message : String(error)
            }`,
          });
        } catch (sinkErr) {
          console.error('[@openmaic/importer] onWarning sink threw (ignored):', sinkErr);
        }
      },
    })(slide),
  );
}

/** Parse a `.pptx` archive and convert it into normalized OpenMAIC slides. */
export async function importPptx(
  input: File | Blob | ArrayBuffer,
  options: ImportPptxOptions = {},
): Promise<Slide[]> {
  const buffer = await toArrayBuffer(input);
  const files = await parseZip(buffer);
  const presentation = buildPresentation(files);
  const json = await toPptxtojsonFormat(
    presentation,
    files,
    'base64',
    options.upload && createMediaUploader(options.upload),
  );
  return parsedToSlides(json, options);
}

function buildContextOverrides(
  upload: OssUpload | undefined,
  onWarning?: (warning: ImportWarning) => void,
): Partial<ImportContext> {
  const overrides: Partial<ImportContext> = {};
  if (upload) {
    overrides.uploadBase64Image = async (base64, filename, dir) => {
      const blob = await dataUrlToBlob(base64);
      return upload(blob, filename, dir);
    };
    overrides.uploadBlobMedia = (blob, filename, dir) => upload(blob, filename, dir);
  }
  if (onWarning) overrides.onWarning = onWarning;
  return overrides;
}

async function toArrayBuffer(input: File | Blob | ArrayBuffer): Promise<ArrayBuffer> {
  if (input instanceof ArrayBuffer) return input;
  return input.arrayBuffer();
}

async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const response = await fetch(dataUrl);
  return response.blob();
}

export type { ImportContext, ImportWarning, TransformResult } from './types';
export { transformParsedToSlides } from './transformParsedToSlides';
export { createMockImportContext } from './mockContext';
export type { Output } from '../adapter/types';
