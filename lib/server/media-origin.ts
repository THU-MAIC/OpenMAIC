/** Legacy classroom media URLs use the app origin. Generated assets carry only an id. */
import type { NextRequest } from 'next/server';

/** Local development fallback when no request or origin is available. */
export const LOCAL_MEDIA_ORIGIN = 'http://localhost:3000';

/** Strip trailing slashes so `${origin}/api/...` never double-slashes. */
export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

/**
 * Resolve the origin classroom media URLs should be built from.
 *
 * Precedence:
 *  1. an explicitly threaded origin (`deps.baseUrl`, a request-derived
 *     origin passed by API routes, or the session-creation origin the agent
 *     runner threads);
 *  2. the incoming request origin, when a request is available;
 *  3. {@link LOCAL_MEDIA_ORIGIN}.
 *
 * Never consults `NEXT_PUBLIC_MAIN_SITE_ORIGIN`.
 */
export function resolveMediaServingOrigin(
  threadedOrigin?: string | null,
  request?: NextRequest | null,
): string {
  if (threadedOrigin && threadedOrigin.trim()) return normalizeOrigin(threadedOrigin);
  if (request) return normalizeOrigin(requestOrigin(request));
  return LOCAL_MEDIA_ORIGIN;
}

/**
 * The origin this app instance is reachable at for the given request:
 * proxy-forwarded host when present, else the request URL's own origin.
 */
export function requestOrigin(req: NextRequest): string {
  const forwardedHost = req.headers.get('x-forwarded-host');
  if (forwardedHost) {
    return `${req.headers.get('x-forwarded-proto') || 'http'}://${forwardedHost}`;
  }
  return req.nextUrl.origin;
}
