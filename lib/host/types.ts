/**
 * What the four files of `host/` export, and what core does with it. A host
 * replaces those files; these types stay with core, so an upgrade that changes
 * one shows up as a type error in the host's file.
 */
import type { NextConfig } from 'next';
import type { NextRequest } from 'next/server';

/**
 * The process that starts: `next` is the web server, the others the Runtime by
 * its `OPENMAIC_RUNTIME_ROLE`. `all` is still called by its earlier name,
 * `standalone`, so that a host that compares with it keeps working; treat both
 * the same.
 */
export type HostRole = 'next' | 'standalone' | 'all' | 'api' | 'worker';

/**
 * `host/server.ts`: register auth methods and hooks. Called once at the start
 * of each server process, before the registrations are checked and before it
 * takes a request. A throw stops the process.
 */
export type RegisterHost = (role: HostRole) => void | Promise<void>;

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
 * A terminal `Response` (such as a redirect or `403`) ends the request; a
 * pass-through `NextResponse.next()` or `NextResponse.rewrite()` is rejected so
 * core's security checks cannot be skipped accidentally. Return a
 * {@link HostProxyContinue} object to continue with changes, or `undefined` to
 * continue unchanged.
 */
export type HostProxyResult = Response | HostProxyContinue | undefined;

/**
 * `host/proxy.ts`: called first for every page and API request, before the
 * anonymous owner is established and before `ACCESS_CODE` is checked. A
 * response from here is therefore also seen by someone without the code.
 */
export type HostProxy = (request: NextRequest) => HostProxyResult | Promise<HostProxyResult>;

/**
 * `host/next.ts`: core's Next.js configuration in, the one to use out. Runs
 * for `next dev`, `next build` and `next start`; the standalone server uses
 * what the build saw.
 */
export type ExtendNextConfig = (config: NextConfig) => NextConfig;
