/**
 * Olive document parsing: `POST /pdf/parse` with the file, answered in one
 * response (up to several minutes for a long document) with a result per file:
 * `md_content`, `content_list` and `images`, as `extractMinerUResult` reads them.
 */
import { createLogger } from '@/lib/logger';
import {
  MaterialSourceRefusedError,
  ServiceStatusError,
} from '@/lib/server/material-extraction/errors';
import { providerFetch } from '@/lib/server/provider-fetch';
import type { ParsedPdfContent } from '@/lib/types/pdf';

import { PDF_PROVIDERS } from './constants';
import { extractMinerUResult } from './mineru-parser';
import type { PDFParserConfig } from './types';

const log = createLogger('OliveDocument');

/** The service takes no document over this many pages. */
const MAX_PAGES = 200;

export async function parseWithOliveDocument(
  config: PDFParserConfig,
  document: Buffer,
  options?: { fileName?: string; mimeType?: string },
): Promise<ParsedPdfContent> {
  const form = new FormData();
  form.set('model', 'olive-document');
  form.set(
    'files',
    new Blob([new Uint8Array(document)], { type: options?.mimeType ?? 'application/pdf' }),
    options?.fileName || 'document.pdf',
  );
  const baseUrl = config.baseUrl || PDF_PROVIDERS['olive-document'].baseUrl;
  const response = await providerFetch(
    `${baseUrl}/pdf/parse`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.apiKey}` },
      body: form,
      signal: config.signal,
    },
    { allowLocalNetworks: config.managed ? true : undefined, rejectRedirects: true },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as
      | { error?: { code?: string } }
      | undefined;
    const code = body?.error?.code;
    log.error(`Parsing failed [status=${response.status}, code=${code}]`);
    if (code === 'pdf_too_many_pages') {
      throw new MaterialSourceRefusedError(
        `Olive refused the document: more than ${MAX_PAGES} pages`,
        { reasonCode: 'too_many_pages', reasonValues: { maxPages: MAX_PAGES } },
      );
    }
    throw new ServiceStatusError(
      `Olive document parsing failed (${response.status})${code ? `: ${code}` : ''}`,
      response.status,
    );
  }
  const { results } = (await response.json()) as {
    results?: Record<string, Record<string, unknown>>;
  };
  const result = results && Object.values(results)[0];
  if (!result) throw new Error('Olive document parsing returned no result');
  const parsed = extractMinerUResult(result);
  return { ...parsed, metadata: { ...parsed.metadata!, parser: 'olive-document' } };
}
