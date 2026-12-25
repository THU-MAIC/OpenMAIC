/**
 * The services server-side extraction may use for an owner (RFC #1701):
 * the document slot's service (MinerU, AliDocMind, ...) with its credentials,
 * and the asr slot's connection for media extractors that transcribe. The
 * self-contained extractors need neither and are always available.
 */
import type { ASRModelConfig, ASRProviderId } from '@/lib/audio/types';
import type { DocumentExtractorConfig } from '@/lib/document/types';
import {
  getDocumentExtractorManifestEntry,
  getMediaExtractorManifestEntry,
} from '@/lib/document/extractors/manifest';
import { BROWSER_NATIVE_ASR_PROVIDER_ID } from '@/lib/audio/provider-enablement';
import { createLogger } from '@/lib/logger';
import {
  mediaWorkspaceId,
  resolveMediaSlot,
  serverMediaConnection,
  WorkspaceEndpointError,
  type MediaConnection,
} from '@/lib/server/model-config/media';
import { SlotDisabledError, SlotUnassignedError } from '@/lib/server/model-config/runtime';

import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';

const log = createLogger('ExtractionServices');

export interface ExtractionServices {
  /** The document slot's service, or null for self-contained extraction only. */
  document: MediaConnection | null;
  /** The asr slot's connection, or undefined when speech recognition is off or unset. */
  asr?: ASRModelConfig;
  /** Deferred until an extractor needs speech recognition. */
  asrError?: ModelAuthorizationError;
}

/** The document slot's connection; null when it is off or unassigned. */
async function documentConnection(
  ownerId: string | undefined,
  forward: boolean,
): Promise<MediaConnection | null> {
  try {
    return await resolveMediaSlot('document', {
      workspaceId: await mediaWorkspaceId(ownerId, { forward }),
    });
  } catch (error) {
    if (error instanceof SlotDisabledError || error instanceof SlotUnassignedError) return null;
    throw error;
  }
}

/**
 * Resolve the services for `ownerId`: a stored owner of background work, or a
 * request's workspace id, or none for the deployment's configuration alone.
 */
export async function resolveExtractionServices(
  ownerId?: string,
  { forward = true }: { forward?: boolean } = {},
): Promise<ExtractionServices> {
  let asrError: ModelAuthorizationError | undefined;
  const [document, asr] = await Promise.all([
    documentConnection(ownerId, forward),
    // Speech only serves media extraction: an asr assignment this workspace
    // may not use leaves transcription unavailable, not every extraction.
    serverMediaConnection('asr', ownerId, { forward }).catch((error: unknown) => {
      if (error instanceof ModelAuthorizationError) asrError = error;
      else if (!(error instanceof WorkspaceEndpointError)) throw error;
      log.warn(`Speech recognition unavailable for extraction: ${error.message}`);
      return null;
    }),
  ]);
  // Speech recognition that runs in the browser cannot transcribe server-side.
  const speech = asr === 'off' || asr?.providerId === BROWSER_NATIVE_ASR_PROVIDER_ID ? null : asr;
  return {
    document,
    ...(asrError ? { asrError } : {}),
    ...(speech
      ? {
          asr: {
            providerId: speech.providerId as ASRProviderId,
            ...(speech.modelId ? { modelId: speech.modelId } : {}),
            ...(speech.apiKey ? { apiKey: speech.apiKey } : {}),
            ...(speech.baseUrl ? { baseUrl: speech.baseUrl } : {}),
            language: 'auto',
            // The same network policy the transcription route applies.
            managed: speech.managed,
            publicOnly: speech.userEndpoint,
          },
        }
      : {}),
  };
}

/**
 * Whether the extractor `id` runs without a document service (its own code, or
 * the asr slot for speech); an extractor that needs one is registered under
 * the same id as a document extractor requiring service configuration.
 */
export function isSelfContainedExtractor(id: string): boolean {
  if (!getDocumentExtractorManifestEntry(id) && !getMediaExtractorManifestEntry(id)) return false;
  return getDocumentExtractorManifestEntry(id)?.requiresServiceConfig !== true;
}

/** The extractor config for `providerId`: the document service's credentials when it is the one. */
export function extractorConfigFor(
  providerId: string,
  services: ExtractionServices,
): DocumentExtractorConfig {
  const service = services.document?.providerId === providerId ? services.document : undefined;
  return {
    providerId: providerId as DocumentExtractorConfig['providerId'],
    ...(service?.apiKey ? { apiKey: service.apiKey } : {}),
    ...(service?.baseUrl ? { baseUrl: service.baseUrl } : {}),
    ...(service?.credentials?.accessKeyId
      ? {
          accessKeyId: service.credentials.accessKeyId,
          accessKeySecret: service.credentials.accessKeySecret,
        }
      : {}),
    // Keys come from the configuration, never from the process environment.
    allowEnvFallback: false,
    managed: service ? service.managed : true,
    ...(services.asr ? { asr: services.asr } : {}),
    ...(services.asrError ? { asrError: services.asrError } : {}),
  };
}

/** The media extractor config: the document service's key pair if it is AliDocMind. */
export function mediaExtractorConfig(services: ExtractionServices): DocumentExtractorConfig {
  const alidocmind = services.document?.providerId === 'alidocmind' ? services.document : undefined;
  return {
    ...extractorConfigFor(alidocmind ? 'alidocmind' : '', services),
    providerId: '' as DocumentExtractorConfig['providerId'],
  };
}
