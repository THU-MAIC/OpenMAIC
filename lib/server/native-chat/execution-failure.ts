import { RetryError } from 'ai';

// Provider messages, stacks and even custom error names may contain private data.
const known = new Set([
  'AI_APICallError',
  'AbortError',
  'TimeoutError',
  'DocumentNotFoundError',
  'TypeError',
  'RangeError',
]);

export function executionFailure(executionId: string | undefined, error: unknown) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const source = RetryError.isInstance(cause) ? cause.lastError : cause;
  const name = source instanceof Error ? source.name : 'Error';
  const status =
    source && typeof source === 'object' && 'statusCode' in source ? source.statusCode : undefined;
  return {
    executionId,
    errorClass: known.has(name) ? name : 'Error',
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
      ? { httpStatus: status }
      : {}),
  };
}
