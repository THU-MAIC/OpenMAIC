/**
 * What the four files of `host/` export, and what core does with it. A host
 * replaces those files; these types stay with core, so an upgrade that changes
 * one shows up as a type error in the host's file.
 */
import type { NextConfig } from 'next';
import type { NextRequest } from 'next/server';

/**
 * `host/server.ts`: register auth methods and hooks. Called once at the start
 * of each of the two server processes, `next` (the web server) and `standalone`
 * (the Runtime), before the registrations are checked and before either takes a
 * request. A throw stops the process.
 */
export type RegisterHost = (role: 'next' | 'standalone') => void | Promise<void>;

/** Let the request go on, changed. Everything is optional. */
export interface HostProxyContinue {
  /** All headers, `cookie` included, that core sees for the rest of this request. */
  readonly requestHeaders?: Headers;
  /** `Set-Cookie` values for the response. */
  readonly setCookies?: readonly string[];
  /**
   * `false`: do not give this visitor an anonymous owner, because one of the
   * host's own auth methods recognizes the request.
   */
  readonly anonymousOwner?: false;
}

/** A response ends the request; `undefined` lets it go on unchanged. */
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
