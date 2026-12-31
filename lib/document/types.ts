import type { ASRModelConfig } from '@/lib/audio/types';

export type DocumentExtractorProviderId = string;
export type MediaExtractorProviderId = string;

/** Feature flags advertised by a document extractor provider. */
export interface DocumentExtractorCapabilities {
  text: boolean;
  images: boolean;
  tables: boolean;
  formulas: boolean;
  layout: boolean;
  ocr: boolean;
  async: boolean;
}

/** Feature flags advertised by an audio/video media extractor provider. */
export interface MediaExtractorCapabilities {
  transcript: boolean;
  keyframes: boolean;
  synopsis: boolean;
  ocr: boolean;
  async: boolean;
}

/** Runtime configuration passed to document and media extractors. */
export interface DocumentExtractorConfig {
  providerId: DocumentExtractorProviderId;
  apiKey?: string;
  baseUrl?: string;
  /** Cloud access key ID for credential-signed document providers. */
  accessKeyId?: string;
  /** Cloud access key secret for credential-signed document providers. */
  accessKeySecret?: string;
  /** Permits falling back to server environment credentials in trusted flows. */
  allowEnvFallback?: boolean;
  /**
   * Marks the endpoint as server-configured rather than caller-supplied so
   * private network endpoints can be reached while cloud metadata stays blocked.
   */
  managed?: boolean;
  /** Omits image extraction when the caller only needs textual content. */
  textOnly?: boolean;
  /**
   * Requests derived images directly from the local PDF parser so full-size
   * bitmaps never have to be held in server memory.
   */
  derivedImages?: boolean;
  /** Resolved speech-to-text connection for media extractors that transcribe audio. */
  asr?: ASRModelConfig;
  /** Deferred ASR configuration error surfaced only if transcription is required. */
  asrError?: Error;
  /** Cancellation signal propagated to outbound HTTP requests, polls, and child processes. */
  signal?: AbortSignal;
  /** Invoked with true while queued behind other parse jobs and false once running. */
  onWaiting?: (waiting: boolean) => void;
}

/** Binary payload and metadata supplied to a document extractor. */
export interface DocumentExtractorInput {
  buffer: Buffer;
  fileName?: string;
  fileSize?: number;
  mimeType: string;
  config: DocumentExtractorConfig;
}

/** Binary payload and metadata supplied to a media extractor. */
export interface MediaExtractorInput {
  buffer: Buffer;
  fileName?: string;
  fileSize?: number;
  mimeType: string;
  config: DocumentExtractorConfig;
}

/** Server-side document extractor contract paired with a browser-safe manifest entry. */
export interface DocumentExtractorProvider {
  id: DocumentExtractorProviderId;
  displayName: string;
  supportedMimeTypes: readonly string[];
  capabilities: DocumentExtractorCapabilities;
  /** Whether this extractor relies on a configured server service rather than local parsing. */
  requiresServiceConfig?: boolean;
  /** Version string paired with content identity for extraction artifact caching. */
  version: string;
  extract(input: DocumentExtractorInput): Promise<DocumentArtifact>;
}

/** Server-side audio/video extractor contract paired with a browser-safe manifest entry. */
export interface MediaExtractorProvider {
  id: MediaExtractorProviderId;
  displayName: string;
  supportedMimeTypes: readonly string[];
  capabilities: MediaExtractorCapabilities;
  /** Whether extracting an audio track requires a configured server ASR slot. */
  requiresServerASR?: boolean;
  /** Version string paired with content identity for extraction artifact caching. */
  version: string;
  /** Checks optional local or remote prerequisites prior to provider selection. */
  availability?(input: MediaExtractorInput): Promise<{ available: boolean; reason?: string }>;
  extract(input: MediaExtractorInput): Promise<MediaArtifact>;
}

export type DocumentBlockType = 'text' | 'markdown' | 'image' | 'table' | 'formula' | 'layout';

export interface DocumentBlock {
  id: string;
  type: DocumentBlockType;
  text?: string;
  html?: string;
  pageNumber?: number;
  bbox?: { x: number; y: number; width: number; height: number };
  metadata?: Record<string, unknown>;
}

export interface DocumentAsset {
  id: string;
  type: 'image' | 'file';
  mimeType?: string;
  data?: string;
  pageNumber?: number;
  description?: string;
  width?: number;
  height?: number;
  metadata?: Record<string, unknown>;
}

export interface DocumentCitation {
  id: string;
  blockId?: string;
  assetId?: string;
  pageNumber?: number;
  label?: string;
  metadata?: Record<string, unknown>;
}

export interface DocumentDiagnostic {
  severity: 'info' | 'warning' | 'error';
  message: string;
  providerId?: string;
  metadata?: Record<string, unknown>;
}

export type DocumentTransformStatus = 'applied' | 'skipped' | 'partial' | 'failed';

export interface DocumentTransformRecord {
  id: string;
  transformId: string;
  version: string;
  status: DocumentTransformStatus;
  startedAt: string;
  completedAt: string;
  inputBlockCount: number;
  outputBlockCount: number;
  inputAssetCount: number;
  outputAssetCount: number;
  options?: Record<string, unknown>;
  diagnostics?: DocumentDiagnostic[];
}

export interface DocumentArtifact {
  metadata: {
    fileName?: string;
    fileSize?: number;
    mimeType?: string;
    pageCount?: number;
    providerId?: string;
    processingTime?: number;
  };
  blocks: DocumentBlock[];
  assets: DocumentAsset[];
  citations?: DocumentCitation[];
  diagnostics?: DocumentDiagnostic[];
  transforms?: DocumentTransformRecord[];
  providerRaw?: unknown;
}

export interface MediaTranscriptSegment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  speaker?: string;
  confidence?: number;
  metadata?: Record<string, unknown>;
}

export interface MediaKeyframe {
  id: string;
  timeMs: number;
  assetId?: string;
  ocrText?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface MediaArtifact {
  metadata: {
    fileName?: string;
    fileSize?: number;
    mimeType?: string;
    durationMs?: number;
    providerId?: string;
    processingTime?: number;
  };
  transcript?: MediaTranscriptSegment[];
  keyframes?: MediaKeyframe[];
  assets?: DocumentAsset[];
  diagnostics?: DocumentDiagnostic[];
  providerRaw?: unknown;
}

export type ExtractionArtifact = DocumentArtifact | MediaArtifact;

export interface ExtractionError {
  code: string;
  message: string;
  providerId?: string;
  retryable?: boolean;
  metadata?: Record<string, unknown>;
}

export type ExtractionResult =
  | {
      status: 'succeeded';
      artifact: ExtractionArtifact;
      diagnostics?: DocumentDiagnostic[];
    }
  | {
      status: 'failed';
      error: ExtractionError;
      diagnostics?: DocumentDiagnostic[];
    };

export interface ExtractionJob {
  id: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  createdAt: string;
  updatedAt: string;
  result?: ExtractionResult;
  providerId?: string;
  metadata?: Record<string, unknown>;
}
