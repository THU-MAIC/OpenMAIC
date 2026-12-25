import { getChapterSource, withChapterSource } from '@/lib/document/chapter-source';
import {
  createMaterialId,
  type ClaimedMaterialExtraction,
  type CompleteMaterialExtractionInput,
  type MaterialExtractionStats,
} from '@openmaic/storage';

import {
  getDocumentExtractorProviders,
  getMediaExtractorProviders,
  selectMediaExtractorProvider,
  type DocumentArtifact,
  type DocumentExtractorConfig,
  type DocumentExtractorInput,
  type DocumentExtractorProvider,
  type MediaArtifact,
  type MediaExtractorInput,
  type MediaExtractorProvider,
} from '@/lib/document';
import {
  extractorConfigFor,
  isSelfContainedExtractor,
  mediaExtractorConfig,
  resolveExtractionServices,
  type ExtractionServices,
} from './services';
import { checkClientDocumentExtractorBaseUrl } from '@/lib/server/client-extractor-endpoint';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { canonicalizeStoredOwner } from '@/lib/persistence/owner-merges';
import {
  hostNeedsCurrentOwner,
  runGenerationExecution,
} from '@/lib/server/generation-run-hooks/runtime';
import {
  getAgentSessionMaterialStore,
  resolveSessionMaterialRawAsset,
  storeSessionMaterialRawAsset,
} from '@/lib/server/agent-runtime/session-materials';
import { decodeBase64 } from '@/lib/server/provider-result-fetch';

import {
  ExtractionRefusedError,
  isTransientExtractionError,
  MaterialExtractionError,
  MaterialSourceRefusedError,
  serviceFailureReason,
} from './errors';
import { serviceCallRefusal } from '@/lib/server/service-calls/refusal';
import type { MaterialExtractionReasonCode } from '@/lib/types/material-extraction-failure';

/** Which extractors a source's bytes go to: the registry seams both extraction paths share. */
export interface ExtractorRegistryDependencies {
  providers?: () => DocumentExtractorProvider[];
  mediaProviders?: () => MediaExtractorProvider[];
  configuredProviderIds?: () => string[];
  services?: ExtractionServices;
}

export interface MaterialExtractionExecutionDependencies extends ExtractorRegistryDependencies {
  sessionOwner?: (sessionId: string) => Promise<string | undefined>;
  resolveSource?: (
    sessionId: string,
    assetId: string,
  ) => Promise<{ bytes: Buffer; mime: string } | null>;
  putText?: (sessionId: string, text: Buffer) => Promise<string>;
  putBytes?: (sessionId: string, bytes: Buffer, mime: string) => Promise<string>;
  complete?: (input: CompleteMaterialExtractionInput) => Promise<boolean>;
}

/** Nothing but references to uncaptioned images: a caption is text read from the file. */
const ONLY_IMAGE_REFERENCES = /^(?:\s|!\[\]\([^()\s]*\))*$/;

/**
 * What the provider read, as Markdown. For a picture without text some
 * services answer only a reference to the picture itself: that is no text.
 */
function artifactText(artifact: DocumentArtifact): string {
  const text = artifact.blocks
    .filter((block) => block.type === 'text' || block.type === 'markdown')
    .map((block) => block.text?.trim())
    .filter((text): text is string => Boolean(text))
    .join('\n\n');
  const isImage = artifact.metadata.mimeType?.startsWith('image/');
  return isImage && ONLY_IMAGE_REFERENCES.test(text) ? '' : text;
}

function markerTime(timeMs: number): string {
  const totalSeconds = Math.max(0, timeMs) / 1000;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = (totalSeconds % 60).toFixed(3).padStart(6, '0');
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${seconds}`;
}

export function decodeMediaAssetData(data: string): Buffer {
  const value = data.trim();
  const dataUrl = /^data:([^,]*),([\s\S]*)$/i.exec(value);
  if (!dataUrl) {
    // Node's base64 decoder skips non-alphabet characters, so a malformed data
    // URL falling through here would decode to garbage bytes instead of failing.
    if (/^data:/i.test(value)) throw new Error('Malformed media asset data URL');
    return decodeBase64(value);
  }
  if (!/;base64$/i.test(dataUrl[1])) {
    throw new Error('Unsupported media asset data URL encoding');
  }
  const bytes = decodeBase64(dataUrl[2]);
  if (bytes.byteLength === 0) throw new Error('Empty media asset data URL payload');
  return bytes;
}

/**
 * A media source's text: its transcript, one paragraph per segment. What the
 * extractor also said of the content, its synopsis and what the keyframes
 * show, goes into sections of its own around it.
 */
export function mediaArtifactText(artifact: MediaArtifact): string {
  const raw = artifact.providerRaw as { synopsis?: unknown } | null | undefined;
  const synopsis = typeof raw?.synopsis === 'string' ? raw.synopsis.trim() : '';
  const transcript = (artifact.transcript ?? [])
    .filter((segment) => segment.text.trim())
    .map(
      ({ startMs, endMs, speaker, text }) =>
        `[${markerTime(startMs)} - ${markerTime(endMs)}] ${speaker ? `${speaker}: ` : ''}${text.trim()}`,
    )
    .join('\n\n');
  const keyframes = (artifact.keyframes ?? [])
    .map(({ timeMs, description, ocrText }) => ({ timeMs, text: (description || ocrText)?.trim() }))
    .filter(({ text }) => text)
    .map(({ timeMs, text }) => `[${markerTime(timeMs)}] ${text}`)
    .join('\n\n');
  if (!synopsis && !keyframes) return transcript;
  return [
    synopsis && `## Synopsis\n\n${synopsis}`,
    transcript && `## Transcript\n\n${transcript}`,
    keyframes && `## Keyframes\n\n${keyframes}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function extractorCandidates(
  mime: string,
  providers: DocumentExtractorProvider[],
  configuredIds: string[],
): DocumentExtractorProvider[] {
  const supported = providers.filter((provider) =>
    provider.supportedMimeTypes.includes(mime.toLowerCase()),
  );
  const configured = new Set(configuredIds);
  return supported.toSorted(
    (left, right) => Number(configured.has(right.id)) - Number(configured.has(left.id)),
  );
}

async function defaultResolveSource(sessionId: string, objectKey: string) {
  return resolveSessionMaterialRawAsset(sessionId, objectKey);
}

async function defaultPutText(sessionId: string, text: Buffer): Promise<string> {
  const key = await storeSessionMaterialRawAsset(sessionId, text, 'text/markdown');
  return key;
}

async function defaultPutBytes(sessionId: string, bytes: Buffer, mime: string): Promise<string> {
  return storeSessionMaterialRawAsset(sessionId, bytes, mime);
}

/**
 * The extractor a source will go to, chosen before anything runs: one media
 * provider, or the document providers in the order they are tried.
 */
export type SourceExtractionPlan =
  | { kind: 'media'; provider: MediaExtractorProvider; input: MediaExtractorInput }
  | {
      kind: 'document';
      candidates: DocumentExtractorProvider[];
      input: Omit<DocumentExtractorInput, 'config'>;
      /**
       * Every candidate is a parsing service the deployment has not
       * configured: if they all fail, the reason is `service_unavailable`.
       */
      noServiceConfigured?: boolean;
      services: ExtractionServices;
    };

/** An image the extractor returned, not yet decoded or stored. */
export interface ExtractedSourceImage {
  /** Base64 or data-URL bytes, as the provider returned them (see {@link decodeMediaAssetData}). */
  data: string;
  mimeType: string;
  title: string;
  pageNumber?: number;
  timeMs?: number;
  width?: number;
  height?: number;
  /** What the document says of the image (its caption). */
  description?: string;
  /** What the extracted text calls this image (`openmaic-derivative:<key>`), if it names it. */
  key?: string;
}

/** What one extraction produced, before any of it is stored. */
export interface SourceExtractionOutcome {
  text: string;
  /** Positions written by the document-image parser, before publication. */
  imageRefs?: Array<{ start: number; end: number; key: string }>;
  images: ExtractedSourceImage[];
  /** Images left out because their download failed: they may be kept another time. */
  imagesNotDownloaded?: number;
  /** The provider that actually produced the result (after any fallback). */
  extractor: { id: string; version: string };
  stats: MaterialExtractionStats;
}

function wrapProviderError(error: unknown, providerId?: string): MaterialExtractionError {
  if (error instanceof ModelAuthorizationError) throw error;
  return new MaterialExtractionError(
    error instanceof Error ? error.message : String(error),
    isTransientExtractionError(error),
    {
      cause: error,
      reasonCode:
        providerId && !isSelfContainedExtractor(providerId)
          ? serviceFailureReason(error)
          : error instanceof MaterialExtractionError
            ? error.reasonCode
            : undefined,
      reasonValues: error instanceof MaterialExtractionError ? error.reasonValues : undefined,
    },
  );
}

/** Choose the extractor for a source's bytes without running it. */
export async function planSourceExtraction(
  raw: { bytes: Buffer; mime: string },
  title: string | null,
  dependencies: ExtractorRegistryDependencies = {},
): Promise<SourceExtractionPlan> {
  const services = dependencies.services ?? (await resolveExtractionServices());
  const mediaProviders = dependencies.mediaProviders?.() ?? getMediaExtractorProviders();
  const isMedia = mediaProviders.some((provider) =>
    provider.supportedMimeTypes.includes(raw.mime.toLowerCase()),
  );
  if (isMedia) {
    const input = {
      buffer: raw.bytes,
      fileName: title ?? undefined,
      fileSize: raw.bytes.byteLength,
      mimeType: raw.mime,
      config: mediaExtractorConfig(services),
    };
    let provider: MediaExtractorProvider;
    try {
      provider = await selectMediaExtractorProvider({
        mimeType: raw.mime,
        input,
        providers: mediaProviders,
      });
    } catch (error) {
      throw wrapProviderError(error);
    }
    return { kind: 'media', provider, input };
  }

  const providers = dependencies.providers?.() ?? getDocumentExtractorProviders();
  const configuredIds =
    dependencies.configuredProviderIds?.() ??
    (services.document ? [services.document.providerId] : []);
  const candidates = extractorCandidates(raw.mime, providers, configuredIds);
  // No extractor for this type is not a missing service: no reason code.
  if (candidates.length === 0) throw new Error(`no document extractor supports ${raw.mime}`);
  // Only parsing services the deployment has not configured: a provider
  // that runs as is (`plain-text`, every PDF's local `unpdf`) is no missing
  // service, whatever made it fail.
  const configured = new Set(configuredIds);
  const noServiceConfigured = candidates.every(
    (provider) => provider.requiresServiceConfig === true && !configured.has(provider.id),
  );
  return {
    kind: 'document',
    services,
    candidates,
    ...(noServiceConfigured ? { noServiceConfigured } : {}),
    input: {
      buffer: raw.bytes,
      fileName: title ?? undefined,
      fileSize: raw.bytes.byteLength,
      mimeType: raw.mime,
    },
  };
}

/** The extractor a plan tries first: the one that runs unless it fails. */
export function plannedExtractor(plan: SourceExtractionPlan): { id: string; version: string } {
  const provider = plan.kind === 'media' ? plan.provider : plan.candidates[0];
  return { id: provider.id, version: provider.version };
}

/**
 * Run a plan's extractor (falling back across document providers) and return
 * its output. `signal` reaches every provider's config, so one that honors it
 * stops its requests and jobs when the caller stops waiting.
 */
export async function runSourceExtraction(
  plan: SourceExtractionPlan,
  title: string | null,
  signal?: AbortSignal,
): Promise<SourceExtractionOutcome> {
  if (plan.kind === 'media') {
    let artifact: MediaArtifact;
    try {
      artifact = await plan.provider.extract({
        ...plan.input,
        config: {
          ...(await withCheckedEndpoint(plan.provider.id, plan.input.config ?? {})),
          providerId: plan.provider.id,
          ...(signal ? { signal } : {}),
        },
      });
    } catch (error) {
      throw wrapProviderError(error, plan.provider.id);
    }
    const text = mediaArtifactText(artifact);
    if (!text) {
      throw new MaterialExtractionError(
        'media extraction produced no text; configure a working local ASR provider or a cloud media extractor',
        false,
        { reasonCode: 'no_text_extracted' },
      );
    }
    const images: ExtractedSourceImage[] = [];
    for (const asset of artifact.assets ?? []) {
      if (asset.type !== 'image' || !asset.data) continue;
      const timeMs = asset.metadata?.timeMs;
      images.push({
        data: asset.data,
        mimeType: asset.mimeType ?? 'image/webp',
        title: asset.description ?? `${title ?? 'media'}.${asset.id}.webp`,
        ...(asset.pageNumber === undefined ? {} : { pageNumber: asset.pageNumber }),
        ...(typeof timeMs === 'number' ? { timeMs } : {}),
      });
    }
    return {
      text,
      images,
      extractor: { id: plan.provider.id, version: plan.provider.version },
      stats: {
        chars: text.length,
        pages: 0,
        imageCount: images.length,
        durationSec: artifact.metadata.durationMs ? artifact.metadata.durationMs / 1000 : undefined,
        asrChunks: artifact.transcript?.length ?? 0,
        ...(artifact.diagnostics?.length
          ? { diagnostics: artifact.diagnostics.map((diagnostic) => diagnostic.message) }
          : {}),
      },
    };
  }

  const errors: string[] = [];
  const failures: unknown[] = [];
  for (const provider of plan.candidates) {
    let artifact: DocumentArtifact;
    try {
      artifact = await extractWithDocumentProvider(provider, plan, signal);
    } catch (error) {
      errors.push(documentFailureLine(provider, error));
      failures.push(error);
      if (endsProviderWalk(error)) break;
      continue;
    }
    return documentOutcome(artifact, provider);
  }
  throw documentExtractionFailure(errors, failures, plan.noServiceConfigured);
}

/** The extractor's config; the endpoint of a workspace's own service follows the extractor's rule. */
async function withCheckedEndpoint<T extends Pick<DocumentExtractorConfig, 'baseUrl' | 'managed'>>(
  providerId: string,
  config: T,
): Promise<T> {
  if (config.managed !== false || !config.baseUrl) return config;
  const checked = await checkClientDocumentExtractorBaseUrl(providerId, config.baseUrl);
  if (!checked.ok) throw new MaterialExtractionError(checked.message, false);
  return { ...config, baseUrl: checked.baseUrl };
}

/**
 * Run one document provider on a planned input; a failure is the provider's
 * own error. `signal` reaches the provider's config, so a provider that honors
 * it stops its requests, polls and jobs when the caller stops waiting.
 */
export async function extractWithDocumentProvider(
  provider: DocumentExtractorProvider,
  plan: Extract<SourceExtractionPlan, { kind: 'document' }>,
  signal?: AbortSignal,
): Promise<DocumentArtifact> {
  return provider.extract({
    ...plan.input,
    config: {
      ...(await withCheckedEndpoint(provider.id, extractorConfigFor(provider.id, plan.services))),
      // Every caller keeps derived images or none.
      derivedImages: true,
      ...(signal ? { signal } : {}),
    },
  });
}

/** The service refused the source itself, or the host the request: no other provider is tried. */
export function endsProviderWalk(error: unknown): boolean {
  return error instanceof MaterialSourceRefusedError || serviceCallRefusal(error) !== undefined;
}

/** One line of the combined failure message, for a provider that failed. */
export function documentFailureLine(provider: DocumentExtractorProvider, error: unknown): string {
  return `${provider.id}: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * The failure once every document provider failed: retryable if any failure
 * was transient, and `service_unavailable` when no candidate was a service
 * the deployment configured. Failed page ranges keep their public reason, and
 * a damaged file is said to be one. Otherwise the reason of the configured
 * service (`service`, its failure) comes first: it could have read what the
 * built-in parsers could not. A local-first no-text failure explains how to enable OCR.
 * A service that refused the source itself ends the walk: that refusal,
 * never retried, with its reason.
 */
export function documentExtractionFailure(
  errors: string[],
  failures: unknown[],
  noServiceConfigured = false,
  service?: unknown,
): MaterialExtractionError {
  const hostRefusal = failures.find((failure) => serviceCallRefusal(failure));
  if (hostRefusal) {
    return new MaterialExtractionError(`document extraction failed (${errors.join('; ')})`, false, {
      cause: hostRefusal,
    });
  }
  const refusal = failures.find((failure) => failure instanceof MaterialSourceRefusedError);
  if (refusal) {
    return new MaterialExtractionError(`document extraction failed (${errors.join('; ')})`, false, {
      cause: refusal,
      reasonCode: refusal.reasonCode,
      reasonValues: refusal.reasonValues,
    });
  }
  const failedPages = failures.find(
    (failure): failure is MaterialExtractionError =>
      failure instanceof MaterialExtractionError && failure.reasonCode === 'pages_failed',
  );
  const failedWith = (code: MaterialExtractionReasonCode) =>
    failures.some(
      (failure) => failure instanceof MaterialExtractionError && failure.reasonCode === code,
    );
  const unreadable = failedWith('file_unreadable');
  const retryable = !unreadable && failures.some(isTransientExtractionError);
  const serviceReason = service === undefined ? undefined : serviceFailureReason(service);
  const firstFailure = failures[0];
  const localNoText =
    !retryable &&
    firstFailure instanceof MaterialExtractionError &&
    firstFailure.reasonCode === 'pptx_no_text';
  const reasonCode = unreadable
    ? 'file_unreadable'
    : (failedPages?.reasonCode ??
      serviceReason ??
      (localNoText
        ? 'pptx_no_text'
        : failedWith('too_complex') && !retryable
          ? 'too_complex'
          : failedWith('no_text_extracted')
            ? 'no_text_extracted'
            : noServiceConfigured
              ? 'service_unavailable'
              : undefined));
  return new MaterialExtractionError(
    `document extraction failed (${errors.join('; ')})`,
    retryable,
    {
      cause: service ?? firstFailure,
      reasonCode,
      ...(reasonCode === 'pages_failed' ? { reasonValues: failedPages?.reasonValues } : {}),
    },
  );
}

/** What a document provider's artifact is kept as. */
export function documentOutcome(
  artifact: DocumentArtifact,
  provider: DocumentExtractorProvider,
): SourceExtractionOutcome {
  const text = artifactText(artifact);
  return withChapterSource(
    {
      text,
      // Document images are not kept: the text is stored as the provider
      // returned it, the same output the session chain has always published.
      images: [],
      extractor: { id: provider.id, version: provider.version },
      stats: {
        chars: text.length,
        pages: artifact.metadata.pageCount ?? 0,
        imageCount: artifact.assets.filter((asset) => asset.type === 'image').length,
        ...(artifact.diagnostics?.length
          ? { diagnostics: artifact.diagnostics.map((diagnostic) => diagnostic.message) }
          : {}),
      },
    },
    provider.id === 'mineru' ? getChapterSource(artifact) : undefined,
  );
}

async function defaultSessionOwner(sessionId: string): Promise<string | undefined> {
  if (!process.env.DATABASE_URL?.trim()) return undefined;
  const { getAgentSessionStore } = await import('@/lib/server/agent-runtime/store');
  return (await (await getAgentSessionStore()).getSession(sessionId))?.ownerId;
}

/** Everything that parses or calls a service, as one execution of the host's. */
async function runForHost<T>(
  { materialId, ownerId, attempt }: { materialId: string; ownerId: string; attempt: number },
  extract: () => Promise<T>,
): Promise<T> {
  const run = await runGenerationExecution(
    {
      kind: 'material-extraction',
      materialId,
      origin: 'session',
      ownerId,
      currentOwnerId: hostNeedsCurrentOwner() ? await canonicalizeStoredOwner(ownerId) : ownerId,
      attributes: {},
      attempt,
    },
    extract,
  );
  if (!run.ran) throw new ExtractionRefusedError(run.error);
  return run.value;
}

/** Extract one lease-fenced source through the upstream extractor registry. */
export async function extractClaimedSessionMaterial(
  claim: ClaimedMaterialExtraction,
  dependencies: MaterialExtractionExecutionDependencies = {},
): Promise<{ materialId: string; text: string; extractorVersion: string }> {
  const source = claim.material;
  if (!source.rawAssetId) throw new Error(`source material ${source.id} has no raw asset`);
  const resolveSource = dependencies.resolveSource ?? defaultResolveSource;
  const raw = await resolveSource(source.sessionId, source.rawAssetId);
  if (!raw) throw new Error(`source bytes are unavailable for material ${source.id}`);

  const ownerId = await (dependencies.sessionOwner ?? defaultSessionOwner)(source.sessionId);
  const services = dependencies.services ?? (await resolveExtractionServices(ownerId));
  const plan = await planSourceExtraction(raw, source.title, { ...dependencies, services });
  const extract = () => runSourceExtraction(plan, source.title);
  // Without a database there is no owner to tell the host about.
  const outcome =
    ownerId === undefined
      ? await extract()
      : await runForHost(
          { materialId: source.id, ownerId, attempt: source.extraction.attempts + 1 },
          extract,
        );
  const { text } = outcome;
  const textAssetId = await (dependencies.putText ?? defaultPutText)(
    source.sessionId,
    Buffer.from(text, 'utf8'),
  );
  const putBytes = dependencies.putBytes ?? defaultPutBytes;
  const images = [];
  for (const image of outcome.images) {
    const bytes = decodeMediaAssetData(image.data);
    const rawAssetId = await putBytes(source.sessionId, bytes, image.mimeType);
    images.push({
      id: createMaterialId(),
      kind: 'image' as const,
      title: image.title,
      rawAssetId,
    });
  }
  const store = dependencies.complete ? undefined : await getAgentSessionMaterialStore();
  const complete = dependencies.complete ?? store!.completeExtraction.bind(store);
  const extractorVersion = `${outcome.extractor.id}@${outcome.extractor.version}`;
  const derivativeId = createMaterialId();
  const completed = await complete({
    sourceId: source.id,
    workerId: claim.workerId,
    extractorVersion,
    stats: outcome.stats,
    derived:
      plan.kind === 'media'
        ? [
            {
              id: derivativeId,
              kind: 'transcript',
              title: source.title ? `${source.title}.transcript.md` : 'transcript.md',
              textAssetId,
              textChars: text.length,
            },
            ...images,
          ]
        : {
            id: derivativeId,
            kind: 'extraction',
            title: source.title ? `${source.title}.extracted.md` : 'extracted.md',
            textAssetId,
            textChars: text.length,
          },
  });
  if (!completed) throw new Error(`material extraction lease lost for ${source.id}`);
  return { materialId: derivativeId, text, extractorVersion };
}
