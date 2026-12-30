import { selectDocumentExtractorProvider } from './extractors/registry';
import type { DocumentArtifact, DocumentExtractorInput } from './types';

/**
 * Dispatches a document extraction request to the matching extractor provider
 * resolved from the input MIME type and optional preferred provider ID.
 */
export async function extractDocument(input: DocumentExtractorInput): Promise<DocumentArtifact> {
  const extractor = selectDocumentExtractorProvider({
    mimeType: input.mimeType,
    preferredProviderId: input.config.providerId,
  });
  return extractor.extract(input);
}
