/**
 * The run API as the browser calls it (the Runtime contract, which the web
 * server forwards under `/api/v1`) and the material upload a run is started
 * from (`POST /api/materials`). Every call is owner-scoped by the request's
 * identity; a failure throws a {@link RunApiError} carrying the error code.
 */
import { newCommandId } from '@/lib/utils/command-id';
import type {
  MaterialExtractionFallback,
  MaterialExtractionReasonCode,
  MaterialExtractionReasonValues,
} from '@/lib/types/material-extraction-failure';
import { resolveWorkbenchMaterialMime } from '@/lib/workbench/material-upload-policy';
import {
  createRuntimeClient,
  operationUrl,
  RuntimeApiError,
  type CommandReceipt,
} from '@/runtime/contract/generated/sdk';

import { announceRunsChanged } from './runs-changed';
import type { GenerationRunInput, RunSnapshot } from './types';
import type { SceneOutline } from '@/lib/types/generation';

/**
 * A refused or failed call. `serverMessage` is the route's caller-facing
 * message; `fallbackKey` is the translation key that says what failed when the
 * route gave none.
 */
export class RunApiError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string | undefined,
    readonly serverMessage: string | undefined,
    readonly fallbackKey: string,
    readonly fallbackValues: Record<string, string | number> = {},
  ) {
    super(serverMessage ?? `${fallbackKey} (HTTP ${status})`);
    this.name = 'RunApiError';
  }
}

/** What to tell the learner about a failed call. */
export function runApiErrorText(
  error: RunApiError,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  if (error.errorCode === 'ACTIVE_RUN_LIMIT') return t('generation.activeRunLimit');
  return error.serverMessage ?? t(error.fallbackKey, error.fallbackValues);
}

async function failure(
  response: Response,
  fallbackKey: string,
  fallbackValues: Record<string, string | number> = {},
): Promise<RunApiError> {
  const body = (await response.json().catch(() => null)) as {
    error?: unknown;
    message?: unknown;
    errorCode?: unknown;
  } | null;
  const message =
    typeof body?.error === 'string'
      ? body.error
      : typeof body?.message === 'string'
        ? body.message
        : undefined;
  return new RunApiError(
    response.status,
    typeof body?.errorCode === 'string' ? body.errorCode : undefined,
    message,
    fallbackKey,
    fallbackValues,
  );
}

/** In front of the contract's own `/v1` paths. */
const RUNTIME_BASE_URL = '/api';

/** No token: the web server resolves the owner from the page's own identity. */
const runtime = createRuntimeClient({
  baseUrl: RUNTIME_BASE_URL,
  fetch: (url, init) => fetch(url, { ...init, cache: 'no-store' }),
});

/** Answers whose message says no more than their status: the learner reads `fallbackKey`. */
const UNEXPLAINED = new Set(['NOT_FOUND', 'INTERNAL_ERROR']);

/** A Runtime call whose refusal is a {@link RunApiError}. */
async function ask<T>(call: Promise<T>, fallbackKey: string): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof RuntimeApiError)) throw error;
    // `HTTP_<status>`: not an answer of the contract, such as a proxy's page.
    const code = error.code.startsWith('HTTP_') ? undefined : error.code;
    const message = code && !UNEXPLAINED.has(code) ? error.message : undefined;
    throw new RunApiError(error.status, code, message, fallbackKey);
  }
}

/** The event log of a run after `afterSeq`, for an `EventSource`. */
export function runEventsUrl(runId: string, afterSeq: number): string {
  return operationUrl(RUNTIME_BASE_URL, 'streamGenerationEvents', { id: runId, afterSeq });
}

/**
 * Which of the owner's resources change from now on, for an `EventSource` (the
 * page's one is `lib/owner-notifications-client.ts`).
 */
export function ownerNotificationsUrl(): string {
  return operationUrl(RUNTIME_BASE_URL, 'streamNotifications', { tail: true });
}

async function postJson<T>(url: string, body: unknown, fallbackKey: string): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await failure(response, fallbackKey);
  return (await response.json()) as T;
}

/** The run input the browser sends. */
export type StartRunInput = GenerationRunInput;

export async function startGenerationRun(input: StartRunInput): Promise<{ id: string }> {
  // One id per call: sending the same course again is a second course.
  const receipt = await ask(
    runtime.startGeneration({ idempotencyKey: newCommandId('start'), body: input }),
    'upload.generateFailed',
  );
  announceRunsChanged();
  return { id: receipt.resource.id };
}

/** The run's snapshot, or null when the owner has no such run. */
export async function fetchGenerationRun(
  runId: string,
  signal?: AbortSignal,
): Promise<RunSnapshot | null> {
  try {
    const run = await ask(
      runtime.getGenerationSnapshot({ id: runId }, { signal }),
      'generation.runLoadFailed',
    );
    return run as RunSnapshot;
  } catch (error) {
    if (error instanceof RunApiError && error.status === 404) return null;
    throw error;
  }
}

/** The owner's limits on runs: in progress, and waiting for their outline to be confirmed. */
export interface RunLimits {
  maxActive: number;
  maxWaiting: number;
}

export async function listActiveGenerationRuns(signal?: AbortSignal): Promise<{
  runs: RunSnapshot[];
  limits?: RunLimits;
}> {
  const { generations, limits } = await ask(
    runtime.listGenerations({}, { signal }),
    'generation.runLoadFailed',
  );
  return { runs: generations as RunSnapshot[], limits };
}

export function confirmRunOutline(
  runId: string,
  { commandId, ...body }: { commandId: string; outlineRevision: number; outlines?: SceneOutline[] },
): Promise<CommandReceipt> {
  return ask(
    runtime.confirmGenerationOutline({ id: runId, idempotencyKey: commandId, body }),
    'generation.outlineGenerateFailed',
  );
}

export function holdRunOutline(
  runId: string,
  { commandId }: { commandId: string },
): Promise<CommandReceipt> {
  return ask(
    runtime.holdGenerationOutline({ id: runId, idempotencyKey: commandId }),
    'generation.outlineGenerateFailed',
  );
}

export function retryRun(
  runId: string,
  { commandId, ...body }: { commandId: string; media?: { elementId: string } },
): Promise<CommandReceipt> {
  return ask(
    runtime.retryGeneration({ id: runId, idempotencyKey: commandId, body }),
    'generation.sceneGenerateFailed',
  );
}

/** Discard a run that has no course yet (its pending course card). */
export async function discardGenerationRun(runId: string): Promise<void> {
  try {
    await ask(
      runtime.cancelGeneration({ id: runId, idempotencyKey: newCommandId('discard') }),
      'upload.generateFailed',
    );
  } catch (error) {
    if (!(error instanceof RunApiError && error.status === 404)) throw error;
  }
  announceRunsChanged();
}

/** What the server can generate from: the upload formats its extractors read, and the caps. */
export interface MaterialPolicy {
  formats: Array<{ mime: string; extensions?: readonly string[] }>;
  maxCount: number;
  maxTotalBytes: number;
  /** The per-file caps of documents (and images), and of audio and video. */
  maxDocumentBytes: number;
  maxMediaBytes: number;
}

export async function fetchMaterialPolicy(): Promise<MaterialPolicy> {
  const response = await fetch('/api/generate-classroom/capabilities', { cache: 'no-store' });
  if (!response.ok) throw await failure(response, 'upload.generateFailed');
  return ((await response.json()) as { materials: MaterialPolicy }).materials;
}

/** The MIME type a material is uploaded as (some browsers report OOXML files generically). */
export function materialMime(file: File): string {
  return (
    resolveWorkbenchMaterialMime({ mimeType: file.type, fileName: file.name }) ||
    'application/octet-stream'
  );
}

/** Show at most one decimal, rounded down so the hint never overstates the upload limit. */
export function formatBytes(bytes: number, locale: string): string {
  const options = {
    style: 'unit',
    maximumFractionDigits: 1,
    useGrouping: false,
    numberingSystem: 'latn',
  } as const;
  for (const [unit, divisor] of [
    ['megabyte', 1024 * 1024],
    ['kilobyte', 1024],
  ] as const) {
    if (bytes >= divisor) {
      const value = Math.floor((bytes / divisor) * 10) / 10;
      return value.toLocaleString(locale, { ...options, unit });
    }
  }
  return bytes.toLocaleString(locale, { ...options, unit: 'byte', unitDisplay: 'long' });
}

function uploadFailureKey(status: number): string {
  if (status === 413) return 'upload.fileTooLarge';
  if (status === 415) return 'upload.unsupportedMaterialFormat';
  if (status === 429 || status === 507) return 'upload.materialQuotaExceeded';
  return 'upload.materialUploadFailed';
}

/** A material's extraction, as `GET /api/materials/{id}` reports it. */
export interface MaterialExtractionView {
  status: 'idle' | 'extracting' | 'ready' | 'failed';
  error?: string;
  errorCode?: string;
  reasonCode?: MaterialExtractionReasonCode;
  reasonValues?: MaterialExtractionReasonValues;
  /** Set when the configured service failed and the server's own parser read it. */
  fallback?: MaterialExtractionFallback;
  textChars?: number;
  pageCount?: number;
  imageCount?: number;
  /** Images found that could not be stored, left out of `imageCount`. */
  imagesSkipped?: number;
  /** What a course leaves out of this material on its own. */
  truncated?: { textChars?: number; images?: { total: number; max: number } };
}

/** One of the owner's uploads, as the materials routes answer it. */
export interface OwnerMaterialView {
  materialId: string;
  originalName?: string;
  bytes: number;
  mime?: string;
  mediaKind: 'document' | 'media';
  extraction?: MaterialExtractionView;
}

/**
 * Upload one material to the owner's library, reporting the share of its
 * bytes sent (an XMLHttpRequest: fetch reports no upload progress). The
 * server starts extracting it at once. Rejects with a {@link RunApiError} the
 * learner can read, or an `AbortError` when `signal` aborts it.
 */
export function uploadMaterial(
  file: File,
  {
    onProgress,
    signal,
    locale,
  }: {
    onProgress?: (sent: number) => void;
    signal?: AbortSignal;
    locale: string;
  },
): Promise<OwnerMaterialView> {
  return new Promise((resolve, reject) => {
    const failed = (status: number, body: { errorCode?: unknown; maxBytes?: unknown } | null) => {
      const maxBytes =
        typeof body?.maxBytes === 'number' && body.maxBytes > 0 ? body.maxBytes : null;
      // The upload route's refusals are said in the learner's language; a size
      // refusal with the limit the route enforced.
      reject(
        new RunApiError(
          status,
          typeof body?.errorCode === 'string' ? body.errorCode : undefined,
          undefined,
          status === 413 && maxBytes !== null
            ? 'upload.materialTooLarge'
            : uploadFailureKey(status),
          {
            name: file.name,
            ...(maxBytes !== null ? { size: formatBytes(maxBytes, locale) } : {}),
          },
        ),
      );
    };
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/materials');
    xhr.setRequestHeader('content-type', materialMime(file));
    xhr.setRequestHeader('x-material-filename', encodeURIComponent(file.name));
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
    };
    xhr.onload = () => {
      let body: (OwnerMaterialView & { errorCode?: unknown; maxBytes?: unknown }) | null = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = null;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        failed(xhr.status, body);
        return;
      }
      if (typeof body?.materialId !== 'string') {
        failed(xhr.status || 500, null);
        return;
      }
      resolve(body);
    };
    xhr.onerror = () => failed(0, null);
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

/** One of the owner's uploads with its extraction, or null once it is gone. */
export async function fetchOwnerMaterial(materialId: string): Promise<OwnerMaterialView | null> {
  const response = await fetch(`/api/materials/${encodeURIComponent(materialId)}`, {
    cache: 'no-store',
  });
  if (response.status === 404) return null;
  if (!response.ok)
    throw await failure(response, 'upload.materialUploadFailed', { name: materialId });
  return ((await response.json()) as { material: OwnerMaterialView }).material;
}

/** Extract an upload whose extraction failed again; the material, now extracting. */
export async function retryMaterialExtraction(materialId: string): Promise<OwnerMaterialView> {
  const body = await postJson<{ material: OwnerMaterialView }>(
    `/api/materials/${encodeURIComponent(materialId)}/extraction`,
    {},
    'upload.materialUploadFailed',
  );
  return body.material;
}

/**
 * Delete one of the owner's uploads (a material removed from the composer, or
 * left in it). `keepalive` lets the request outlive the page that sends it.
 */
export async function deleteMaterial(
  materialId: string,
  { keepalive = false }: { keepalive?: boolean } = {},
): Promise<void> {
  const response = await fetch(`/api/materials/${encodeURIComponent(materialId)}`, {
    method: 'DELETE',
    keepalive,
  });
  if (!response.ok && response.status !== 404) {
    throw await failure(response, 'upload.materialUploadFailed', { name: materialId });
  }
}
