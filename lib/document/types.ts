import type { ASRModelConfig } from '@/lib/audio/types';
export type DocumentExtractorProviderId = string;

export interface DocumentExtractorCapabilities {
  text: boolean;
  images: boolean;
  tables: boolean;
  formulas: boolean;
  layout: boolean;
  ocr: boolean;
  async: boolean;
}

export interface DocumentExtractorConfig {
  providerId: DocumentExtractorProviderId;
  apiKey?: string;
  baseUrl?: string;
  /** Aliyun AccessKey ID (AliDocMind). */
  accessKeyId?: string;
  /** Aliyun AccessKey Secret (AliDocMind). */
  accessKeySecret?: string;
  /** Allow AliDocMind to use server env credentials (trusted context only). */
  allowEnvFallback?: boolean;
  /**
   * The base URL is server configuration, not caller input: it may reach a
   * local network without ALLOW_LOCAL_NETWORKS (cloud metadata stays refused).
   */
  managed?: boolean;
  /** Skip image extraction when the caller needs text only. */
  textOnly?: boolean;
  /**
   * The caller keeps images as derivatives (`prepareDerivedImage`). The built-in
   * PDF parser then prepares them itself, so full-size images never reach the
   * server's memory; other extractors ignore this.
   */
  derivedImages?: boolean;
  /**
   * The speech recognition connection, resolved by the server from its asr
   * slot, for media extractors that transcribe an audio track.
   */
  asr?: ASRModelConfig;
  /** Speech configuration failure, raised only when transcription is needed. */
  asrError?: Error;
  /**
   * The caller stopped waiting (a deleted material, a deadline, shutdown): the
   * extractor aborts its requests, polls and commands and rejects.
   */
  signal?: AbortSignal;
  /**
   * Told `true` when the extractor waits for other files before it starts, and
   * `false` when its turn comes, so a time budget can leave the wait out.
   */
  onWaiting?: (waiting: boolean) => void;
}

export interface DocumentExtractorInput {
  buffer: Buffer;
  fileName?: string;
  fileSize?: number;
  mimeType: string;
  config: DocumentExtractorConfig;
}

export interface DocumentExtractorProvider {
  id: DocumentExtractorProviderId;
  displayName: string;
  supportedMimeTypes: readonly string[];
  capabilities: DocumentExtractorCapabilities;
  /**
   * Whether extraction needs a server-configured service (see the extractor
   * manifest). Absent on ad-hoc providers, which count as self-contained.
   */
  requiresServiceConfig?: boolean;
  /**
   * Provider version. Bump it whenever this provider's extraction output
   * shape or quality changes; it is the version half of the
   * (content identity, extractor identity) key under which extraction
   * artifacts are derived and cached. Nothing consumes it yet.
   */
  version: string;
  extract(input: DocumentExtractorInput): Promise<DocumentArtifact>;
}

/**
 * Media extractor — symmetric to DocumentExtractorProvider but for audio/video.
 * Returns MediaArtifact (timestamp-anchored transcript + keyframes).
 */
export type MediaExtractorProviderId = string;

export interface MediaExtractorCapabilities {
  transcript: boolean;
  keyframes: boolean;
  synopsis: boolean;
  ocr: boolean;
  async: boolean;
}

export interface MediaExtractorInput {
  buffer: Buffer;
  fileName?: string;
  fileSize?: number;
  mimeType: string;
  config: DocumentExtractorConfig;
}

export interface MediaExtractorProvider {
  id: MediaExtractorProviderId;
  displayName: string;
  /**
   * Readonly for parity with `DocumentExtractorProvider` and the browser-safe
   * manifest entries the providers spread from (RFC #1153 part 1): nothing
   * mutates the list, and the manifest must stay a plain-data mirror.
   */
  supportedMimeTypes: readonly string[];
  capabilities: MediaExtractorCapabilities;
  /** Whether an audio track needs a server ASR provider (see the extractor manifest). */
  requiresServerASR?: boolean;
  /**
   * Provider version. Bump it whenever this provider's extraction output
   * shape or quality changes; it is the version half of the
   * (content identity, extractor identity) key under which extraction
   * artifacts are derived and cached. Nothing consumes it yet.
   */
  version: string;
  /** Resolve optional runtime requirements before this provider is selected. */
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
