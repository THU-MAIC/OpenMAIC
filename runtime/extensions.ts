/**
 * The extension points a host registers through `startRuntime()`.
 *
 * A host runs the unmodified kernel and adds behavior only through these. The
 * open-source defaults ship here. `identity` is in use; `admission`, `models`
 * and `events` are typed placeholders. Handlers that need them will define
 * their methods, so a host can register them already without having to change
 * its call later.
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

/** Admission and settlement of work (prepare → bind → finish). Not consulted yet. */
export type RuntimeAdmission = Record<never, never>;

/** Where models come from. Not consulted yet. */
export type RuntimeModels = Record<never, never>;

/** Where the runtime's events go besides its own streams. Not consulted yet. */
export type RuntimeEvents = Record<never, never>;

export const defaultAdmission: RuntimeAdmission = Object.freeze({});
export const defaultModels: RuntimeModels = Object.freeze({});
export const defaultEvents: RuntimeEvents = Object.freeze({});
