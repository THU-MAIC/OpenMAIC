/**
 * Browser-safe extractor manifest (RFC #1153 part 1).
 *
 * Every document and media extractor's METADATA as plain data only. The two
 * client pages (`app/page.tsx`, `app/generation-preview/page.tsx`) need the
 * expected-extractor identity and version for the derivation cache
 * (`resolveExpectedExtractor` / `extractorVersionFor` in
 * `lib/document/extraction-cache.ts`) — they must NOT drag the provider
 * IMPLEMENTATIONS (and their server-only dependency chains: `sharp`,
 * `@alicloud/*`, `child_process`, `fs`, `net`) into the client bundle.
 *
 * The provider implementation modules (`text.ts`, `pdf.ts`, `media.ts`) spread
 * their own entry from this manifest (`...entry, extract: ...`), so the
 * metadata the client reads is the SAME metadata the server registry serves —
 * one authoritative definition, and drift is impossible by construction. The
 * sync test in `tests/document/extractor-registry.test.ts` still pins both
 * directions: every registered provider has an exact manifest entry and the
 * manifest declares no orphan entries.
 *
 * BROWSER-SAFE BY CONSTRUCTION: imports only plain-data/type modules
 * (`../mime`, `../types`). No imports from provider implementation files, no
 * Node-only imports, no transitive heaviness — `tests/document/extractor-manifest.test.ts`
 * guards this contract against future edits.
 */
import {
  ALIDOCMIND_MEDIA_MIMES,
  ALIDOCMIND_MIMES,
  DEEPSEEK_OCR_MIMES,
  DOCUMENT_MIME_TYPES,
  MINERU_CLOUD_MIMES,
  MINERU_SELFHOST_MIMES,
  MINICPM_OCR_MIMES,
  OLIVE_DOCUMENT_MIMES,
  PLAIN_TEXT_MIMES,
  LOCAL_PPTX_MIMES,
  LOCAL_FFMPEG_MEDIA_MIMES,
} from '../mime';
import type { DocumentExtractorCapabilities, MediaExtractorCapabilities } from '../types';

/** One document extractor's metadata, exactly as the server registry serves it. */
export interface DocumentExtractorManifestEntry {
  id: string;
  displayName: string;
  version: string;
  supportedMimeTypes: readonly string[];
  capabilities: DocumentExtractorCapabilities;
  /**
   * Whether extraction calls a service the operator must configure (a
   * server-providers.yml `pdf` entry or `PDF_*` env). Self-contained
   * extractors run in-process and are always available.
   */
  requiresServiceConfig: boolean;
}

/** One media extractor's metadata, exactly as the server registry serves it. */
export interface MediaExtractorManifestEntry {
  id: string;
  displayName: string;
  version: string;
  supportedMimeTypes: readonly string[];
  capabilities: MediaExtractorCapabilities;
  /**
   * Whether transcribing an audio track needs a server ASR provider. Such an
   * extractor can still read a video without an audio track (keyframes only).
   */
  requiresServerASR: boolean;
}

/**
 * Document extractor metadata. Insertion order IS the auto-selection order and
 * must stay identical to the registry's provider order. The server may
 * prioritize the workspace's configured service before trying these defaults.
 */
const DOCUMENT_EXTRACTOR_MANIFEST: Record<string, DocumentExtractorManifestEntry> = {
  'plain-text': {
    id: 'plain-text',
    displayName: 'Plain Text',
    version: '1',
    supportedMimeTypes: PLAIN_TEXT_MIMES,
    requiresServiceConfig: false,
    capabilities: {
      text: true,
      images: false,
      tables: false,
      formulas: false,
      layout: false,
      ocr: false,
      async: false,
    },
  },
  'local-pptx': {
    id: 'local-pptx',
    displayName: 'Local PPTX',
    version: '1',
    supportedMimeTypes: LOCAL_PPTX_MIMES,
    requiresServiceConfig: false,
    capabilities: {
      text: true,
      images: false,
      tables: false,
      formulas: false,
      layout: false,
      ocr: false,
      async: false,
    },
  },
  unpdf: {
    id: 'unpdf',
    displayName: 'unpdf',
    version: '1',
    supportedMimeTypes: [DOCUMENT_MIME_TYPES.pdf],
    requiresServiceConfig: false,
    capabilities: {
      text: true,
      images: true,
      tables: false,
      formulas: false,
      layout: false,
      ocr: false,
      async: false,
    },
  },
  mineru: {
    id: 'mineru',
    displayName: 'MinerU',
    version: '1',
    supportedMimeTypes: MINERU_SELFHOST_MIMES,
    requiresServiceConfig: true,
    capabilities: {
      text: true,
      images: true,
      tables: true,
      formulas: true,
      layout: true,
      ocr: true,
      async: false,
    },
  },
  'mineru-cloud': {
    id: 'mineru-cloud',
    displayName: 'MinerU (Cloud)',
    version: '1',
    supportedMimeTypes: MINERU_CLOUD_MIMES,
    requiresServiceConfig: true,
    capabilities: {
      text: true,
      images: true,
      tables: true,
      formulas: true,
      layout: true,
      ocr: true,
      async: true,
    },
  },
  alidocmind: {
    id: 'alidocmind',
    displayName: 'AliDocMind',
    version: '1',
    supportedMimeTypes: ALIDOCMIND_MIMES,
    requiresServiceConfig: true,
    capabilities: {
      text: true,
      images: true,
      tables: true,
      formulas: true,
      layout: true,
      ocr: true,
      async: true,
    },
  },
  'minicpm-ocr': {
    id: 'minicpm-ocr',
    displayName: 'MiniCPM-OCR',
    version: '1',
    supportedMimeTypes: MINICPM_OCR_MIMES,
    requiresServiceConfig: true,
    capabilities: {
      text: true,
      // The parser returns Markdown (tables and formulas included), not
      // extracted image files.
      images: false,
      tables: true,
      formulas: true,
      layout: true,
      ocr: true,
      async: true,
    },
  },
  'deepseek-ocr': {
    id: 'deepseek-ocr',
    displayName: 'DeepSeek OCR',
    version: '1',
    supportedMimeTypes: DEEPSEEK_OCR_MIMES,
    requiresServiceConfig: true,
    capabilities: {
      text: true,
      images: true,
      tables: true,
      formulas: true,
      layout: true,
      ocr: true,
      async: false,
    },
  },
  'olive-document': {
    id: 'olive-document',
    displayName: 'Olive',
    version: '1',
    supportedMimeTypes: OLIVE_DOCUMENT_MIMES,
    requiresServiceConfig: true,
    capabilities: {
      text: true,
      images: true,
      tables: true,
      formulas: true,
      layout: true,
      ocr: true,
      async: false,
    },
  },
};

/** Media extractor metadata (audio/video path). */
const MEDIA_EXTRACTOR_MANIFEST: Record<string, MediaExtractorManifestEntry> = {
  alidocmind: {
    id: 'alidocmind',
    displayName: 'AliDocMind',
    version: '2',
    supportedMimeTypes: ALIDOCMIND_MEDIA_MIMES,
    requiresServerASR: false,
    capabilities: {
      transcript: true,
      keyframes: true,
      synopsis: true,
      ocr: true,
      async: true,
    },
  },
  'local-ffmpeg': {
    id: 'local-ffmpeg',
    displayName: 'Local ffmpeg',
    version: '1',
    supportedMimeTypes: LOCAL_FFMPEG_MEDIA_MIMES,
    requiresServerASR: true,
    capabilities: {
      transcript: true,
      keyframes: true,
      synopsis: false,
      ocr: false,
      async: false,
    },
  },
};

export function getDocumentExtractorManifestEntries(): DocumentExtractorManifestEntry[] {
  return Object.values(DOCUMENT_EXTRACTOR_MANIFEST);
}

export function getDocumentExtractorManifestEntry(
  providerId: string,
): DocumentExtractorManifestEntry | undefined {
  return DOCUMENT_EXTRACTOR_MANIFEST[providerId];
}

export function getMediaExtractorManifestEntries(): MediaExtractorManifestEntry[] {
  return Object.values(MEDIA_EXTRACTOR_MANIFEST);
}

export function getMediaExtractorManifestEntry(
  providerId: string,
): MediaExtractorManifestEntry | undefined {
  return MEDIA_EXTRACTOR_MANIFEST[providerId];
}

/**
 * Client-safe mirror of `selectDocumentExtractorProvider` in
 * `lib/document/extractors/registry.ts`, operating on manifest entries only so
 * the derivation cache can resolve the expected extractor without importing
 * the provider implementations. Behavior is pinned identical to the registry's
 * selection by the sync test in `tests/document/extractor-registry.test.ts`.
 */
export function selectDocumentExtractorManifestEntry(options: {
  mimeType: string;
  preferredProviderId?: string;
  requiredCapabilities?: Partial<DocumentExtractorCapabilities>;
}): DocumentExtractorManifestEntry {
  const normalizedMimeType = options.mimeType.toLowerCase();
  const supportsRequest = (entry: DocumentExtractorManifestEntry) =>
    entry.supportedMimeTypes.includes(normalizedMimeType) &&
    Object.entries(options.requiredCapabilities ?? {}).every(
      ([capability, required]) =>
        !required || entry.capabilities[capability as keyof DocumentExtractorCapabilities],
    );

  if (options.preferredProviderId) {
    const preferred = getDocumentExtractorManifestEntry(options.preferredProviderId);
    if (!preferred) {
      throw new Error(`Unknown document extractor provider: ${options.preferredProviderId}`);
    }
    if (!supportsRequest(preferred)) {
      throw new Error(
        `Document extractor "${preferred.id}" does not support MIME type "${options.mimeType}" with the requested capabilities`,
      );
    }
    return preferred;
  }

  const entry = getDocumentExtractorManifestEntries().find(supportsRequest);
  if (!entry) {
    throw new Error(
      `No document extractor supports MIME type "${options.mimeType}" with the requested capabilities`,
    );
  }
  return entry;
}

/**
 * Client-safe mirror of `selectMediaExtractorProvider` in
 * `lib/document/extractors/media-registry.ts` (see
 * `selectDocumentExtractorManifestEntry` for why this exists).
 */
export function selectMediaExtractorManifestEntry(options: {
  mimeType: string;
  preferredProviderId?: string;
  requiredCapabilities?: Partial<MediaExtractorCapabilities>;
}): MediaExtractorManifestEntry {
  const normalizedMimeType = options.mimeType.toLowerCase();
  const supportsRequest = (entry: MediaExtractorManifestEntry) =>
    entry.supportedMimeTypes.includes(normalizedMimeType) &&
    Object.entries(options.requiredCapabilities ?? {}).every(
      ([capability, required]) =>
        !required || entry.capabilities[capability as keyof MediaExtractorCapabilities],
    );

  if (options.preferredProviderId) {
    const preferred = getMediaExtractorManifestEntry(options.preferredProviderId);
    if (!preferred) {
      throw new Error(`Unknown media extractor provider: ${options.preferredProviderId}`);
    }
    if (!supportsRequest(preferred)) {
      throw new Error(
        `Media extractor "${preferred.id}" does not support MIME type "${options.mimeType}" with the requested capabilities`,
      );
    }
    return preferred;
  }

  const entry = getMediaExtractorManifestEntries().find(supportsRequest);
  if (!entry) {
    throw new Error(
      `No media extractor supports MIME type "${options.mimeType}" with the requested capabilities`,
    );
  }
  return entry;
}
