/** Headers between a request of the contract and a host's hook. */
import type { ErrorResult, RuntimeRequestContext } from '@/runtime/server/handler';

/** The caller's headers, which the transport stripped of the runtime's own credentials. */
export function requestHeaders(headers: RuntimeRequestContext['headers']): Headers {
  const forwarded = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) forwarded.set(name, value);
  }
  return forwarded;
}

/** Every `Set-Cookie` of a host's refusal, which an object of strings would reduce to the last. */
export function headersOf(headers: Headers): ErrorResult['headers'] {
  const cookies = headers.getSetCookie();
  return { ...Object.fromEntries(headers), ...(cookies.length ? { 'set-cookie': cookies } : {}) };
}
