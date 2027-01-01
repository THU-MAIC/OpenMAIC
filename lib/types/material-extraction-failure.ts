import { MEDIA_MAX_DURATION_SEC } from './media-limits';

/** Public, user-facing extraction reasons. Missing/unknown codes mean generic failure. */
export const MATERIAL_EXTRACTION_REASON_CODES = [
  'storage_full',
  'source_unavailable',
  'service_unavailable',
  'media_too_long',
  'no_text_extracted',
  'pptx_no_text',
  'processing_interrupted',
  'too_many_pages',
  'pages_failed',
  'too_complex',
  'service_unreachable',
  'service_credentials',
  'file_unreadable',
  'refused',
] as const;

export type MaterialExtractionReasonCode = (typeof MATERIAL_EXTRACTION_REASON_CODES)[number];

/** What the materials API says of each reason: fixed text, never a parser's or a service's own. */
const FAILURE_MESSAGES: Record<MaterialExtractionReasonCode, string> = {
  storage_full: 'There is not enough storage for the extracted text and images',
  source_unavailable: 'The original file could not be read; upload it again',
  service_unavailable: 'No parsing service is configured for this file type',
  media_too_long: 'The audio or video is too long',
  no_text_extracted: 'No usable text was found in the file',
  pptx_no_text: 'The presentation has no editable text or speaker notes',
  processing_interrupted: 'The extraction did not finish; try again',
  too_many_pages: 'The document has more pages than the parsing service accepts',
  pages_failed: 'Some pages of the document could not be parsed; try again',
  too_complex: 'Reading the file takes more memory or time than the server allows; split the file',
  service_unreachable:
    'The parsing service could not be reached or did not finish in time; try again',
  service_credentials:
    'The parsing service refused the configured key or its quota is used up; ask an administrator',
  file_unreadable: 'The file is damaged or password-protected',
  refused: 'This file cannot be used',
};

export function extractionFailureMessage(code: MaterialExtractionReasonCode | undefined): string {
  return code ? FAILURE_MESSAGES[code] : 'The file could not be processed';
}

/**
 * How a source was read when its configured parsing service failed: by the
 * parser built into the server, which can miss scanned pages and formulas.
 */
export interface MaterialExtractionFallback {
  /** The service that failed. */
  service: string;
  reasonCode?: MaterialExtractionReasonCode;
}

export function extractionReasonCodeOf(value: unknown): MaterialExtractionReasonCode | undefined {
  return typeof value === 'string' &&
    (MATERIAL_EXTRACTION_REASON_CODES as readonly string[]).includes(value)
    ? (value as MaterialExtractionReasonCode)
    : undefined;
}

/**
 * The numbers a failure's explanation states: a document's page count and
 * limit, or the physical page range that failed. Never provider text.
 */
export interface MaterialExtractionReasonValues {
  pages?: number;
  maxPages?: number;
  firstPage?: number;
  lastPage?: number;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** A stored or received value as the reason's values: positive counts of a reason that has them. */
export function extractionReasonValuesOf(
  code: MaterialExtractionReasonCode | undefined,
  value: unknown,
): MaterialExtractionReasonValues | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (code === 'pages_failed') {
    const firstPage = count((value as { firstPage?: unknown }).firstPage);
    const lastPage = count((value as { lastPage?: unknown }).lastPage);
    if (firstPage === undefined && lastPage === undefined) return undefined;
    return { ...(firstPage ? { firstPage } : {}), ...(lastPage ? { lastPage } : {}) };
  }
  if (code !== 'too_many_pages') return undefined;
  const pages = count((value as { pages?: unknown }).pages);
  const maxPages = count((value as { maxPages?: unknown }).maxPages);
  if (pages === undefined && maxPages === undefined) return undefined;
  return { ...(pages ? { pages } : {}), ...(maxPages ? { maxPages } : {}) };
}

/**
 * Which explanation of a failure to show, and the values it interpolates:
 * the copy key under `workspace.knowledgeBase.failure.<code>`. A page limit
 * the service did not state picks wording without the missing number.
 */
export function extractionFailureDescription(
  code: MaterialExtractionReasonCode,
  values?: MaterialExtractionReasonValues,
): {
  key: 'description' | 'descriptionWithoutCount' | 'descriptionWithoutLimit';
  values: Record<string, number>;
} {
  if (code === 'media_too_long') {
    // The extractor's own limit, so the explanation cannot drift from it.
    return { key: 'description', values: { minutes: MEDIA_MAX_DURATION_SEC / 60 } };
  }
  if (code === 'pages_failed') {
    const { firstPage, lastPage } = values ?? {};
    if (!firstPage || !lastPage || firstPage > lastPage)
      return { key: 'descriptionWithoutCount', values: {} };
    return { key: 'description', values: { firstPage, lastPage } };
  }
  if (code === 'too_many_pages') {
    const { pages, maxPages } = values ?? {};
    if (!maxPages) return { key: 'descriptionWithoutLimit', values: {} };
    if (!pages || pages <= maxPages)
      return { key: 'descriptionWithoutCount', values: { maxPages } };
    return { key: 'description', values: { pages, maxPages } };
  }
  return { key: 'description', values: {} };
}
