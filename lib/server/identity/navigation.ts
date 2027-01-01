/**
 * Establish the anonymous owner on the page request, before the page's
 * scripts can send any API request.
 *
 * A route handler mints an anonymous owner for every request that arrives
 * without a valid cookie (`./anonymous-cookie.ts`). On a browser's first load
 * the page used to fire several API requests at once, all without a cookie:
 * each minted a different owner and set its own cookie, and whichever response
 * arrived last won. Work the page did in between -- the legacy browser import
 * binding this browser, a first course write -- then belonged to an owner the
 * browser no longer presented. Minting on the document response instead means
 * every request the page sends carries one owner, and a route handler never
 * mints for it (a valid cookie is always reused and never re-set).
 *
 * Only document navigations mint, and `GET /api/bootstrap`, which a page that
 * did not come from the Runtime (Vite's development server) asks for before
 * anything else. A page sends every other request after one of these has already
 * set the cookie.
 *
 * The gate (`runtime/server/gate.ts`) uses environment settings to decide whether to mint a cookie.
 * It skips minting for either built-in catch-all owner (`OWNER_SINGLE_USER`
 * or `PERSISTENCE_SHARED_OWNER_ID`) because no request can be anonymous.
 * With `anonymousFallback: false`, set `OWNER_ANONYMOUS_PREMINT=false` too.
 * Otherwise `OWNER_CLAIM_TRIGGER=auto` would claim and clear an unused cookie
 * on every cookieless page load. The server warns about this at startup.
 * A host that allows anonymous visitors should keep pre-minting on and answer
 * `anonymousOwner: false` in `host/proxy.ts` only for requests its methods
 * authenticate.
 */
import { establishAnonymousCookie } from './anonymous-cookie';
import { resolveSharedOwnerId } from './shared-team';
import { resolveSingleUserOwnerId } from './single-user';

/** The parts of a request this reads. */
export interface NavigationRequest {
  readonly method: string;
  readonly headers: Headers;
  readonly pathname: string;
}

/** What the gate attaches: see {@link anonymousOwnerForNavigation}. */
export interface NavigationIdentity {
  /** The `Set-Cookie` value for the page response. */
  readonly setCookie: string;
  /** The request's `Cookie` header carrying the minted id, for the rest of this request. */
  readonly requestCookie: string;
}

/** What a page asks for before it renders, where the Runtime did not serve the page itself. */
const BOOTSTRAP_PATH = '/api/bootstrap';

/**
 * Whether a request is a browser loading a document (a page), as opposed to a
 * request a loaded page sends; {@link BOOTSTRAP_PATH} counts as one. Browsers
 * say so in `Sec-Fetch-Dest`; a client without Fetch Metadata is taken at its
 * `Accept` header.
 */
export function isDocumentNavigation(request: NavigationRequest): boolean {
  if (request.method !== 'GET') return false;
  const { headers } = request;
  if (request.pathname === BOOTSTRAP_PATH) {
    // Another site's page must not start an identity here.
    const site = headers.get('sec-fetch-site');
    return site === null || site === 'same-origin';
  }
  if (request.pathname === '/api' || request.pathname.startsWith('/api/')) return false;
  const destination = headers.get('sec-fetch-dest');
  if (destination !== null) return destination === 'document';
  return (headers.get('accept') ?? '').includes('text/html');
}

/** The switch that turns page-response minting off; see {@link resolveAnonymousPremint}. */
export const ANONYMOUS_PREMINT_ENV = 'OWNER_ANONYMOUS_PREMINT';

/**
 * Whether page responses mint the anonymous cookie: `OWNER_ANONYMOUS_PREMINT`,
 * default on. Unset or blank is `true`; `true`/`1` and `false`/`0` (any case)
 * are accepted; anything else throws. Read in the gate and validated at boot
 * (`validateOwnerIdentityConfiguration`), so a typo fails the deployment
 * rather than silently leaving minting on.
 */
export function resolveAnonymousPremint(): boolean {
  const raw = process.env[ANONYMOUS_PREMINT_ENV]?.trim().toLowerCase();
  if (!raw) return true;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(
    `${ANONYMOUS_PREMINT_ENV} must be "true", "1", "false" or "0", got ` +
      `${JSON.stringify(process.env[ANONYMOUS_PREMINT_ENV])}.`,
  );
}

/**
 * Whether the environment leaves anonymous owners in use: neither
 * `PERSISTENCE_SHARED_OWNER_ID` nor `OWNER_SINGLE_USER` is set, and
 * `OWNER_ANONYMOUS_PREMINT` does not turn minting off. A malformed value of
 * any of them fails the boot (`validateOwnerIdentityConfiguration`), so one
 * seen here mints nothing.
 */
function anonymousOwnersInUse(): boolean {
  try {
    return (
      resolveAnonymousPremint() &&
      resolveSharedOwnerId() === undefined &&
      resolveSingleUserOwnerId() === undefined
    );
  } catch {
    return false;
  }
}

/**
 * The anonymous owner a page request should establish: a minted cookie when
 * the request is a document navigation, anonymous owners are in use, and the
 * request carries no valid anonymous cookie; `undefined` otherwise. The value
 * and attributes are the route handlers' own (`./anonymous-cookie.ts`).
 */
export function anonymousOwnerForNavigation(
  request: NavigationRequest,
): NavigationIdentity | undefined {
  if (!isDocumentNavigation(request) || !anonymousOwnersInUse()) return undefined;
  return establishAnonymousCookie(request.headers);
}
