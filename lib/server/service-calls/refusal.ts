/** The errors a registered service call hook causes. */

const REFUSED = Symbol.for('openmaic.service-calls.refused');
const FAILED = Symbol.for('openmaic.service-calls.failed');

/** The host refused the request; nothing was sent. */
export class ServiceCallRefusedError extends Error {
  /** Recognized across the copies of this module Next evaluates in one process. */
  readonly [REFUSED] = true;

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Headers,
  ) {
    super(message);
    this.name = 'ServiceCallRefusedError';
  }
}

/** The hook threw or answered something unusable; its own error is the `cause`. */
export class ServiceCallHookError extends Error {
  readonly [FAILED] = true;

  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'ServiceCallHookError';
  }
}

export function isServiceCallRefusedError(error: unknown): error is ServiceCallRefusedError {
  return typeof error === 'object' && error !== null && REFUSED in error;
}

/** An error of the hook itself, which a transport hands on as it is. */
export function isServiceCallHostError(error: unknown): boolean {
  return (
    isServiceCallRefusedError(error) ||
    (typeof error === 'object' && error !== null && FAILED in error)
  );
}

/** The refusal behind an error, through what steps, adapters and the SDK wrap it in. */
export function serviceCallRefusal(error: unknown): ServiceCallRefusedError | undefined {
  const seen = new Set<unknown>();
  let current = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    if (isServiceCallRefusedError(current)) return current;
    seen.add(current);
    const { lastError, cause } = current as { lastError?: unknown; cause?: unknown };
    current = lastError ?? cause;
  }
  return undefined;
}
