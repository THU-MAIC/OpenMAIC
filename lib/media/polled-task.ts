import { createLogger } from '@/lib/logger';
import { isRejectedRedirectError } from '@/lib/utils/rejected-redirect';

const log = createLogger('PolledTask');

export type TerminalResult<T> =
  | { status: 'done'; result: T }
  | { status: 'failed'; message: string };

export type SubmitResult<T> = { status: 'submitted'; taskId: string } | TerminalResult<T>;

export type PollResult<T> = { status: 'pending'; detail?: string } | TerminalResult<T>;

export interface PolledTaskTimeoutContext {
  label: string;
  taskId: string;
  attempts: number;
  intervalMs: number;
  elapsedMs: number;
  lastPendingDetail?: string;
}

/** How a caller follows a provider task it may have to wait on again later. */
export interface PolledTaskControl {
  /**
   * Told the provider's task id once the task is submitted, before the first
   * wait, so a caller can record it and resume the wait elsewhere. A
   * submission that is already terminal (done or failed) has nothing to wait
   * on or resume, so this is not called for it. When this rejects, the wait
   * is abandoned with that error although the provider task was submitted.
   */
  onSubmitted?: (taskId: string) => void | Promise<void>;
  /**
   * Wait on this task, submitted earlier, instead of submitting a new one.
   * The resumed wait gets a fresh poll budget (`maxAttempts`), not what was
   * left of the original one. An empty id is an error, never a new task.
   */
  resumeTaskId?: string;
}

export interface RunPolledTaskOptions<T> {
  submit: () => Promise<SubmitResult<T>>;
  poll: (taskId: string) => Promise<PollResult<T>>;
  intervalMs: number;
  maxAttempts: number;
  label: string;
  formatTimeout?: (context: PolledTaskTimeoutContext) => string;
  /**
   * Cancels the wait between polls. Without it a cancelled generation still
   * sleeps out its full interval before noticing, so an abort can take a whole
   * poll period to take effect.
   */
  signal?: AbortSignal;
  control?: PolledTaskControl;
}

/** An error answer of a provider. Its status decides whether `runPolledTask` asks again. */
class ResponseStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ResponseStatusError';
  }
}

/** Throws on an error answer and keeps its status, by which `runPolledTask` may ask again. */
export async function assertResponseOk(response: Response, request: string): Promise<void> {
  if (response.ok) return;
  const text = await response.text().catch(() => response.statusText);
  throw new ResponseStatusError(`${request} failed (${response.status}): ${text}`, response.status);
}

/**
 * The socket's error behind a broken connection. Node's `fetch` throws a TypeError with it in
 * `cause`, which `callMediaProvider` wraps once more. A TypeError without one is a bug.
 */
function socketError(error: unknown): unknown {
  const cause = error instanceof Error ? error.cause : undefined;
  return [error, cause].find((e) => e instanceof TypeError)?.cause;
}

/** Whether a poll failed for a passing reason: a busy service, a broken connection, no JSON. */
function isTransientFailure(error: unknown): boolean {
  if (error instanceof ResponseStatusError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  if (isRejectedRedirectError(error)) return false;
  return error instanceof SyntaxError || socketError(error) !== undefined;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runPolledTask<T>({
  submit,
  poll,
  intervalMs,
  maxAttempts,
  label,
  formatTimeout,
  signal,
  control,
}: RunPolledTaskOptions<T>): Promise<T> {
  let taskId = control?.resumeTaskId;
  if (taskId !== undefined && !taskId.trim()) {
    throw new Error(`${label}: cannot resume a task without an id`);
  }
  if (taskId === undefined) {
    const submitted = await submit();
    if (submitted.status === 'done') return submitted.result;
    if (submitted.status === 'failed') throw new Error(submitted.message);
    taskId = submitted.taskId;
    await control?.onSubmitted?.(taskId);
  }

  let attempts = 0;
  let failedMs = 0;
  let lastPendingDetail: string | undefined;

  while (attempts < maxAttempts) {
    await delay(intervalMs, signal);
    attempts++;
    const askedAt = Date.now();
    try {
      const result = await poll(taskId);
      if (result.status === 'done') return result.result;
      if (result.status === 'failed') throw new Error(result.message);
      lastPendingDetail = result.detail;
    } catch (error) {
      const reason = String(socketError(error) ?? error).slice(0, 300);
      log.warn(`${label}: a poll of task ${taskId} failed: ${reason}`);
      // The task is paid for. A transient failure costs this poll and the time it took, one more
      // poll for each interval that failed polls add up to, so that the wait does not grow.
      failedMs += Date.now() - askedAt;
      attempts += Math.floor(failedMs / Math.max(intervalMs, 1));
      failedMs %= Math.max(intervalMs, 1);
      if (!isTransientFailure(error) || attempts >= maxAttempts) throw error;
    }
  }

  const timeoutContext: PolledTaskTimeoutContext = {
    label,
    taskId,
    attempts,
    intervalMs,
    elapsedMs: attempts * intervalMs,
    lastPendingDetail,
  };
  const message = formatTimeout
    ? formatTimeout(timeoutContext)
    : `${label} timed out after ${attempts} polls`;
  throw new Error(message);
}
