/**
 * HTTP helpers over the standard `Request`, `Response` and `Headers`, for code
 * that runs outside of Next.js as well.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export function jsonResponse(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, init);
}

/** Unlike `Response.redirect()`, the headers can still be changed, such as to set a cookie. */
export function redirectResponse(location: string, status = 307, headers?: HeadersInit): Response {
  const all = new Headers(headers);
  all.set('location', location);
  return new Response(null, { status, headers: all });
}

export function getUrl(req: Pick<Request, 'url'>): URL {
  return new URL(req.url);
}

export function getSearchParams(req: Pick<Request, 'url'>): URLSearchParams {
  return getUrl(req).searchParams;
}

/** The value of a request's cookie; the first one when the name is repeated. */
export function getCookie(req: Pick<Request, 'headers'>, name: string): string | undefined {
  for (const pair of (req.headers.get('cookie') ?? '').split(';')) {
    const separator = pair.indexOf('=');
    if (separator < 0 || pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

export interface CookieOptions {
  path?: string;
  domain?: string;
  /** Seconds. */
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
}

/** A `Set-Cookie` value. The path is `/` unless another is given. */
export function serializeCookie(name: string, value: string, opts: CookieOptions = {}): string {
  const { path = '/', domain, maxAge, expires, httpOnly, secure, sameSite } = opts;
  if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) throw new TypeError('Invalid cookie name');
  if (/[;\p{Cc}]/u.test(path + (domain ?? ''))) throw new TypeError('Invalid cookie attribute');
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`];
  if (domain) parts.push(`Domain=${domain}`);
  if (maxAge !== undefined) parts.push(`Max-Age=${Math.trunc(maxAge)}`);
  if (expires) parts.push(`Expires=${expires.toUTCString()}`);
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  if (sameSite) parts.push(`SameSite=${sameSite[0]!.toUpperCase()}${sameSite.slice(1)}`);
  return parts.join('; ');
}

export function appendCookie(
  res: Pick<Response, 'headers'>,
  name: string,
  value: string,
  opts?: CookieOptions,
): void {
  res.headers.append('set-cookie', serializeCookie(name, value, opts));
}

/** Clears a cookie. `opts` needs the path and domain it was set with. */
export function deleteCookie(
  res: Pick<Response, 'headers'>,
  name: string,
  opts?: CookieOptions,
): void {
  appendCookie(res, name, '', { ...opts, maxAge: 0, expires: new Date(0) });
}

/** One for the process: a bundler may give the web server several copies of this module. */
const requestHeaders = ((globalThis as Record<symbol, unknown>)[
  Symbol.for('openmaic.request-headers')
] ??= new AsyncLocalStorage<Headers>()) as AsyncLocalStorage<Headers>;

/** Runs `fn`, and all it starts, with these as the headers of the current request. */
export function runWithRequestHeaders<T>(headers: Headers, fn: () => T): T {
  return requestHeaders.run(headers, fn);
}

/** The headers of the request being answered; undefined outside of one. */
export function getCurrentRequestHeaders(): Headers | undefined {
  return requestHeaders.getStore();
}
