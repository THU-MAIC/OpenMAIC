/**
 * The extension points a host passes to `startRuntime()`: who a request comes
 * from, and what it adds where the Runtime serves browsers itself. Everything
 * else a host adds goes through the hooks it registers at startup
 * (`lib/server/persistence-hooks`, `lib/server/generation-run-hooks`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { HostProxyResult } from '@/lib/host/types';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

/** The parts of a request an identity reads. Header names are lower case. */
export interface RuntimeCredentials {
  /** The `Authorization: Bearer` token, when there is one. */
  readonly bearer: string | undefined;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/**
 * What an identity says about one request, with the same meanings as an
 * owner auth method in `lib/server/identity/types.ts`:
 *
 * - `authenticated`: its credential is present and valid;
 * - `not-applicable`: no credential of its kind is present;
 * - `invalid`: its credential is present but unusable. The request is
 *   refused, and `reason` is only logged.
 *
 * The runtime answers 401, with no details, to anything but `authenticated`.
 */
export type RuntimeIdentityResult =
  | {
      readonly status: 'authenticated';
      readonly principal: OwnerPrincipal;
      /** `service`: a trusted service acting for an owner; `host`: the host's own credential. */
      readonly channel: 'service' | 'host';
    }
  | { readonly status: 'not-applicable' }
  | { readonly status: 'invalid'; readonly reason?: string };

/**
 * Who a request comes from, for every request that does not carry the
 * runtime's own local token (the local token always means the owner of this
 * installation and is checked first, by the runtime itself).
 */
export interface RuntimeIdentity {
  readonly name: string;
  /**
   * Whether this identity checks a credential a remote caller can present.
   * The runtime refuses to listen on a non-loopback address unless it does.
   */
  readonly authenticatesRemoteCallers: boolean;
  authenticate(credentials: RuntimeCredentials): Promise<RuntimeIdentityResult>;
}

/**
 * Called first for every browser request, before core's own checks: see
 * {@link HostProxyResult} for what it can answer. The request has no body here;
 * the route that answers it reads that. Not asked about the sandbox gateway's
 * own machine routes.
 */
export type RuntimeRequestGate = (request: Request) => HostProxyResult | Promise<HostProxyResult>;

/**
 * `next()` answers with the next route that matches, and in the end with what
 * core itself serves at this address. It takes the request to go on with: pass
 * a new one after reading the body.
 */
export type RuntimeHttpHandler = (
  request: Request,
  params: Readonly<Record<string, string>>,
  next: (request?: Request) => Promise<Response>,
) => Response | Promise<Response>;

/** Has Node's own objects, for a protocol a `Response` cannot carry, and always ends `res`. */
export type RuntimeRawHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  params: Readonly<Record<string, string>>,
) => void | Promise<void>;

/**
 * A route of the host's own, or one in place of core's. Every route is behind
 * the gate; the site's `ACCESS_CODE` protects those under `/api/` only.
 */
export type RuntimeHttpRoute = {
  readonly method: string;
  /** `/api/lists/{id}`; a final `/*` takes the rest of the path as the parameter `*`. */
  readonly pattern: string;
} & (
  | { readonly handler: RuntimeHttpHandler; readonly rawHandler?: RuntimeRawHandler }
  /** Asked before every `handler`. */
  | { readonly handler?: undefined; readonly rawHandler: RuntimeRawHandler }
);

/** What the Runtime serves browsers besides the contract. Any of these makes it serve them. */
export interface RuntimeWebExtensions {
  readonly requestGate?: RuntimeRequestGate;
  readonly httpRoutes?: readonly RuntimeHttpRoute[];
  /** The directory of the built web app, with its `index.html`. */
  readonly staticDir?: string;
  /** The `index.html` to answer every page address with where there is no `staticDir`. */
  readonly pageTemplate?: string;
  /**
   * What the page finds as `window.__OPENMAIC_BOOTSTRAP__`, in place of
   * `<!--OPENMAIC_BOOTSTRAP-->`; also `GET /api/bootstrap`. Any JSON value. The
   * page is served without the access code, so put nothing in it that needs one.
   */
  readonly renderBootstrap?: (request: Request) => unknown;
  /**
   * HTML in place of `<!--OPENMAIC_HEAD-->`. It is put in as it is: escape
   * whatever comes from a request or a user.
   */
  readonly renderHtmlHead?: (request: Request) => string | Promise<string>;
}
