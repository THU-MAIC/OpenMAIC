/**
 * The run API as the browser calls it (the Runtime contract, which the web
 * server forwards under `/api/v1`), and what a run's materials are held to.
 * Every call is owner-scoped by the request's
 * identity; a failure throws a {@link RunApiError} carrying the error code.
 */
import { errorText } from '@/lib/i18n/error-text';
import { newCommandId } from '@/lib/utils/command-id';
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
 * A refused or failed call. `serverMessage` is the server's own explanation,
 * for technical details; `fallbackKey` is the translation key that says what
 * failed where `errorCode` has no sentence of its own.
 */
export class RunApiError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string | undefined,
    readonly serverMessage: string | undefined,
    readonly fallbackKey: string,
    readonly fallbackValues: Record<string, string | number> = {},
  ) {
    super(
      serverMessage
        ? `${errorCode ?? `HTTP ${status}`}: ${serverMessage}`
        : `${fallbackKey} (HTTP ${status})`,
    );
    this.name = 'RunApiError';
  }
}

/** What to tell the learner about a failed call; `fallbackKey` when there was no answer at all. */
export function runErrorText(
  error: unknown,
  t: (key: string, options?: Record<string, unknown>) => string,
  fallbackKey: string,
): string {
  return error instanceof RunApiError
    ? errorText(t, error.errorCode, error.fallbackKey, error.fallbackValues)
    : t(fallbackKey);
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

/** A Runtime call whose refusal is a {@link RunApiError}. */
async function ask<T>(call: Promise<T>, fallbackKey: string): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof RuntimeApiError)) throw error;
    // `HTTP_<status>`: not an answer of the contract, such as a proxy's page.
    const code = error.code.startsWith('HTTP_') ? undefined : error.code;
    throw new RunApiError(error.status, code, code && error.message, fallbackKey);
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

/** The course's media-only runs that have media left to generate or to retry, oldest first. */
export async function listCourseMediaRuns(
  courseId: string,
  signal?: AbortSignal,
): Promise<RunSnapshot[]> {
  const { generations } = await ask(
    runtime.listGenerations({ courseId }, { signal }),
    'generation.runLoadFailed',
  );
  return generations as RunSnapshot[];
}

/** Generate media an existing course still waits for. Answers the run that does it. */
export async function startMediaRun(
  commandId: string,
  body: { courseId: string; elementIds: string[] },
): Promise<string> {
  const receipt = await ask(
    runtime.startMediaGeneration({ idempotencyKey: commandId, body }),
    'generation.mediaGenerationFailed',
  );
  return receipt.resource.id;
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
    body.media ? 'generation.mediaGenerationFailed' : 'generation.sceneGenerateFailed',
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
