/**
 * Extraction at upload: an owner material's text and images are extracted in
 * the background as soon as it is uploaded (`POST /api/materials`), so a run
 * that uses it later reads the stored result instead of extracting it then.
 *
 * - The state is the material row's `extraction` (`idle → extracting →
 *   ready | failed`, see `lib/persistence/owner-materials.ts`). A worker holds
 *   an `extracting` material under a heartbeat lease, as generation runs are
 *   held: a crash or a restart leaves a lease that goes stale, and the next
 *   scan (of any process) takes the extraction over.
 * - The extraction is the run's own (`analyzeMaterial`, through the owner's
 *   document slot, with the material-analysis step's time budget), so a run
 *   reading the stored result generates exactly what extracting it then
 *   would have.
 * - The result (the text, and the images with their bytes inline) is one
 *   object next to the material's bytes (`materialExtractionResultKey`): it
 *   carries no link to the extractor's own storage (images an extractor
 *   answered as URLs are downloaded into it, see `./inline-images.ts`), and it
 *   lives as long as the material and is deleted with it. A run copies the
 *   images into course assets when it uses them, as before, so releasing a
 *   material never touches a course.
 * - The same bytes uploaded again by the same owner reuse a ready extraction
 *   made under the same extraction services (a copy of its result) instead of
 *   extracting them again.
 */
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { randomUUID } from 'node:crypto';

import { buildDocumentBundle, type ParsedDocumentImage } from '@/lib/document/bundle';
import { MAX_REMOTE_IMAGE_BATCH_BYTES } from '@/lib/server/bounded-download';
import { normalizeDocumentMimeType } from '@/lib/document/mime';
import { MAX_VISION_IMAGES } from '@/lib/constants/generation';
import { createLogger } from '@/lib/logger';
import {
  claimOwnerMaterialExtraction,
  findReusableOwnerMaterialExtraction,
  getReadyOwnerMaterials,
  heartbeatOwnerMaterialExtraction,
  materialMediaKind,
  releaseOwnerMaterialExtraction,
  settleOwnerMaterialExtraction,
  startOwnerMaterialExtractions,
  listOwnerMaterialResultKeys,
  MaterialQuotaExceededError,
  sweepUnusedOwnerMaterials,
  type OwnerMaterialExtraction,
  type OwnerMaterialExtractionClaim,
  type OwnerMaterialRecord,
  type OwnerMaterialTruncation,
} from '@/lib/persistence/owner-materials';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { ClassroomMaterialsUnavailableError } from '@/lib/server/classroom-materials';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import {
  classifyHostFailure,
  runGenerationExecution,
} from '@/lib/server/generation-run-hooks/runtime';
import { STEP_DEADLINES_MS } from '@/lib/server/generation/run/deadline';
import { StepRefusal } from '@/lib/server/generation/steps/context';
import { jsonChunks } from '@/lib/server/json-chunks';
import { analyzeMaterial } from '@/lib/server/generation/steps/material-analysis';
import {
  isTransientExtractionError,
  MaterialExtractionError,
} from '@/lib/server/material-extraction/errors';
import {
  resolveExtractionServices,
  type ExtractionServices,
} from '@/lib/server/material-extraction/services';
import { backgroundWorkspaceId } from '@/lib/server/model-config/runtime';
import type { ParsedPdfContent } from '@/lib/types/pdf';

import {
  deleteMaterialObjects,
  getMaterialByteStore,
  materialExtractionResultKey,
  materialExtractionResultPrefix,
  type MaterialByteStore,
} from './bytes';
import {
  registerOwnerMaterialExtractor,
  unregisterOwnerMaterialExtractor,
  wakeOwnerMaterialExtractor,
  type OwnerMaterialExtractorHandle,
} from './extractor-wake';
import { imagesAreInline, inlineRemoteImages, remoteImageUrl } from './inline-images';

const log = createLogger('MaterialExtraction');

/** The stored result of one material's extraction: what the run's bundle reads of it. */
export interface MaterialExtractionResult {
  version: 1;
  text: string;
  pageCount?: number;
  /** The images as the extraction found them, each with its bytes as a data URL. */
  images: Array<Omit<ParsedDocumentImage, 'sourceDocumentId'>>;
}

/** The images of a parsed material as the generation preview reads them off the extraction. */
function resultOf(parsed: ParsedPdfContent): MaterialExtractionResult {
  return {
    version: 1,
    text: parsed.text,
    ...(parsed.metadata?.pageCount !== undefined ? { pageCount: parsed.metadata.pageCount } : {}),
    // The extractor's own list, else its bare data URLs.
    images: parsed.metadata?.pdfImages
      ? parsed.metadata.pdfImages.map((image) => ({
          id: image.id,
          src: image.src || '',
          pageNumber: image.pageNumber ?? 1,
          description: image.description,
          width: image.width,
          height: image.height,
        }))
      : (parsed.images ?? []).map((src, index) => ({
          id: `img_${index + 1}`,
          src,
          pageNumber: 1,
        })),
  };
}

/**
 * What a bundle of these parts leaves out: the text over the outline's budget
 * and the images past the vision limit. The run warns about the bundle it
 * generates from; one material's own truncation is this over that material
 * alone.
 */
export function bundleTruncation(
  bundle: Pick<
    ReturnType<typeof buildDocumentBundle>,
    'totalRawTextLength' | 'textContentBudget' | 'totalImageCount'
  >,
): OwnerMaterialTruncation {
  return {
    ...(bundle.totalRawTextLength > bundle.textContentBudget
      ? { textChars: bundle.textContentBudget }
      : {}),
    ...(bundle.totalImageCount > MAX_VISION_IMAGES
      ? { images: { total: bundle.totalImageCount, max: MAX_VISION_IMAGES } }
      : {}),
  };
}

/** The extraction services a material's extraction runs with, for its owner. */
async function ownerExtractionServices(ownerId: string): Promise<ExtractionServices> {
  return resolveExtractionServices(await backgroundWorkspaceId(ownerId));
}

/** A JSON value with its object keys sorted, so equal settings serialize equally. */
function canonical(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value ?? null;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonical(entry)]),
  );
}

/**
 * What picks and runs a material's extractor: its normalized type (which
 * selects a document or a media extractor), the document service (provider,
 * model, endpoint, options, origin) and the speech service (provider, model,
 * endpoint). A ready extraction of the same bytes is reused only under the
 * same identity (the owner may have switched services to get a better
 * extraction). Credentials are left out: they do not change the result.
 */
export function extractionIdentityKey(mimeType: string, services: ExtractionServices): string {
  const document = services.document;
  return JSON.stringify([
    mimeType.toLowerCase(),
    services.documentStatus ?? null,
    document
      ? [
          document.providerId,
          document.modelId ?? null,
          document.baseUrl ?? null,
          document.origin,
          canonical(document.options ?? null),
        ]
      : null,
    services.asr
      ? [services.asr.providerId, services.asr.modelId ?? null, services.asr.baseUrl ?? null]
      : null,
  ]);
}

/** How long before the extraction's budget runs out its image downloads stop. */
const IMAGE_DEADLINE_MARGIN_MS = 30_000;

/** The bytes `value` takes in a stored result (UTF-8 JSON). */
function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * What one downloaded image adds besides its base64 payload: the `data:` URL's
 * prefix (`data:image/jpeg;base64,` and the like) and base64's padding of the
 * last 1-2 bytes.
 */
const INLINE_IMAGE_OVERHEAD_BYTES = 64;

/**
 * How many bytes the extractor's linked images may download together so the
 * stored result still fits `maxBytes`: the room the result leaves with every
 * linked image's entry in place but its source empty (the text, the metadata,
 * the inline images), less each linked image's data-URL overhead, at 3 raw
 * bytes for every 4 bytes of base64.
 */
export function remoteImageByteBudget(result: MaterialExtractionResult, maxBytes: number): number {
  let linked = 0;
  const base = serializedBytes({
    ...result,
    images: result.images.map((image) => {
      if (!remoteImageUrl(image.src)) return image;
      linked += 1;
      return { ...image, src: '' };
    }),
  });
  const room = maxBytes - base - linked * INLINE_IMAGE_OVERHEAD_BYTES;
  return Math.max(0, Math.min(MAX_REMOTE_IMAGE_BATCH_BYTES, Math.floor((room * 3) / 4)));
}

/**
 * `result` with its downloaded images (`downloaded`) dropped from the end
 * until it serializes within `maxBytes`, and how many were dropped. Images the
 * extractor answered inline are never dropped: a result over the limit without
 * any downloaded image fails as it always has (`ExtractionResultTooLargeError`).
 */
export function fitDownloadedImages(
  result: MaterialExtractionResult,
  downloaded: ReadonlySet<object>,
  maxBytes: number,
): { result: MaterialExtractionResult; dropped: number } {
  const images = [...result.images];
  let size = serializedBytes(result);
  let dropped = 0;
  while (size > maxBytes) {
    const index = images.findLastIndex((image) => downloaded.has(image));
    if (index === -1) break;
    // Its entry and the comma before or after it.
    size -= serializedBytes(images[index]) + (images.length > 1 ? 1 : 0);
    images.splice(index, 1);
    dropped += 1;
    // The arithmetic is exact for JSON.stringify; confirm before stopping.
    if (size <= maxBytes) size = serializedBytes({ ...result, images });
  }
  return { result: dropped > 0 ? { ...result, images } : result, dropped };
}

/**
 * The result of a parsed material with every image's bytes inline: images the
 * extractor answered as URLs are downloaded, as many as the stored result can
 * hold besides its text (the rest from the end are left out), and an image
 * that cannot be downloaded is left out; both are counted, and so are, apart,
 * the ones left out that another attempt may download (`imagesRetryable`).
 */
async function inlineResultOf(
  parsed: ParsedPdfContent,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<{ result: MaterialExtractionResult; imagesSkipped: number; imagesRetryable: number }> {
  const result = resultOf(parsed);
  if (imagesAreInline(result.images)) return { result, imagesSkipped: 0, imagesRetryable: 0 };
  const maxBytes = maxExtractionResultBytes();
  const { images, skipped, retryable } = await inlineRemoteImages(result.images, {
    signal,
    deadline,
    maxTotalBytes: remoteImageByteBudget(result, maxBytes),
  });
  // A downloaded image is a new object; an inline one is the extractor's own.
  const extracted = new Set<object>(result.images);
  const downloaded = new Set<object>(images.filter((image) => !extracted.has(image)));
  // What did not fit is left out again next time: never retryable.
  const fitted = fitDownloadedImages({ ...result, images }, downloaded, maxBytes);
  return {
    result: fitted.result,
    imagesSkipped: skipped + fitted.dropped,
    imagesRetryable: retryable.length,
  };
}

/**
 * Whether a ready extraction left out images another attempt may download.
 * One stored before the two were told apart counts every image it left out.
 */
function leftOutRetryableImages(extraction: OwnerMaterialExtraction): boolean {
  if (!extraction.imagesSkipped) return false;
  return (extraction.imagesRetryable ?? extraction.imagesSkipped) > 0;
}

/**
 * Whether a stored result can be reused as it is: every image carries its
 * bytes. A result stored with an extractor's image URLs (before they were
 * downloaded at extraction) is extracted again instead.
 */
function isSelfContainedResult(bytes: Buffer): boolean {
  try {
    const result = JSON.parse(bytes.toString('utf8')) as Partial<MaterialExtractionResult>;
    return Array.isArray(result?.images) && imagesAreInline(result.images);
  } catch {
    return false;
  }
}

/** The largest stored result one extraction may produce (its text and images). */
export function maxExtractionResultBytes(): number {
  const raw = process.env.OPENMAIC_MATERIAL_EXTRACTION_MAX_RESULT_MB?.trim();
  if (!raw) return 100 * 1024 * 1024;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `OPENMAIC_MATERIAL_EXTRACTION_MAX_RESULT_MB must be a positive integer, got ${JSON.stringify(raw)}`,
    );
  }
  return value * 1024 * 1024;
}

/** An extraction produced more than {@link maxExtractionResultBytes}. */
export class ExtractionResultTooLargeError extends StepRefusal<'EXTRACTION_RESULT_TOO_LARGE'> {
  constructor(bytes: number, maxBytes: number) {
    super(
      'EXTRACTION_RESULT_TOO_LARGE',
      `The extracted text and images take ${Math.ceil(bytes / 1024 / 1024)} MB, more than the ${Math.floor(maxBytes / 1024 / 1024)} MB a material may keep; split the file or reduce its images`,
    );
    this.name = 'ExtractionResultTooLargeError';
  }
}

/** The stored result of a material whose extraction is ready. */
export async function readMaterialExtractionResult(
  material: Pick<OwnerMaterialRecord, 'id' | 'extraction'>,
  byteStore: MaterialByteStore = getMaterialByteStore(),
): Promise<MaterialExtractionResult> {
  const resultKey = material.extraction?.resultKey;
  if (material.extraction?.status !== 'ready' || !resultKey) {
    throw new Error(`Material ${material.id} has no stored extraction`);
  }
  const raw = await byteStore.get(resultKey);
  const result = JSON.parse(raw.toString('utf8')) as MaterialExtractionResult;
  if (result?.version !== 1 || typeof result.text !== 'string' || !Array.isArray(result.images)) {
    throw new Error('The stored material extraction is not readable');
  }
  return result;
}

export interface MaterialExtractionDependencies {
  byteStore?: MaterialByteStore;
  services?: (ownerId: string) => Promise<ExtractionServices>;
  /** The extraction itself (the run's `analyzeMaterial`); replaced by tests. */
  analyze?: typeof analyzeMaterial;
  /** The extraction's time budget: the material-analysis step's. */
  deadlineMs?: number;
}

/** Exhausting a course upload's full budget must not automatically reparse all its chunks. */
export class MaterialExtractionTimeoutError extends Error {
  readonly retryable = false;

  constructor(materialId: string, ms: number) {
    super(`The extraction of material ${materialId} did not finish within ${ms / 1000} s`);
    this.name = 'MaterialExtractionTimeoutError';
  }
}

/**
 * Extract one material (or reuse a ready extraction of the same bytes) and
 * store the result under this attempt's own key. Answers the material's
 * `ready` extraction, which publishes that key; throws the extraction's
 * failure. `onStored` is told the key once the object exists, so a caller
 * that does not publish it can delete it.
 *
 * The extractor gets `signal` (with the time budget folded in) and stops its
 * requests and commands on it; this waits until the extractor has actually
 * settled, so the caller's slot stays taken while provider work is running.
 * The budget starts over when a file that waited behind others gets its turn
 * (`onWaiting` is told of both), and does not run while it waits.
 */
export async function extractOwnerMaterial(
  material: OwnerMaterialRecord,
  attempt: string,
  signal: AbortSignal,
  dependencies: MaterialExtractionDependencies & {
    onStored?: (key: string) => void;
    onWaiting?: (waiting: boolean) => void;
  } = {},
): Promise<OwnerMaterialExtraction> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const byteStore = dependencies.byteStore ?? getMaterialByteStore();
  const fileName = material.originalName ?? material.id;
  const mimeType = normalizeDocumentMimeType({ mimeType: material.mime, fileName });
  const services = await (dependencies.services ?? ownerExtractionServices)(material.ownerId);
  const identityKey = extractionIdentityKey(mimeType, services);
  const resultKey = materialExtractionResultKey(material.ossKey, attempt);
  const store = async (bytes: Buffer) => {
    const maxBytes = maxExtractionResultBytes();
    if (bytes.byteLength > maxBytes)
      throw new ExtractionResultTooLargeError(bytes.byteLength, maxBytes);
    dependencies.onStored?.(resultKey);
    await byteStore.put(resultKey, bytes, 'application/json');
    return bytes.byteLength;
  };

  const reusable = await findReusableOwnerMaterialExtraction(pool, material, identityKey);
  if (reusable?.extraction?.resultKey) {
    try {
      const reused = await byteStore.get(reusable.extraction.resultKey);
      // Images left out may download next time (a deadline, a host error):
      // such a result is not reused, the new upload extracts again. Images
      // left out by a limit would be left out again: that result is reused.
      if (!leftOutRetryableImages(reusable.extraction) && isSelfContainedResult(reused)) {
        const resultBytes = await store(reused);
        const {
          updatedAt: _updatedAt,
          claimedAt: _claimedAt,
          resultKey: _resultKey,
          ...extraction
        } = reusable.extraction;
        log.info(`material ${material.id}: reused the extraction of ${reusable.id}`);
        return { ...extraction, resultKey, resultBytes };
      }
      log.info(
        `material ${material.id}: the extraction of ${reusable.id} lacks images; extracting`,
      );
    } catch (error) {
      if (error instanceof ExtractionResultTooLargeError) throw error;
      // The other material went in between: extract these bytes after all.
      log.warn(`material ${material.id}: reusing ${reusable.id} failed; extracting`, error);
    }
  }

  const deadlineMs = dependencies.deadlineMs ?? STEP_DEADLINES_MS.materialAnalysis;
  const timeout = new AbortController();
  // Image downloads stop a little before the budget runs out: the images not
  // downloaded by then are left out and the text is still stored.
  const imagesDeadline = new AbortController();
  let timers: NodeJS.Timeout[] = [];
  const stopBudget = () => {
    timers.forEach(clearTimeout);
    timers = [];
  };
  const startBudget = () => {
    stopBudget();
    timers = [
      setTimeout(
        () => timeout.abort(new MaterialExtractionTimeoutError(material.id, deadlineMs)),
        deadlineMs,
      ),
      setTimeout(
        () => imagesDeadline.abort(new Error('image downloads ran out of time')),
        deadlineMs - Math.min(IMAGE_DEADLINE_MARGIN_MS, Math.floor(deadlineMs / 10)),
      ),
    ];
    for (const timer of timers) timer.unref();
  };
  const onWaiting = (waiting: boolean) => {
    if (waiting) stopBudget();
    else startBudget();
    dependencies.onWaiting?.(waiting);
  };
  startBudget();
  const callSignal = AbortSignal.any([signal, timeout.signal]);
  let parsed: ParsedPdfContent;
  let result: MaterialExtractionResult;
  let imagesSkipped: number;
  let imagesRetryable: number;
  try {
    parsed = await (dependencies.analyze ?? analyzeMaterial)(
      {
        source: {
          fileName,
          fileSize: material.bytes,
          mimeType,
          buffer: await byteStore.get(material.ossKey),
        },
        services,
        request: {},
        redactCallerInput: false,
      },
      { log, signal: callSignal, onWaiting },
    );
    // Within the budget too: images answered as URLs are downloaded now.
    ({ result, imagesSkipped, imagesRetryable } = await inlineResultOf(
      parsed,
      callSignal,
      imagesDeadline.signal,
    ));
  } catch (error) {
    // Ended by the caller or the budget: say so, not how the extractor broke off.
    if (callSignal.aborted) throw callSignal.reason ?? error;
    throw error;
  } finally {
    stopBudget();
  }
  // An extractor that ignored the signal finished anyway: the work is dropped.
  callSignal.throwIfAborted();
  if (imagesSkipped > 0) {
    log.warn(`material ${material.id}: ${imagesSkipped} image(s) could not be stored; left out`);
  }
  const serialized: Buffer[] = [];
  for await (const chunk of jsonChunks(result)) serialized.push(chunk);
  const resultBytes = await store(Buffer.concat(serialized));
  const alone = buildDocumentBundle([
    {
      source: {
        id: material.id,
        name: fileName,
        size: material.bytes,
        ...(material.mime ? { mimeType: material.mime } : {}),
        order: 0,
      },
      text: result.text,
      rawTextLength: result.text.length,
      ...(result.pageCount !== undefined ? { pageCount: result.pageCount } : {}),
      images: result.images,
    },
  ]);
  const truncated = bundleTruncation(alone);
  return {
    status: 'ready',
    textChars: result.text.length,
    ...(result.pageCount !== undefined ? { pageCount: result.pageCount } : {}),
    imageCount: result.images.length,
    ...(imagesSkipped > 0 ? { imagesSkipped, imagesRetryable } : {}),
    ...(Object.keys(truncated).length > 0 ? { truncated } : {}),
    ...(parsed.metadata?.parser ? { extractor: String(parsed.metadata.parser) } : {}),
    identityKey,
    resultKey,
    resultBytes,
  };
}

/**
 * The failed extraction a failure leaves: its message, kind and whether trying
 * again may help. Authorization refusals retain their identity before host classification.
 */
export function failedExtraction(error: unknown): OwnerMaterialExtraction {
  if (error instanceof ModelAuthorizationError) {
    return {
      status: 'failed',
      error: error.message,
      errorCode: error.code,
      httpStatus: error.httpStatus,
      retryable: false,
    };
  }
  const host = classifyHostFailure(error);
  if (host) {
    return {
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
      errorCode: host.errorCode,
      retryable: host.retryable,
    };
  }
  return {
    status: 'failed',
    error: error instanceof Error ? error.message : String(error),
    errorCode:
      error instanceof StepRefusal
        ? error.reason
        : error instanceof MaterialExtractionTimeoutError
          ? 'EXTRACTION_TIMEOUT'
          : error instanceof MaterialQuotaExceededError
            ? 'MATERIAL_QUOTA_EXCEEDED'
            : 'EXTRACTION_FAILED',
    retryable: isTransientExtractionError(error),
    ...(error instanceof MaterialExtractionError &&
    (error.reasonCode === 'pages_failed' ||
      error.reasonCode === 'too_many_pages' ||
      error.reasonCode === 'pptx_no_text' ||
      error.reasonCode === 'too_complex')
      ? { reasonCode: error.reasonCode, reasonValues: error.reasonValues }
      : {}),
  };
}

interface ExtractionLeaseOptions extends MaterialExtractionDependencies {
  heartbeatIntervalMs: number;
  /** Aborted when the process stops: the lease is handed back for a takeover. */
  signal?: AbortSignal;
}

/**
 * Run one claimed extraction under a heartbeat and settle it. A heartbeat
 * that finds the lease gone (the material was deleted, its extraction
 * restarted, or another attempt took it over) aborts the extractor; the
 * attempt then deletes its own result object, never another attempt's.
 */
export async function runClaimedOwnerMaterialExtraction(
  claim: OwnerMaterialExtractionClaim,
  options: ExtractionLeaseOptions,
): Promise<void> {
  const { material, lease, attempt } = claim;
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const byteStore = options.byteStore ?? getMaterialByteStore();
  const lost = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal;
  let waiting = false;
  const heartbeat = setInterval(() => {
    void heartbeatOwnerMaterialExtraction(pool, material.id, lease, { waiting })
      .then((held) => {
        if (!held) lost.abort(new Error(`material ${material.id}: extraction lease lost`));
      })
      .catch((error) => log.warn(`material ${material.id}: heartbeat failed`, error));
  }, options.heartbeatIntervalMs);
  heartbeat.unref?.();
  let stored: string | undefined;
  const dropOwnResult = async () => {
    if (!stored) return;
    await byteStore
      .delete(stored)
      .catch((error) => log.warn(`material ${material.id}: result cleanup failed`, error));
  };
  let extraction: OwnerMaterialExtraction;
  try {
    // Inside the host's execution context; a host that refuses to run it
    // fails the extraction with its classified failure.
    const run = await runGenerationExecution(
      {
        kind: 'material-extraction',
        materialId: material.id,
        ownerId: material.ownerId,
        currentOwnerId: material.ownerId,
      },
      () =>
        extractOwnerMaterial(material, attempt, signal, {
          ...options,
          byteStore,
          onStored: (key) => {
            stored = key;
          },
          onWaiting: (value) => {
            waiting = value;
          },
        }),
    );
    if (!run.ran) throw run.error;
    extraction = run.value;
  } catch (error) {
    await dropOwnResult();
    if (lost.signal.aborted) {
      log.info(`material ${material.id}: extraction dropped (deleted or taken over)`);
      return;
    }
    if (signal.aborted) {
      // Stopping: the next process (or this one, restarted) resumes it.
      await releaseOwnerMaterialExtraction(pool, material.id, lease);
      return;
    }
    log.warn(`material ${material.id}: extraction failed`, error);
    await settleOwnerMaterialExtraction(pool, material.id, lease, failedExtraction(error));
    return;
  } finally {
    clearInterval(heartbeat);
  }
  let settled: boolean;
  try {
    // The result's bytes count against the owner's byte quota, checked under
    // the lock an upload's reservation takes.
    settled = await settleOwnerMaterialExtraction(pool, material.id, lease, extraction, {
      maxTotalBytes: agentRuntimeConfig.maxMaterialBytesPerOwner,
    });
  } catch (error) {
    await dropOwnResult();
    if (!(error instanceof MaterialQuotaExceededError)) throw error;
    log.warn(`material ${material.id}: extraction result over the owner's byte quota`);
    await settleOwnerMaterialExtraction(pool, material.id, lease, failedExtraction(error));
    return;
  }
  if (!settled) {
    // Another attempt holds it now, or it is gone: this result is nobody's.
    await dropOwnResult();
    log.info(`material ${material.id}: extraction result dropped (lease lost)`);
    return;
  }
  log.info(
    `material ${material.id} (${materialMediaKind(material.mime)}): extracted ` +
      `${extraction.textChars ?? 0} chars, ${extraction.imageCount ?? 0} images`,
  );
}

/** Per-process and per-owner limits of the background extractor. */
export interface ExtractorLimits {
  leaseTtlMs: number;
  perOwnerLimit: number;
}

/** The limits every process applies (the agent runtime's lease timing). */
export function extractorLimits(): ExtractorLimits {
  return { leaseTtlMs: agentRuntimeConfig.leaseTtlMs, perOwnerLimit: perOwnerExtractionLimit() };
}

/**
 * Claim one material's extraction and run it to its settlement. False when
 * there was nothing to claim. Exported for the contract tests.
 */
export async function runNextOwnerMaterialExtraction(
  workerId: string,
  options: ExtractionLeaseOptions & { leaseTtlMs: number; perOwnerLimit?: number },
): Promise<boolean> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const claim = await claimOwnerMaterialExtraction(pool, workerId, {
    leaseTtlMs: options.leaseTtlMs,
    perOwnerLimit: options.perOwnerLimit ?? perOwnerExtractionLimit(),
  });
  if (!claim) return false;
  await runClaimedOwnerMaterialExtraction(claim, options);
  return true;
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/** One owner's extractions running at once, across every process. */
export function perOwnerExtractionLimit(): number {
  return positiveIntegerEnv('OPENMAIC_MATERIAL_EXTRACTION_PER_OWNER', 2);
}

/** How long an unfinished upload reservation is kept before reclamation. */
export function unusedMaterialTtlMs(): number {
  return positiveIntegerEnv('OPENMAIC_UNUSED_MATERIAL_TTL_HOURS', 24) * 60 * 60 * 1000;
}

/** Extractions one process runs at once. */
export function materialExtractionConcurrency(): number {
  return positiveIntegerEnv('OPENMAIC_MATERIAL_EXTRACTION_CONCURRENCY', 2);
}

/** Start the process-scoped background extractor of owner materials. */
export function startOwnerMaterialExtractor(
  options: {
    workerId?: string;
    concurrency?: number;
    limits?: Partial<ExtractorLimits>;
    heartbeatIntervalMs?: number;
    scanIntervalMs?: number;
    /** How often unfinished reservations are swept (default hourly); 0 turns the sweep off. */
    sweepIntervalMs?: number;
  } & MaterialExtractionDependencies = {},
): OwnerMaterialExtractorHandle {
  const workerId = options.workerId ?? `${process.pid}:${randomUUID()}`;
  const concurrency = options.concurrency ?? materialExtractionConcurrency();
  const stopping = new AbortController();
  // By material id: a material this process extracts is never claimed by it
  // again (a lease of its own that went stale is left to another process).
  const running = new Map<string, Promise<void>>();
  let scanning = false;
  let rescan = false;

  const scan = async (): Promise<void> => {
    if (stopping.signal.aborted) return;
    if (scanning) {
      rescan = true;
      return;
    }
    scanning = true;
    try {
      do {
        rescan = false;
        const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
        const limits = { ...extractorLimits(), ...options.limits };
        while (running.size < concurrency && !stopping.signal.aborted) {
          const claim = await claimOwnerMaterialExtraction(pool, workerId, {
            ...limits,
            exclude: [...running.keys()],
          });
          if (!claim) break;
          const id = claim.material.id;
          const job: Promise<void> = runClaimedOwnerMaterialExtraction(claim, {
            ...options,
            heartbeatIntervalMs:
              options.heartbeatIntervalMs ?? agentRuntimeConfig.heartbeatIntervalMs,
            signal: stopping.signal,
          })
            .catch((error) => log.error(`material ${id}: extraction job failed`, error))
            .finally(() => {
              running.delete(id);
              if (!stopping.signal.aborted) void scan();
            });
          running.set(id, job);
        }
      } while (rescan && !stopping.signal.aborted);
    } catch (error) {
      log.error('extraction scan failed', error);
    } finally {
      scanning = false;
    }
  };

  const timer = setInterval(
    () => void scan(),
    options.scanIntervalMs ?? agentRuntimeConfig.scanIntervalMs,
  );
  timer.unref?.();
  void scan();

  // Uploads nobody used (an upload whose answer was lost, a composer closed
  // without its cleanup, a start that never happened) are deleted once old.
  const sweepIntervalMs = options.sweepIntervalMs ?? 60 * 60 * 1000;
  const sweep = () =>
    void sweepUnusedOwnerMaterialsNow(options.byteStore).catch((error) =>
      log.warn('unused material sweep failed', error),
    );
  const sweepTimer = sweepIntervalMs > 0 ? setInterval(sweep, sweepIntervalMs) : null;
  sweepTimer?.unref?.();
  if (sweepTimer) sweep();

  const handle: OwnerMaterialExtractorHandle = {
    workerId,
    wake: () => void scan(),
    async stop(stopOptions) {
      stopping.abort();
      unregisterOwnerMaterialExtractor(handle);
      clearInterval(timer);
      if (sweepTimer) clearInterval(sweepTimer);
      const deadline = Date.now() + (stopOptions?.timeoutMs ?? 15_000);
      while ((running.size > 0 || scanning) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
  };
  registerOwnerMaterialExtractor(handle);
  return handle;
}

/**
 * How old an unpublished result object must be before the sweep takes it: no
 * live attempt can still settle it (an attempt writes it at the end of its
 * extraction and settles right after, within its deadline and its lease).
 */
export function orphanResultAgeMs(): number {
  return 2 * (STEP_DEADLINES_MS.materialAnalysis + agentRuntimeConfig.leaseTtlMs);
}

/** Where the orphan sweep goes on from, across passes. */
let orphanCursor = '';

/**
 * Delete result objects of live materials that are not their published
 * result and are older than {@link orphanResultAgeMs}: what an attempt left
 * when it crashed after storing, failed to settle, or broke off a write (a
 * temporary file). Pages through the materials (`limit` per pass) and starts
 * over at the end. Answers how many objects it deleted.
 */
export async function sweepOrphanExtractionResults(
  byteStore: MaterialByteStore,
  { limit = 500, now = Date.now() }: { limit?: number; now?: number } = {},
): Promise<number> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const materials = await listOwnerMaterialResultKeys(pool, orphanCursor, limit);
  orphanCursor = materials.length < limit ? '' : materials[materials.length - 1]!.id;
  const before = now - orphanResultAgeMs();
  let deleted = 0;
  for (const material of materials) {
    for (const object of await byteStore.list(materialExtractionResultPrefix(material.ossKey))) {
      if (object.key === material.resultKey || object.modifiedAt >= before) continue;
      await byteStore.delete(object.key);
      deleted += 1;
    }
  }
  return deleted;
}

/** One pass of reservation and deleted-object cleanup, with this deployment's TTL. */
export async function sweepUnusedOwnerMaterialsNow(
  byteStore: MaterialByteStore = getMaterialByteStore(),
): Promise<{ marked: number; removed: number; orphans: number }> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const swept = await sweepUnusedOwnerMaterials(pool, {
    untouchedBefore: Date.now() - unusedMaterialTtlMs(),
    deleteObjects: (ossKey) => deleteMaterialObjects(byteStore, ossKey),
  });
  const orphans = await sweepOrphanExtractionResults(byteStore);
  if (swept.marked > 0 || swept.removed > 0 || orphans > 0) {
    log.info(
      `swept ${swept.marked} unused material(s), removed ${swept.removed}, ` +
        `${orphans} unpublished result object(s)`,
    );
  }
  return { ...swept, orphans };
}

/** A material's extraction failed: the run's material step fails with its error. */
export class MaterialExtractionFailedError extends StepRefusal<string> {
  constructor(
    readonly materialId: string,
    extraction: OwnerMaterialExtraction,
  ) {
    super(extraction.errorCode ?? 'EXTRACTION_FAILED', extraction.error ?? 'Extraction failed');
    this.name = 'MaterialExtractionFailedError';
  }
}

/**
 * Wait until every one of `records` (ready uploads of the run's owner) has a
 * ready extraction, and answer them as they are then. Materials never
 * extracted (`idle`) are started first; one that failed fails the wait with
 * its error. Polls the rows (`pollMs`) and honours `signal` (the run's lease
 * and shutdown). There is no deadline while a material waits in the queue
 * (other owners' extractions may be ahead of it) or, claimed, for its turn on
 * the built-in parser; from then on its extraction gets the material-analysis
 * budget (`deadlineMs`, plus a lease's grace for a worker that died), after
 * which the wait fails as a timeout.
 */
export async function awaitOwnerMaterialExtractions(
  records: readonly OwnerMaterialRecord[],
  signal: AbortSignal | undefined,
  {
    pollMs = 500,
    deadlineMs = STEP_DEADLINES_MS.materialAnalysis,
  }: { pollMs?: number; deadlineMs?: number } = {},
): Promise<OwnerMaterialRecord[]> {
  if (records.length === 0) return [];
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const owner = records[0]!.ownerId;
  const ids = records.map((record) => record.id);
  const idle = records.filter((record) => (record.extraction?.status ?? 'idle') === 'idle');
  if (idle.length > 0) {
    await startOwnerMaterialExtractions(
      pool,
      owner,
      idle.map((record) => record.id),
      ['idle'],
    );
    wakeOwnerMaterialExtractor();
  }
  const graceMs = deadlineMs + 2 * agentRuntimeConfig.leaseTtlMs;
  let current = records;
  for (;;) {
    const failed = current.find((record) => record.extraction?.status === 'failed');
    if (failed) throw new MaterialExtractionFailedError(failed.id, failed.extraction!);
    if (current.every((record) => record.extraction?.status === 'ready')) return [...current];
    const overdue = current.find(
      (record) =>
        record.extraction?.status === 'extracting' &&
        record.extraction.claimedAt !== undefined &&
        Date.now() - record.extraction.claimedAt > graceMs,
    );
    if (overdue) throw new MaterialExtractionTimeoutError(overdue.id, deadlineMs);
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, pollMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    const found = await getReadyOwnerMaterials(pool, owner, ids);
    const byId = new Map(found.map((record) => [record.id, record]));
    current = ids.map((id) => {
      const record = byId.get(id);
      // Deleted while the run waited on it.
      if (!record) throw new ClassroomMaterialsUnavailableError();
      return record;
    });
  }
}
