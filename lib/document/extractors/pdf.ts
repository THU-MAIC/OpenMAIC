import { PDF_PROVIDERS } from '@/lib/pdf/constants';
import { parseWithMinerUCloud } from '@/lib/pdf/mineru-cloud';
import { parsePDF, parseWithMinerUDocument } from '@/lib/pdf/pdf-providers';
import type { PDFParserConfig, PDFProviderId } from '@/lib/pdf/types';
import { runServiceCall } from '@/lib/server/service-calls/scope';
import { DOCUMENT_MIME_TYPES } from '../mime';
import { parsedPdfToDocumentArtifact } from '../pdf-compat';
import type { DocumentExtractorInput, DocumentExtractorProvider } from '../types';
import { getDocumentExtractorManifestEntry, type DocumentExtractorManifestEntry } from './manifest';

const UNIFIED_MULTI_FORMAT_PROVIDERS: ReadonlySet<PDFProviderId> = new Set([
  'alidocmind',
  'deepseek-ocr',
  'olive-document',
  'minicpm-ocr',
]);

function requirePdfManifestEntry(providerId: PDFProviderId): DocumentExtractorManifestEntry {
  const entry = getDocumentExtractorManifestEntry(providerId);
  if (!entry) {
    throw new Error(`No document extractor manifest entry for PDF provider "${providerId}"`);
  }
  return entry;
}

function buildPdfParserConfig(
  providerId: PDFProviderId,
  input: DocumentExtractorInput,
): PDFParserConfig {
  const { config } = input;
  return {
    providerId,
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
    allowEnvFallback: config.allowEnvFallback,
    textOnly: config.textOnly,
    derivedImages: config.derivedImages,
    managed: config.managed,
    signal: config.signal,
    onWaiting: config.onWaiting,
  };
}

function dispatchPdfParse(
  providerId: PDFProviderId,
  config: PDFParserConfig,
  input: DocumentExtractorInput,
) {
  if (UNIFIED_MULTI_FORMAT_PROVIDERS.has(providerId)) {
    return parsePDF(config, input.buffer, {
      fileName: input.fileName,
      mimeType: input.mimeType,
    });
  }

  if (providerId === 'mineru-cloud') {
    return parseWithMinerUCloud(config, input.buffer, input.fileName);
  }

  if (providerId === 'mineru') {
    return parseWithMinerUDocument(config, input.buffer, {
      fileName: input.fileName || 'document.pdf',
      mimeType: input.mimeType,
    });
  }

  if (input.mimeType === DOCUMENT_MIME_TYPES.pdf) {
    return parsePDF(config, input.buffer);
  }

  return parseWithMinerUDocument(config, input.buffer, {
    fileName: input.fileName || 'document',
    mimeType: input.mimeType,
  });
}

function createPdfDocumentExtractor(providerId: PDFProviderId): DocumentExtractorProvider {
  return {
    ...requirePdfManifestEntry(providerId),
    async extract(input: DocumentExtractorInput) {
      const parserConfig = buildPdfParserConfig(providerId, input);
      const parsed = await runServiceCall({ kind: 'document', purpose: 'document-parsing' }, () =>
        dispatchPdfParse(providerId, parserConfig, input),
      );
      return parsedPdfToDocumentArtifact(parsed, input);
    },
  };
}

export const pdfDocumentExtractorProviders: DocumentExtractorProvider[] = (
  Object.keys(PDF_PROVIDERS) as PDFProviderId[]
).map((providerId) => createPdfDocumentExtractor(providerId));
