/**
 * The extension point a host registers through `startRuntime()`: who a request
 * comes from. Everything else a host adds goes through the hooks it registers
 * at startup (`lib/server/persistence-hooks`, `lib/server/generation-run-hooks`).
 */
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
