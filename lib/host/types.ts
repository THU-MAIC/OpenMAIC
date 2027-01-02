/**
 * What the server files of `host/` export, and what core does with it (the
 * others: `./web-types.ts` and `./vite-types.ts`). A host replaces those files;
 * these types stay with core, so an upgrade that changes one shows up as a type
 * error in the host's file.
 */
import type { Bootstrap } from '@/lib/bootstrap/types';

/**
 * What the Runtime that starts does: its `OPENMAIC_RUNTIME_ROLE`. `all` is still
 * called by its earlier name, `standalone`, so that a host that compares with it
 * keeps working; treat both the same.
 */
export type HostRole = 'standalone' | 'all' | 'api' | 'worker';

/**
 * `host/server.ts`: register auth methods and hooks. Called once at the start
 * of each server process, before the registrations are checked and before it
 * takes a request. A throw stops the process.
 */
export type RegisterHost = (role: HostRole) => void | Promise<void>;

/** What `host/server.ts` exports. */
export interface HostServer {
  readonly registerHost: RegisterHost;
  /**
   * Values over core's bootstrap (`lib/bootstrap/types.ts`), for each page. It is
   * served without the access code, so put nothing in it that needs one.
   */
  readonly renderBootstrap?: (
    request: Request,
  ) => Partial<Bootstrap> | undefined | Promise<Partial<Bootstrap> | undefined>;
  /** HTML for the page's `<head>`, put in as it is: escape what comes from a request. */
  readonly renderHtmlHead?: (request: Request) => string | undefined | Promise<string | undefined>;
}

/** Let the request go on, changed. Everything is optional. */
export interface HostProxyContinue {
  /** All headers, `cookie` included, that core sees for the rest of this request. */
  readonly requestHeaders?: Headers;
  /**
   * Extra headers for the response (such as `Cache-Control` or
   * `Referrer-Policy`). `x-middleware-*` headers are ignored; use
   * `setCookies` (or `Set-Cookie` here) for cookies.
   */
  readonly responseHeaders?: HeadersInit;
  /** `Set-Cookie` values for the response. */
  readonly setCookies?: readonly string[];
  /**
   * `false`: do not give this visitor an anonymous owner, because one of the
   * host's own auth methods recognizes the request.
   */
  readonly anonymousOwner?: false;
  /**
   * `true`: skip the site's `ACCESS_CODE` check for this request (for example,
   * a readiness probe or a route that authenticates its own caller). Core's
   * write-origin, host-name, workbench-gate and deprecated-header checks still
   * run.
   */
  readonly skipAccessCode?: boolean;
}

/**
 * A `Response` (such as a redirect or `403`) ends the request. Return a
 * {@link HostProxyContinue} object to continue with changes, or `undefined` to
 * continue unchanged.
 */
export type HostProxyResult = Response | HostProxyContinue | undefined;

/**
 * `host/proxy.ts`: called first for every page and API request, before the
 * anonymous owner is established and before `ACCESS_CODE` is checked. A
 * response from here is therefore also seen by someone without the code.
 */
export type HostProxy = (request: Request) => HostProxyResult | Promise<HostProxyResult>;
