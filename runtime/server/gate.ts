/**
 * The checks every browser request passes before it is routed.
 */
import type { RuntimeRequestGate } from '@/runtime/extensions';
import {
  DEPRECATED_PROVIDER_HEADERS,
  PROVIDER_MIGRATION_URL,
} from '@/lib/config/provider-migration';
import { verifyAccessToken } from '@/lib/server/access-token';
import { getCookie, getUrl, jsonResponse } from '@/lib/server/http';
import { isPersonalInstallation } from '@/lib/server/identity';
import { anonymousOwnerForNavigation } from '@/lib/server/identity/navigation';
import { isFromThisSite, isKnownHost } from '@/lib/server/request-origin';
import { isWorkbenchEntryEnabled } from '@/lib/workbench/entry-gate';

/**
 * Called by the sandbox gateway, not by a browser: each verifies its own signed
 * request, and the tunnel's body never ends while its answer is read.
 */
const MACHINE_PATHS = new Set(['/api/sandbox/preview/resolve', '/api/sandbox/preview/tunnel']);

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** What a page has to know before it can ask for the code. The pages carry the same values. */
const isBootstrap = (method: string, pathname: string) =>
  pathname === '/api/bootstrap' && (method === 'GET' || method === 'HEAD');

const HEALTH_PATHS = new Set(['/api/health', '/api/health/ready']);

export interface GateResult {
  /** The answer, when the request ends here. */
  readonly response?: Response;
  /** The request's headers from here on. */
  readonly headers: Headers;
  /** Adds what the host and the visitor's identity put on the answer, whoever gives it. */
  readonly decorate: (headers: Headers) => void;
}

/** `/api/v1/*` answers in the Runtime contract's error shape, every other route in the app's. */
function apiError(pathname: string, status: number, contractCode: string, message: string) {
  return jsonResponse(
    pathname.startsWith('/api/v1/')
      ? { error: { code: contractCode, message } }
      : { success: false, errorCode: 'INVALID_REQUEST', error: message },
    { status },
  );
}

function forbidden(pathname: string, message: string): Response {
  return pathname.startsWith('/api/')
    ? apiError(pathname, 403, 'FORBIDDEN', message)
    : new Response(message, { status: 403 });
}

/** `incoming` has no body: whoever answers the request reads that. */
export async function passGate(
  incoming: Request,
  hostGate?: RuntimeRequestGate,
): Promise<GateResult> {
  const { pathname } = getUrl(incoming);
  if (MACHINE_PATHS.has(pathname)) return { headers: incoming.headers, decorate: () => {} };

  // The host first: what it changes is what core sees below.
  const host = await hostGate?.(incoming);
  if (host instanceof Response) {
    return { response: host, headers: incoming.headers, decorate: () => {} };
  }
  let headers = host?.requestHeaders ?? incoming.headers;
  const cookies: string[] = [];
  const decorate = (answer: Headers) => {
    const extra = new Headers(host?.responseHeaders);
    for (const cookie of [...cookies, ...extra.getSetCookie(), ...(host?.setCookies ?? [])]) {
      answer.append('set-cookie', cookie);
    }
    extra.delete('set-cookie');
    for (const [name, value] of extra) {
      if (!name.startsWith('x-middleware-')) answer.set(name, value);
    }
  };
  const end = (response: Response): GateResult => ({ response, headers, decorate });

  if (
    (pathname === '/workbench' || pathname.startsWith('/workbench/')) &&
    !isWorkbenchEntryEnabled()
  ) {
    return end(new Response('Not found', { status: 404 }));
  }

  // A write a browser sends for another site's page is refused. `none` is the
  // user's own action, and a client that is not a browser says nothing.
  // Checked against the incoming request so host header edits cannot drop it.
  if (
    !READ_METHODS.has(incoming.method) &&
    incoming.headers.get('sec-fetch-site') !== 'none' &&
    !isFromThisSite(incoming)
  ) {
    return end(
      forbidden(
        pathname,
        'Writes are accepted from this site only. Behind a reverse proxy that changes the Host ' +
          "header, set OPENMAIC_APP_ORIGIN to this site's address and restart.",
      ),
    );
  }

  const accessCode = process.env.ACCESS_CODE;

  // A personal installation without an access code answers only to its own address.
  if (
    !accessCode &&
    !HEALTH_PATHS.has(pathname) &&
    !isKnownHost(incoming.headers) &&
    isPersonalInstallation()
  ) {
    return end(
      forbidden(
        pathname,
        "This server does not know this host name. Set OPENMAIC_APP_ORIGIN to this site's address, " +
          'for example https://openmaic.example.com, and restart.',
      ),
    );
  }

  // One anonymous owner per browser, established on the page response before
  // any API request can mint its own.
  if (host?.anonymousOwner !== false) {
    const identity = anonymousOwnerForNavigation({ method: incoming.method, headers, pathname });
    if (identity) {
      headers = new Headers(headers);
      headers.set('cookie', identity.requestCookie);
      cookies.push(identity.setCookie);
    }
  }

  // Page requests pass: the page asks for the code. So does `/v1/*`, which
  // takes no cookie and checks a credential of its own.
  if (
    accessCode &&
    !host?.skipAccessCode &&
    pathname.startsWith('/api/') &&
    !pathname.startsWith('/api/access-code/') &&
    !HEALTH_PATHS.has(pathname) &&
    !isBootstrap(incoming.method, pathname)
  ) {
    const token = getCookie({ headers }, 'openmaic_access');
    if (!token || !verifyAccessToken(token, accessCode)) {
      return end(apiError(pathname, 401, 'UNAUTHENTICATED', 'Access code required'));
    }
  }

  // After the access code, which a migration error must not get ahead of.
  if (pathname.startsWith('/api/') && !HEALTH_PATHS.has(pathname)) {
    const deprecated = DEPRECATED_PROVIDER_HEADERS.filter((name) => headers.has(name));
    if (deprecated.length) {
      return end(
        apiError(
          pathname,
          400,
          'INVALID_REQUEST',
          `Remove deprecated provider headers: ${deprecated.join(', ')}. Configure providers and slots in OpenMAIC instead. Migration: ${PROVIDER_MIGRATION_URL}`,
        ),
      );
    }
  }
  return { headers, decorate };
}
