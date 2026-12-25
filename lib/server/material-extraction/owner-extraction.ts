/**
 * Owner-level extraction of library sources: claim, extract, allocate and
 * publish, on the state in `lib/persistence/owner-material-extraction.ts`.
 *
 * Every upload is extracted here. The runner
 * ({@link startOwnerExtractionRunner}) starts wherever uploads are served,
 * with or without the workbench. A course reads the results through
 * `lib/server/materials/course-materials.ts`, the agent's tools through
 * `lib/server/agent-runtime/material-resolver.ts`; both also read the ones
 * stored before uploads shared this format.
 *
 * ## One run
 *
 * 1. Read the source's bytes (`readSource`; by default the asset pool, or the
 *    material byte store for a source from before the pool, see
 *    `readOwnerMaterialBytes`) and choose the extractor.
 * 2. Before each extractor runs -- the preferred one, then each document
 *    fallback in turn -- look for the owner's own earlier result under that
 *    extractor's cache key and, when there is one, publish it for this source
 *    with derivatives of its own. A hit that no longer holds under lock is a
 *    miss.
 * 3. Otherwise extract, then allocate each kept file as a pending pool entry
 *    in its own transaction, then publish everything in one more.
 *
 * Every allocation and the publication check the claim first. A claim that
 * is no longer current when it allocates stores nothing. A run that is
 * refused for certain -- its claim lost, its source deleted, its publication
 * refused -- removes the entries it allocated, which nothing will ever name,
 * so they do not hold the owner's quota for a day; a publication whose
 * outcome is uncertain keeps them, and an entry whose allocation itself
 * failed part-way expires like any unpublished allocation. A run
 * has no time limit of its own: the parser process and local media extraction
 * have theirs, and a parsing service gets {@link SERVICE_EXTRACTION_TIMEOUT_MS}.
 * A provider stops with the run's signal -- its requests are aborted, a job
 * service is asked to cancel the job, and a parser process is ended. A late
 * result is refused when it tries to publish.
 *
 * Document extraction keeps its text and the images the provider found, as
 * derivatives; the text's references to them name the derivatives
 * (`./document-images.ts`). Media extraction keeps its transcript and its
 * images. The session chain still keeps document text only.
 */

import { getChapterSource } from '@/lib/document/chapter-source';
import { recognizeMaterialChapters } from './chapters';
import { createHash, randomUUID } from 'node:crypto';

import { AssetQuotaExceededError } from '@openmaic/storage';
import { AssetRootTargetError } from '@openmaic/storage/asset/pg';
import type { Queryable } from '@openmaic/storage/document/pg';

import { asrRequestUrl } from '@/lib/audio/asr-providers';
import { derivedStem, keyframeTitle } from '@/lib/document/extractors/local-media';
import { isDatabaseConnectionError } from '@/lib/persistence/database-connection';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import {
  OwnerExtractionClaimLostError,
  checkOwnerExtractionClaim,
  claimNextOwnerMaterialExtraction,
  findOwnerExtractionCacheHit,
  heartbeatOwnerMaterialExtraction,
  publishOwnerMaterialExtraction,
  releaseOwnerMaterialExtractionClaim,
  settleOwnerMaterialExtractionFailure,
  type OwnerExtractionClaim,
  type OwnerExtractionDerivative,
  type OwnerExtractionPublication,
  type OwnerExtractionResult,
  type PublishOutcome,
} from '@/lib/persistence/owner-material-extraction';
import { forwardOwnerWrite } from '@/lib/persistence/owner-merges';
import type { ServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { getMinerUBackend } from '@/lib/pdf/pdf-providers';
import { DocumentImageParseError } from './document-image-parser';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import { notifyDurableAgentEvent } from '@/lib/server/agent-runtime/event-notify-bus';
import {
  materialExtractionConcurrency,
  maxExtractionResultBytes,
  perOwnerExtractionLimit,
} from '@/lib/server/materials/limits';
import {
  registerMaterialExtractorWake,
  unregisterMaterialExtractorWake,
} from '@/lib/server/materials/extractor-wake';
import {
  classifyHostFailure,
  runGenerationExecution,
} from '@/lib/server/generation-run-hooks/runtime';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import type { MaterialExtractionFallback } from '@/lib/types/material-extraction-failure';
import {
  OwnerMaterialBytesUnavailableError,
  readOwnerMaterialBytes,
} from '@/lib/server/materials/owner-material-bytes';
import {
  isSelfContainedExtractor,
  resolveExtractionServices,
  type ExtractionServices,
} from './services';

import { ownerDocumentOutcome } from './document-images';
import {
  extractionLogText,
  ExtractionRefusedError,
  isTransientExtractionError,
  MaterialExtractionError,
  MaterialRefusedError,
  MaterialSourceRefusedError,
  serviceFailureReason,
} from './errors';
import {
  decodeMediaAssetData,
  documentExtractionFailure,
  documentFailureLine,
  extractWithDocumentProvider,
  planSourceExtraction,
  plannedExtractor,
  runSourceExtraction,
  type ExtractorRegistryDependencies,
  type SourceExtractionOutcome,
  type SourceExtractionPlan,
} from './extract';
import { admitMaterial, asksAboutMaterials } from './authorize';

/**
 * How long a claim's lease lasts without a heartbeat. Longer than the session
 * chain's 10 seconds, so a server busy with other work keeps its claims; the
 * cost is a slower takeover after a crash.
 */
export const OWNER_EXTRACTION_LEASE_TTL_MS = 60_000;
export const OWNER_EXTRACTION_HEARTBEAT_MS = 5_000;
/** How long a parsing service may take for one source, over all its requests. */
export const SERVICE_EXTRACTION_TIMEOUT_MS = 30 * 60_000;

/** An extraction produced more than {@link maxExtractionResultBytes}. */
class ExtractionResultTooLargeError extends Error {
  constructor(bytes: number, maxBytes: number) {
    super(
      `The extracted text and images take ${Math.ceil(bytes / 1024 / 1024)} MB, more than the ` +
        `${Math.floor(maxBytes / 1024 / 1024)} MB a material may keep`,
    );
    this.name = 'ExtractionResultTooLargeError';
  }
}

type Persistence = Pick<
  ServerPersistenceProvider,
  'pool' | 'withTransaction' | 'assetStore' | 'assetStoreIn'
>;

export interface OwnerExtractionDependencies extends ExtractorRegistryDependencies {
  persistence: Persistence;
  /** The source's bytes. Where they live changes when uploads move into the pool. */
  readSource?: (claim: OwnerExtractionClaim) => Promise<Buffer>;
  /** The settings besides the extractor version that change its output. */
  resultOptions?: (extractorId: string) => Record<string, string>;
  now?: () => number;
  createId?: () => string;
}

/** Shared between a run and its heartbeat: set once the claim is known to be lost. */
export interface OwnerExtractionRunState {
  lost: boolean;
  /**
   * Aborted once the run is cancelled (its claim found lost, which a deleted
   * source also makes it, or the runner stopping): what the run waits on that
   * can be stopped (image downloads) stops.
   */
  signal?: AbortSignal;
  /** The host allowed the file, and all that was found in it so far. */
  allowed?: boolean;
}

export type OwnerExtractionRunOutcome = PublishOutcome | 'reused';

/** Query parameters that carry credentials: a key changes who pays, not what comes back. */
const CREDENTIAL_QUERY_PARAMS = new Set([
  'access_token',
  'api-key',
  'api_key',
  'apikey',
  'auth',
  'authorization',
  'client_secret',
  'code',
  'key',
  'password',
  'secret',
  'sig',
  'signature',
  'subscription-key',
  'token',
]);

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * A configured endpoint as part of a cache key. Scheme, host and path are
 * kept as they are. The query string can change the result (an
 * `api-version`, a `?model=`), so its other parameters are kept, sorted and
 * only as a digest; credentials, in the user info or in a credential
 * parameter, are dropped. A value that does not parse as a URL is kept only
 * as a digest.
 */
export function endpointIdentity(baseUrl: string | undefined): string {
  if (!baseUrl) return '';
  try {
    const url = new URL(baseUrl);
    const base = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
    const params = [...url.searchParams]
      .filter(([name]) => !CREDENTIAL_QUERY_PARAMS.has(name.toLowerCase()))
      .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
    return params.length ? `${base}?sha256:${sha256Hex(JSON.stringify(params))}` : base;
  } catch {
    return `sha256:${sha256Hex(baseUrl)}`;
  }
}

/**
 * The server settings that change an extractor's output without changing its
 * version: the endpoint it calls (a self-hosted or overridden service decides
 * the model behind it), the MinerU backend, and for local media the ASR
 * provider, model and endpoint. No credentials: a key changes who pays, not
 * what comes back.
 */
export function defaultResultOptions(
  extractorId: string,
  services: ExtractionServices,
): Record<string, string> {
  if (extractorId === 'local-ffmpeg') {
    const asrProvider = services.asr?.providerId ?? '';
    return {
      asrProvider,
      asrModel: services.asr?.modelId || '',
      asrEndpoint: asrProvider
        ? endpointIdentity(asrRequestUrl(asrProvider, services.asr?.baseUrl))
        : '',
    };
  }
  const endpoint = endpointIdentity(
    services.document?.providerId === extractorId ? services.document.baseUrl : undefined,
  );
  return {
    ...(endpoint ? { endpoint } : {}),
    ...(extractorId === 'mineru' ? { backend: getMinerUBackend() } : {}),
  };
}

/**
 * The owner-scoped cache key (RFC #1716 §3): content identity, the MIME the
 * extraction runs with, the extractor that runs and the settings that change
 * its result. The MIME is part of it because the same bytes can be uploaded
 * under different types and the type decides what is extracted (the plan, and
 * for media whether keyframes are taken). It is used exactly as recorded, as
 * the plan and the extractors read it. The owner is not in the key; a lookup
 * only ever searches the source's own owner. A source without a recorded
 * digest has no reliable content identity and gets no key.
 */
export function ownerExtractionCacheKey(
  source: { sha256: string | null; mime: string },
  extractor: { id: string; version: string },
  options: Record<string, string>,
): string | null {
  if (!source.sha256) return null;
  const settings = Object.entries(options).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Hex(
    JSON.stringify([source.sha256, source.mime, `${extractor.id}@${extractor.version}`, settings]),
  );
}

/**
 * The title of a derivative of the source named `originalName`, from where
 * it sits in the source. Built for the source that publishes it, so a reused
 * derivative is named after its new source, not after the donor.
 */
function derivativeTitle(
  originalName: string | null,
  derivative: { pageNumber?: number; timeMs?: number },
  index: number,
): string {
  const stem = derivedStem(originalName, 'media');
  if (derivative.timeMs !== undefined) return keyframeTitle(stem, derivative.timeMs);
  if (derivative.pageNumber !== undefined) return `${stem} page ${derivative.pageNumber}`;
  return `${stem} image ${index + 1}`;
}

function isQuotaRefusal(error: unknown): boolean {
  if (error instanceof AssetQuotaExceededError) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'ASSET_QUOTA_EXCEEDED'
  );
}

/**
 * Allocate one file as a pending pool entry for the claim's current owner,
 * in a transaction of its own: the owner fence first (forwarded, as every
 * background write is), then the claim check, then the put.
 */
async function allocate(
  persistence: Persistence,
  claim: OwnerExtractionClaim,
  state: OwnerExtractionRunState,
  bytes: Buffer,
  mime: string,
): Promise<string> {
  if (state.lost) throw new OwnerExtractionClaimLostError(claim.materialId);
  const part = new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
  try {
    return await persistence.withTransaction(async (tx) => {
      const ownerId = await forwardOwnerWrite(tx, claim.ownerId);
      await checkOwnerExtractionClaim(tx, claim, ownerId);
      return persistence
        .assetStoreIn(tx)
        .put(assetPrincipalForOwner(ownerId), new Blob([part], { type: mime }), {
          contentType: mime,
        });
    });
  } catch (error) {
    if (error instanceof OwnerExtractionClaimLostError) throw error;
    if (isQuotaRefusal(error)) {
      throw new MaterialExtractionError(
        'the asset store has no room for this extraction; free space and start it again',
        false,
        { cause: error, reasonCode: 'storage_full' },
      );
    }
    // The registry reports every other failure without its cause, so a
    // passing database fault cannot be told from a lasting one: retry it,
    // within the claim budget.
    throw new MaterialExtractionError('storing an extraction output failed', true, {
      cause: error,
    });
  }
}

/**
 * The source's original bytes, pool first. The claim's owner is the one the
 * source had when it was claimed; after a claim of that owner the reader finds
 * the source's owner now (see `readOwnerMaterialBytes`).
 */
async function defaultReadSource(claim: OwnerExtractionClaim): Promise<Buffer> {
  return readOwnerMaterialBytes({
    id: claim.materialId,
    ownerId: claim.ownerId,
    assetId: claim.assetId,
    ossKey: claim.ossKey,
    sha256: claim.sha256,
  });
}

/** Run one claimed source to a publication, a refusal, or a thrown failure. */
export async function runClaimedOwnerExtraction(
  claim: OwnerExtractionClaim,
  dependencies: OwnerExtractionDependencies,
  state: OwnerExtractionRunState = { lost: false },
): Promise<OwnerExtractionRunOutcome> {
  const { persistence } = dependencies;
  const now = dependencies.now ?? Date.now;
  const createId = dependencies.createId ?? randomUUID;
  const services = dependencies.services ?? (await resolveExtractionServices(claim.ownerId));
  const resultOptions =
    dependencies.resultOptions ?? ((id: string) => defaultResultOptions(id, services));
  const bytes = await (dependencies.readSource ?? defaultReadSource)(claim);
  const mime = claim.mime ?? 'application/octet-stream';
  const source = { sha256: claim.sha256, mime };
  const admit = async (asked: Parameters<typeof admitMaterial>[1]) => {
    state.allowed = false;
    await admitMaterial(claim, asked, state.signal);
    state.allowed = asksAboutMaterials();
  };
  await admit({ stage: 'original', read: async () => bytes });
  const plan = await planSourceExtraction({ bytes, mime }, claim.originalName, {
    ...dependencies,
    services,
  });

  /**
   * Publish the owner's earlier result of `extractor`, if one still holds.
   * Called before every extractor runs, so a claim known to be lost stops
   * here instead of calling the next provider -- checked again after the
   * lookup, since the heartbeat can find the claim lost while it waits.
   */
  const reuse: ReuseResult = async (extractor, fallback) => {
    if (state.lost) return 'not-authorized';
    const key = ownerExtractionCacheKey(source, extractor, resultOptions(extractor.id));
    const hit = key
      ? await findOwnerExtractionCacheHit(persistence.pool, claim.materialId, key)
      : null;
    if (hit && asksAboutMaterials()) {
      const text = await persistence.assetStore.resolve(
        assetPrincipalForOwner(claim.ownerId),
        hit.result.text.assetId,
      );
      if (!text) return undefined;
      await admit({ stage: 'text', text: Buffer.from(text.bytes).toString('utf8') });
    }
    const reused =
      key && hit
        ? await publishReused(persistence, claim, key, hit, fallback, createId, now())
        : 'miss';
    if (reused !== 'miss') return reused;
    return state.lost ? 'not-authorized' : undefined;
  };

  const reused = await reuse(plannedExtractor(plan));
  if (reused) return reused;
  // Everything that parses or calls a service is one execution of the host's,
  // a service that failed and the parser that stood in for it included.
  const run = await runGenerationExecution(
    {
      kind: 'material-extraction',
      materialId: claim.materialId,
      origin: 'library',
      ownerId: claim.ownerId,
      currentOwnerId: claim.ownerId,
      attributes: claim.attributes,
      attempt: claim.claims,
    },
    async () => {
      const extracted = await extractPlanned(plan, claim, services, reuse, state.signal);
      if ('reused' in extracted || state.lost) return extracted;
      const { outcome } = extracted;
      const chapters = await recognizeMaterialChapters({
        source: getChapterSource(outcome),
        providerId: outcome.extractor.id,
        pageCount: outcome.stats.pages ?? 0,
        mimeType: mime,
        ownerId: claim.ownerId,
        signal: state.signal,
      });
      return { ...extracted, chapters };
    },
  );
  if (!run.ran) throw new ExtractionRefusedError(run.error);
  if ('reused' in run.value) return run.value.reused;
  const { outcome, fallback, chapters: chapterRecognition } = run.value;

  if (state.lost) return 'not-authorized';
  const options = resultOptions(outcome.extractor.id);
  const textBytes = Buffer.from(outcome.text, 'utf8');
  const imagesBytes = outcome.images.map((image) => decodeMediaAssetData(image.data));
  // Over the text and images this run would store, before any is allocated.
  const maxBytes = maxExtractionResultBytes();
  const resultBytes = imagesBytes.reduce((sum, bytes) => sum + bytes.byteLength, textBytes.length);
  if (resultBytes > maxBytes) throw new ExtractionResultTooLargeError(resultBytes, maxBytes);
  await admit({ stage: 'text', text: outcome.text });
  if (state.lost) return 'not-authorized';
  // Every entry this run allocates, so a run that is refused for certain can
  // remove what nothing will ever name.
  const allocated: string[] = [];
  const derivatives: OwnerExtractionDerivative[] = [];
  let textAssetId: string;
  try {
    textAssetId = await allocate(persistence, claim, state, textBytes, 'text/markdown');
    allocated.push(textAssetId);
    for (const [index, image] of outcome.images.entries()) {
      const imageBytes = imagesBytes[index]!;
      const assetId = await allocate(persistence, claim, state, imageBytes, image.mimeType);
      allocated.push(assetId);
      derivatives.push({
        id: createId(),
        kind: 'image',
        assetId,
        title: derivativeTitle(claim.originalName, image, index),
        mime: image.mimeType,
        bytes: imageBytes.byteLength,
        sha256: sha256Hex(imageBytes),
        ...(image.pageNumber === undefined ? {} : { pageNumber: image.pageNumber }),
        ...(image.timeMs === undefined ? {} : { timeMs: image.timeMs }),
        ...(image.key === undefined ? {} : { key: image.key }),
        ...(image.width === undefined ? {} : { width: image.width }),
        ...(image.height === undefined ? {} : { height: image.height }),
        ...(image.description === undefined ? {} : { description: image.description }),
      });
    }
  } catch (error) {
    // No publication was attempted: the entries allocated so far are named by
    // nothing and never will be. (The allocation that threw is not among
    // them; whether its entry was stored is not known, so it expires.)
    await releaseAllocations(persistence, claim, allocated);
    throw error;
  }
  if (state.lost) {
    await releaseAllocations(persistence, claim, allocated);
    return 'not-authorized';
  }
  let published: PublishOutcome;
  try {
    published = await publishOwnerMaterialExtraction(
      persistence.withTransaction,
      claim,
      {
        // Images that failed to download may download next time: such a
        // result is never reused, a new upload of these bytes extracts again.
        cacheKey: outcome.imagesNotDownloaded
          ? null
          : ownerExtractionCacheKey(source, outcome.extractor, options),
        text: {
          assetId: textAssetId,
          chars: outcome.text.length,
          ...(outcome.imageRefs === undefined ? {} : { imageRefs: outcome.imageRefs }),
        },
        extractor: { ...outcome.extractor, options },
        ...(fallback ? { fallback } : {}),
        stats: { ...outcome.stats },
        ...chapterRecognition,
        derivatives,
      },
      now(),
    );
  } catch (error) {
    // An entry allocated above is gone or under another owner: the root call
    // refused it before anything committed, so nothing was published, and a
    // fresh claim allocates again.
    if (error instanceof AssetRootTargetError) {
      await releaseAllocations(persistence, claim, allocated);
      throw new MaterialExtractionError('an extraction output is no longer stored', true, {
        cause: error,
      });
    }
    // Any other failure may have committed: the entries stay and expire if
    // nothing names them.
    throw error;
  }
  // A refusal writes nothing, so nothing names these entries.
  if (published !== 'published') await releaseAllocations(persistence, claim, allocated);
  return published;
}

/**
 * Remove entries a run allocated and is certain never to publish -- the
 * claim was lost, the source was deleted, or the publication was refused --
 * so they do not hold the owner's quota until they expire. One transaction,
 * under the owner the claim's source has now (a claim since the allocation
 * moved them to the account). The store refuses to remove an entry a root
 * holds, so this can never take bytes something keeps. A failure only warns:
 * the entries expire like any unpublished allocation.
 */
async function releaseAllocations(
  persistence: Persistence,
  claim: OwnerExtractionClaim,
  assetIds: readonly string[],
): Promise<void> {
  if (assetIds.length === 0) return;
  try {
    await persistence.withTransaction(async (tx) => {
      const ownerId = await forwardOwnerWrite(tx, claim.ownerId);
      const store = persistence.assetStoreIn(tx);
      for (const assetId of assetIds) {
        await store.remove(assetPrincipalForOwner(ownerId), assetId);
      }
    });
  } catch (error) {
    console.warn(
      `[owner-extraction] unpublished outputs of ${claim.materialId} left to expire`,
      error,
    );
  }
}

/**
 * Run a provider, a parsing service within {@link SERVICE_EXTRACTION_TIMEOUT_MS}.
 * One that runs out of time is not tried again by itself: the next attempt
 * would take as long.
 */
export async function withServiceTimeout<T>(
  providerId: string,
  signal: AbortSignal | undefined,
  extract: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  if (isSelfContainedExtractor(providerId)) return extract(signal);
  const timeout = AbortSignal.timeout(SERVICE_EXTRACTION_TIMEOUT_MS);
  try {
    return await extract(signal ? AbortSignal.any([signal, timeout]) : timeout);
  } catch (error) {
    if (!timeout.aborted || signal?.aborted) throw error;
    throw new MaterialExtractionError(
      `${providerId} did not finish within ${SERVICE_EXTRACTION_TIMEOUT_MS / 60_000} minutes`,
      false,
      { cause: error, reasonCode: 'service_unreachable' },
    );
  }
}

type ReuseResult = (
  extractor: { id: string; version: string },
  fallback?: MaterialExtractionFallback,
) => Promise<OwnerExtractionRunOutcome | undefined>;

/**
 * Fewer characters a page than this is what a scan leaves the built-in parser
 * (page numbers, a stamp), not a document that was read.
 */
const MIN_FALLBACK_CHARS_PER_PAGE = 10;

/** Whether a parser that stood in for the configured service found next to nothing. */
function hardlyAnyText({ text, stats }: SourceExtractionOutcome): boolean {
  const chars = text.replace(/\s+/g, '').length;
  return chars < MIN_FALLBACK_CHARS_PER_PAGE * Math.max(1, stats.pages ?? 0);
}

/**
 * Walk the plan's extractors in their order, trying the owner's earlier
 * result of each one after the first (the caller tried that) before running
 * it: a document fallback that once succeeded is reused when the providers
 * ahead of it fail, exactly as it would have been run. A result read after
 * the configured service failed says so (`fallback`), and the server's log
 * says why the service failed. The failure when every extractor fails is the
 * one the session chain reports.
 */
async function extractPlanned(
  plan: SourceExtractionPlan,
  claim: OwnerExtractionClaim,
  services: ExtractionServices,
  reuse: ReuseResult,
  signal?: AbortSignal,
): Promise<
  | { reused: OwnerExtractionRunOutcome }
  | {
      outcome: SourceExtractionOutcome;
      fallback?: MaterialExtractionFallback;
      chapters?: Awaited<ReturnType<typeof recognizeMaterialChapters>>;
    }
> {
  if (plan.kind === 'media') {
    const outcome = await withServiceTimeout(plan.provider.id, signal, (limited) =>
      runSourceExtraction(plan, claim.originalName, limited),
    );
    return { outcome };
  }
  const errors: string[] = [];
  const failures: unknown[] = [];
  let failedService: unknown;
  let fallback: MaterialExtractionFallback | undefined;
  for (const [index, provider] of plan.candidates.entries()) {
    const reused = index > 0 ? await reuse(provider, fallback) : undefined;
    if (reused) return { reused };
    try {
      const artifact = await withServiceTimeout(provider.id, signal, (limited) =>
        extractWithDocumentProvider(provider, plan, limited),
      );
      const outcome = await ownerDocumentOutcome(artifact, provider, { signal });
      if (fallback && hardlyAnyText(outcome)) {
        throw new MaterialExtractionError('the file holds hardly any text to read', false, {
          reasonCode: 'no_text_extracted',
        });
      }
      return { outcome, ...(fallback ? { fallback } : {}) };
    } catch (error) {
      // A cancelled run stops here; it is no provider's failure to fall back from.
      if (error instanceof DocumentImageParseError || signal?.aborted) throw error;
      errors.push(documentFailureLine(provider, error));
      failures.push(error);
      // The source itself was refused: no other provider is tried for it.
      if (error instanceof MaterialSourceRefusedError) break;
      if (provider.id === services.document?.providerId && !isSelfContainedExtractor(provider.id)) {
        failedService = error;
        const reasonCode = serviceFailureReason(error);
        fallback = { service: provider.id, ...(reasonCode ? { reasonCode } : {}) };
        console.warn(
          `[owner-extraction] ${claim.materialId}: ${provider.id} failed ` +
            `(${reasonCode ?? 'other'}), trying the built-in parsers: ${extractionLogText(error)}`,
        );
      }
    }
  }
  throw documentExtractionFailure(errors, failures, plan.noServiceConfigured, failedService);
}

/**
 * Publish an earlier result of the same owner for this source: the same
 * pool entries, rooted again under this source and derivatives of its own,
 * named after this source.
 * `miss` when the earlier result no longer holds -- its source changed or was
 * deleted, a root it held is withdrawn, or an entry it named is gone -- so
 * the caller extracts instead.
 */
async function publishReused(
  persistence: Persistence,
  claim: OwnerExtractionClaim,
  cacheKey: string,
  hit: { materialId: string; result: OwnerExtractionResult },
  fallback: MaterialExtractionFallback | undefined,
  createId: () => string,
  now: number,
): Promise<OwnerExtractionRunOutcome | 'miss'> {
  const publication: OwnerExtractionPublication = {
    cacheKey,
    donor: {
      materialId: hit.materialId,
      revision: hit.result.revision,
      roots: [
        { rootId: hit.materialId, assetId: hit.result.text.assetId },
        ...hit.result.derivatives.map((derivative) => ({
          rootId: derivative.id,
          assetId: derivative.assetId,
        })),
      ],
    },
    text: hit.result.text,
    extractor: hit.result.extractor,
    ...(fallback ? { fallback } : {}),
    stats: hit.result.stats,
    ...(hit.result.chapters ? { chapters: hit.result.chapters } : {}),
    ...(hit.result.chapterPageCount === undefined
      ? {}
      : { chapterPageCount: hit.result.chapterPageCount }),
    derivatives: hit.result.derivatives.map((derivative, index) => ({
      ...derivative,
      id: createId(),
      title: derivativeTitle(claim.originalName, derivative, index),
    })),
  };
  try {
    const outcome = await publishOwnerMaterialExtraction(
      persistence.withTransaction,
      claim,
      publication,
      now,
    );
    if (outcome === 'donor-changed') return 'miss';
    return outcome === 'published' ? 'reused' : outcome;
  } catch (error) {
    if (error instanceof AssetRootTargetError) return 'miss';
    throw error;
  }
}

const CLAIM_LOCK_KEY = 'owner-materials:library-extraction-claim';

export interface OwnerExtractionWorkerOptions {
  /** One owner's sources running at once, across every process. */
  perOwnerLimit?: number;
  leaseTtlMs?: number;
  heartbeatIntervalMs?: number;
  /** Aborted when the runner stops: the run is cancelled and its claim handed back. */
  signal?: AbortSignal;
}

/** Wake the notification streams of the owner: the processing of its material began or ended. */
const announce = (db: Queryable, { ownerId }: OwnerExtractionClaim) =>
  notifyDurableAgentEvent(db, { kind: 'owner-resources', ownerId });

/**
 * Claim and run one source. `false` when there was nothing to claim. A
 * failure is settled under the claim's token; a claim found lost is not
 * settled, so it can never settle the claim that replaced it.
 */
export async function runNextOwnerExtraction(
  dependencies: OwnerExtractionDependencies,
  options: OwnerExtractionWorkerOptions = {},
): Promise<boolean> {
  const now = dependencies.now ?? Date.now;
  const { pool } = dependencies.persistence;
  const claim = await dependencies.persistence.withTransaction(async (tx) => {
    // One claim at a time, so the limit per owner holds across claimers.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CLAIM_LOCK_KEY]);
    const claimed = await claimNextOwnerMaterialExtraction(tx, {
      leaseTtlMs: options.leaseTtlMs ?? OWNER_EXTRACTION_LEASE_TTL_MS,
      now: now(),
      createToken: randomUUID,
      perOwnerLimit: options.perOwnerLimit ?? perOwnerExtractionLimit(),
    });
    if (claimed) await announce(tx, claimed);
    return claimed;
  });
  if (!claim) return false;
  const lost = new AbortController();
  const state: OwnerExtractionRunState = {
    lost: false,
    signal: options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal,
  };
  const heartbeat = setInterval(() => {
    heartbeatOwnerMaterialExtraction(pool, claim, now()).then(
      (current) => {
        if (current) return;
        state.lost = true;
        lost.abort(new OwnerExtractionClaimLostError(claim.materialId));
      },
      (error) => {
        // A heartbeat that did not land renews nothing; the lease decides.
        if (isDatabaseConnectionError(error)) return;
        console.warn('[owner-extraction] heartbeat failed', error);
      },
    );
  }, options.heartbeatIntervalMs ?? OWNER_EXTRACTION_HEARTBEAT_MS);
  try {
    await runClaimedOwnerExtraction(claim, dependencies, state);
  } catch (error) {
    // Nothing to settle: the lease expires, and the source is claimed again.
    if (isDatabaseConnectionError(error)) throw error;
    // A cancelled run settles nothing: the claim is someone else's, or the
    // runner stopped and hands it back for the next one to take.
    if (options.signal?.aborted && !state.lost) {
      await releaseOwnerMaterialExtractionClaim(pool, claim);
    } else if (
      !(error instanceof OwnerExtractionClaimLostError) &&
      !state.lost &&
      !state.signal?.aborted
    ) {
      const reason = extractionLogText(error);
      // The diagnostic is for operators: tools give the model only a stable reason.
      console.warn(`[owner-extraction] ${claim.materialId} failed: ${reason}`);
      await settleOwnerMaterialExtractionFailure(pool, claim, {
        reason,
        now: now(),
        ...settlementOf(error, state),
      });
    }
  } finally {
    clearInterval(heartbeat);
  }
  await announce(pool, claim);
  return true;
}

/** How a failure settles: whether to try again, its public reason, and what a host reads of it. */
function settlementOf(
  error: unknown,
  { allowed }: OwnerExtractionRunState,
): Omit<Parameters<typeof settleOwnerMaterialExtractionFailure>[2], 'reason' | 'now'> {
  const refusal = error instanceof MaterialRefusedError ? error : undefined;
  const host = refusal ? undefined : classifyHostFailure(error);
  const refused = error instanceof ExtractionRefusedError;
  const authorization = error instanceof ModelAuthorizationError ? error : undefined;
  // A host that refused is not asked again until the owner tries again.
  const retryable =
    !refused && !authorization && (host ? host.retryable : isTransientExtractionError(error));
  return {
    retryable,
    ...(error instanceof OwnerMaterialBytesUnavailableError
      ? { reasonCode: 'source_unavailable' as const }
      : error instanceof ExtractionResultTooLargeError
        ? { reasonCode: 'too_complex' as const }
        : error instanceof MaterialExtractionError
          ? { reasonCode: error.reasonCode, reasonValues: error.reasonValues }
          : {}),
    details: {
      errorCode: refusal?.code ?? authorization?.code ?? host?.errorCode ?? 'EXTRACTION_FAILED',
      ...(authorization ? { httpStatus: authorization.httpStatus } : {}),
      ...(host?.statusCode ? { httpStatus: host.statusCode } : {}),
      retryable: refused ? (host?.retryable ?? false) : retryable,
      ...(refusal || refused || authorization ? { error: (error as Error).message } : {}),
      ...(allowed ? { originalAllowed: true as const } : {}),
    },
  };
}

export interface OwnerExtractionRunnerHandle {
  /**
   * Stop claiming, then wait for the runs under way, up to `timeoutMs`
   * (default 15 s). `drained: false` means some are still running -- a
   * provider that never returns, say -- and the caller decides what to do;
   * see {@link startOwnerExtractionRunner}.
   */
  stop(options?: { timeoutMs?: number }): Promise<{ drained: boolean; running: number }>;
}

export interface OwnerExtractionRunnerOptions extends OwnerExtractionWorkerOptions {
  /** The run dependencies; by default this deployment's persistence and providers. */
  dependencies?: () => Promise<OwnerExtractionDependencies>;
  scanIntervalMs?: number;
  maxConcurrent?: number;
}

/**
 * Start the process-scoped scanner of owner-level extraction, beside the
 * session chain's (`./runner.ts`): every interval it fills its free slots
 * with {@link runNextOwnerExtraction}. Claims, leases and the claim budget
 * keep several instances from running one source twice; a run whose claim
 * is lost publishes nothing. An upload or a Retry wakes it before the
 * interval is over. `stop` stops claiming, cancels the runs under way (such a
 * run settles nothing and hands its claim back) and waits for them, so
 * shutdown closes the pool only after them.
 *
 * The wait is bounded, because a provider call cannot be cancelled and may
 * never return, and a shutdown must end. When it runs out, `stop` says so
 * (`drained: false`) instead of pretending the runs finished. A run still
 * going when the pool closes cannot write anything: every write of a run is
 * a transaction of its own that checks its claim, so it fails rather than
 * commits; its lease then expires and another instance claims the source
 * again, within the claim budget, while the stale claim stays refused.
 */
export function startOwnerExtractionRunner(
  options: OwnerExtractionRunnerOptions = {},
): OwnerExtractionRunnerHandle {
  const dependencies =
    options.dependencies ??
    (async (): Promise<OwnerExtractionDependencies> => {
      const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
      return { persistence: await getServerPersistenceProvider(process.env.DATABASE_URL ?? '') };
    });
  const scanIntervalMs = options.scanIntervalMs ?? agentRuntimeConfig.scanIntervalMs;
  const maxConcurrent = options.maxConcurrent ?? materialExtractionConcurrency();
  const running = new Set<Promise<void>>();
  let stopping = false;
  // Cancels what the runs under way can stop (image downloads) once stopping.
  const stopped = new AbortController();

  const scan = async () => {
    if (stopping) return;
    try {
      const resolved = await dependencies();
      for (let slot = running.size; !stopping && slot < maxConcurrent; slot += 1) {
        const run: Promise<void> = runNextOwnerExtraction(resolved, {
          ...options,
          signal: stopped.signal,
        })
          .then((claimed) => {
            // There may be more waiting than there were free slots.
            if (claimed) queueMicrotask(() => void scan());
          })
          .catch((error) => {
            if (isDatabaseConnectionError(error)) return;
            console.error('[owner-extraction] run failed before settlement', error);
          })
          .finally(() => running.delete(run));
        running.add(run);
      }
    } catch (error) {
      if (!isDatabaseConnectionError(error)) {
        console.error('[owner-extraction] scan failed', error);
      }
    }
  };
  const timer = setInterval(() => void scan(), scanIntervalMs);
  void scan();
  const wake = () => void scan();
  registerMaterialExtractorWake(wake);

  return {
    async stop(stopOptions) {
      stopping = true;
      unregisterMaterialExtractorWake(wake);
      clearInterval(timer);
      stopped.abort(new Error('owner extraction runner stopped'));
      const deadline = Date.now() + (stopOptions?.timeoutMs ?? 15_000);
      while (running.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return { drained: running.size === 0, running: running.size };
    },
  };
}
