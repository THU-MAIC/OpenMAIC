import { NextRequest, NextResponse } from 'next/server';

import {
  DEPRECATED_PROVIDER_HEADERS,
  PROVIDER_MIGRATION_URL,
} from '@/lib/config/provider-migration';
import { hostProxy } from '@/host/proxy';
import type { HostProxyContinue, HostProxyResult } from '@/lib/host/types';
import { verifyAccessTokenEdge } from '@/lib/server/access-token-edge';
import {
  anonymousOwnerForNavigation,
  type NavigationIdentity,
} from '@/lib/server/identity/navigation';
import { isPersonalInstallation } from '@/lib/server/identity';
import { isFromThisSite, isKnownHost } from '@/lib/server/request-origin';
import { isWorkbenchEntryEnabled } from '@/lib/workbench/entry-gate';

/**
 * Let the request through, with the headers the host changed and carrying the
 * anonymous owner a page request establishes: the cookie is set on the page
 * response, and the forwarded request carries it too, so the page and every
 * request it sends resolve one owner (see `lib/server/identity/navigation.ts`).
 */
function next(
  request: NextRequest,
  identity: NavigationIdentity | undefined,
  changedByHost: boolean,
): NextResponse {
  if (!identity) {
    return changedByHost
      ? NextResponse.next({ request: { headers: request.headers } })
      : NextResponse.next();
  }
  const headers = new Headers(request.headers);
  headers.set('cookie', identity.requestCookie);
  const response = NextResponse.next({ request: { headers } });
  response.headers.append('set-cookie', identity.setCookie);
  return response;
}

/** `/api/v1/*` answers in the Runtime contract's error shape, every other route in the app's. */
function apiError(pathname: string, status: number, contractCode: string, message: string) {
  return NextResponse.json(
    pathname.startsWith('/api/v1/')
      ? { error: { code: contractCode, message } }
      : { success: false, errorCode: 'INVALID_REQUEST', error: message },
    { status },
  );
}

function forbidden(pathname: string, message: string): NextResponse {
  return pathname.startsWith('/api/')
    ? apiError(pathname, 403, 'FORBIDDEN', message)
    : new NextResponse(message, { status: 403 });
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isPassThroughResponse(response: Response): boolean {
  return response.headers.has('x-middleware-next') || response.headers.has('x-middleware-rewrite');
}

function applyHostResponseHeaders(
  response: NextResponse,
  host: HostProxyContinue | undefined,
): void {
  if (host?.responseHeaders) {
    const extra = new Headers(host.responseHeaders);
    for (const cookie of extra.getSetCookie()) {
      response.headers.append('set-cookie', cookie);
    }
    extra.delete('set-cookie');
    for (const [name, value] of extra.entries()) {
      if (name.startsWith('x-middleware-')) continue;
      response.headers.set(name, value);
    }
  }
  for (const cookie of host?.setCookies ?? []) response.headers.append('set-cookie', cookie);
}

export async function proxy(request: NextRequest): Promise<Response> {
  // This machine-only route verifies its own signed gateway request.
  if (request.nextUrl.pathname === '/api/sandbox/preview/resolve') return NextResponse.next();

  // The host first (host/proxy.ts): what it changes is what core sees below.
  const host: HostProxyResult = await hostProxy(request);
  if (host instanceof Response) {
    if (isPassThroughResponse(host)) {
      throw new Error(
        'hostProxy must return a HostProxyContinue object rather than NextResponse.next() or NextResponse.rewrite()',
      );
    }
    return host;
  }
  const forwarded = host?.requestHeaders
    ? new NextRequest(request.url, { method: request.method, headers: host.requestHeaders })
    : request;
  const response = await handle(forwarded, host, request);
  applyHostResponseHeaders(response, host);
  return response;
}

async function handle(
  request: NextRequest,
  host: HostProxyContinue | undefined,
  incoming: NextRequest,
): Promise<NextResponse> {
  const { pathname } = request.nextUrl;
  const changedByHost = host?.requestHeaders !== undefined;

  if (
    (pathname === '/workbench' || pathname.startsWith('/workbench/')) &&
    !isWorkbenchEntryEnabled()
  ) {
    return new NextResponse('Not found', { status: 404 });
  }

  // A write a browser sends for another site's page is refused. `none` is the
  // user's own action, and a client that is not a browser says nothing.
  // Checked against the incoming request so host header edits cannot drop it.
  if (
    !READ_METHODS.has(incoming.method) &&
    incoming.headers.get('sec-fetch-site') !== 'none' &&
    !isFromThisSite(incoming)
  ) {
    return forbidden(
      pathname,
      'Writes are accepted from this site only. Behind a reverse proxy that changes the Host ' +
        "header, set OPENMAIC_APP_ORIGIN to this site's address and restart.",
    );
  }

  const accessCode = process.env.ACCESS_CODE;

  // A personal installation without an access code answers only to its own address.
  if (
    !accessCode &&
    pathname !== '/api/health' &&
    !isKnownHost(incoming.headers) &&
    isPersonalInstallation()
  ) {
    return forbidden(
      pathname,
      "This server does not know this host name. Set OPENMAIC_APP_ORIGIN to this site's address, " +
        'for example https://openmaic.example.com, and restart.',
    );
  }

  // One anonymous owner per browser, established on the page response before
  // any API request can mint its own.
  const identity =
    host?.anonymousOwner === false
      ? undefined
      : anonymousOwnerForNavigation({
          method: request.method,
          headers: request.headers,
          pathname,
        });

  // Keep the existing access gate ahead of migration errors.
  const forward = () => {
    if (pathname.startsWith('/api/') && pathname !== '/api/health') {
      const deprecated = DEPRECATED_PROVIDER_HEADERS.filter((name) => request.headers.has(name));
      if (deprecated.length) {
        return apiError(
          pathname,
          400,
          'INVALID_REQUEST',
          `Remove deprecated provider headers: ${deprecated.join(', ')}. Configure providers and slots in OpenMAIC instead. Migration: ${PROVIDER_MIGRATION_URL}`,
        );
      }
    }
    return next(request, identity, changedByHost);
  };

  if (!accessCode || host?.skipAccessCode) {
    return forward();
  }

  // Whitelist: access-code endpoints, health check
  if (pathname.startsWith('/api/access-code/') || pathname === '/api/health') {
    return forward();
  }

  // Check cookie — validate HMAC signature, not just existence
  const cookie = request.cookies.get('openmaic_access');
  if (cookie?.value && (await verifyAccessTokenEdge(cookie.value, accessCode))) {
    return forward();
  }

  // API requests without valid cookie → 401
  if (pathname.startsWith('/api/')) {
    return apiError(pathname, 401, 'UNAUTHENTICATED', 'Access code required');
  }

  // Page requests → let through, frontend shows modal
  return next(request, identity, changedByHost);
}

export const config = {
  // The duplex machine route authenticates its signed descriptor itself. Proxy
  // forwarding buffers POST bodies and would deadlock a bidirectional stream.
  matcher: ['/((?!_next/static|_next/image|favicon.ico|logos/|api/sandbox/preview/tunnel$).*)'],
};
