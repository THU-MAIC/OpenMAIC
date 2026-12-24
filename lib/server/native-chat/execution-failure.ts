// Provider messages, stacks and even custom error names may contain private data.
const known = new Set([
  'AbortError',
  'TimeoutError',
  'DocumentNotFoundError',
  'TypeError',
  'RangeError',
]);

export function executionFailure(executionId: string | undefined, error: unknown) {
  const name = error instanceof Error ? error.name : 'Error';
  return { executionId, errorClass: known.has(name) ? name : 'Error' };
}
