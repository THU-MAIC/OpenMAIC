import type {
  DocumentExtractorCapabilities,
  DocumentExtractorProvider,
  DocumentExtractorProviderId,
} from '../types';
import { pdfDocumentExtractorProviders } from './pdf';
import { pptxDocumentExtractorProvider } from './pptx';
import { textDocumentExtractorProvider } from './text';

const REGISTERED_PROVIDERS: readonly DocumentExtractorProvider[] = [
  textDocumentExtractorProvider,
  pptxDocumentExtractorProvider,
  ...pdfDocumentExtractorProviders,
];

const PROVIDERS_BY_ID: ReadonlyMap<DocumentExtractorProviderId, DocumentExtractorProvider> =
  new Map(REGISTERED_PROVIDERS.map((provider) => [provider.id, provider]));

function satisfiesCapabilities(
  provider: DocumentExtractorProvider,
  required?: Partial<DocumentExtractorCapabilities>,
): boolean {
  if (!required) {
    return true;
  }
  for (const [key, isRequired] of Object.entries(required)) {
    if (isRequired && !provider.capabilities[key as keyof DocumentExtractorCapabilities]) {
      return false;
    }
  }
  return true;
}

function matchesRequest(
  provider: DocumentExtractorProvider,
  normalizedMimeType: string,
  requiredCapabilities?: Partial<DocumentExtractorCapabilities>,
): boolean {
  return (
    provider.supportedMimeTypes.includes(normalizedMimeType) &&
    satisfiesCapabilities(provider, requiredCapabilities)
  );
}

export function getDocumentExtractorProviders(): DocumentExtractorProvider[] {
  return [...REGISTERED_PROVIDERS];
}

export function getDocumentExtractorProvider(
  providerId: DocumentExtractorProviderId,
): DocumentExtractorProvider | undefined {
  return PROVIDERS_BY_ID.get(providerId);
}

export function selectDocumentExtractorProvider(options: {
  mimeType: string;
  preferredProviderId?: DocumentExtractorProviderId;
  requiredCapabilities?: Partial<DocumentExtractorCapabilities>;
}): DocumentExtractorProvider {
  const normalizedMimeType = options.mimeType.toLowerCase();

  if (options.preferredProviderId) {
    const preferred = PROVIDERS_BY_ID.get(options.preferredProviderId);
    if (!preferred) {
      throw new Error(`Unknown document extractor provider: ${options.preferredProviderId}`);
    }
    if (!matchesRequest(preferred, normalizedMimeType, options.requiredCapabilities)) {
      throw new Error(
        `Document extractor "${preferred.id}" does not support MIME type "${options.mimeType}" with the requested capabilities`,
      );
    }
    return preferred;
  }

  for (const provider of REGISTERED_PROVIDERS) {
    if (matchesRequest(provider, normalizedMimeType, options.requiredCapabilities)) {
      return provider;
    }
  }

  throw new Error(
    `No document extractor supports MIME type "${options.mimeType}" with the requested capabilities`,
  );
}
