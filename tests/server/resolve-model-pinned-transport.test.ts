import { describe, expect, it } from 'vitest';
import { toCallerSafeTransportError } from '@/lib/server/llm-provider-fetch';

describe('toCallerSafeTransportError', () => {
  const fetchFailed = (cause: unknown) => new TypeError('fetch failed', { cause });

  it.each([
    [
      'a timeout',
      Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
      'request timed out',
    ],
    [
      'a resolver failure',
      Object.assign(new Error('getaddrinfo ENOTFOUND internal.example'), { code: 'ENOTFOUND' }),
      'connection failed',
    ],
    ['a refused redirect', new Error('unexpected redirect'), 'redirects are not allowed'],
  ])('maps %s to a fixed cause', (_name, cause, reason) => {
    const mapped = toCallerSafeTransportError(fetchFailed(cause)) as TypeError;

    expect(mapped).toBeInstanceOf(TypeError);
    expect(mapped.message).toBe('fetch failed');
    expect((mapped.cause as Error).message).toBe(reason);
  });

  it('passes a caller abort through unchanged', () => {
    const abort = new DOMException('The operation was aborted.', 'AbortError');

    expect(toCallerSafeTransportError(abort)).toBe(abort);
  });
});
