/**
 * Authentication of every runtime request, before routing.
 *
 * 1. `Authorization: Bearer <local token>`: the owner of this installation
 *    (`./local-owner.ts`). The token is the one in the connection file. A
 *    request that also names a principal is refused, so a local token can
 *    never be used to act as someone else.
 * 2. Otherwise the registered identity decides (by default the service key,
 *    `./service-key.ts`).
 *
 * Anything else, including a missing or wrong token, is unauthenticated. The
 * caller learns nothing more; the reason is only logged.
 */
import type { CallerPrincipal } from '@/runtime/contract';
import { PRINCIPAL_HEADER } from '@/runtime/contract';
import type { RuntimeCredentials, RuntimeIdentity } from '@/runtime/extensions';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

import { credentialMatches } from './credentials';

export interface AuthenticatedCaller {
  readonly principal: OwnerPrincipal;
  readonly channel: CallerPrincipal['channel'];
}

export type AuthenticationResult =
  | { readonly ok: true; readonly caller: AuthenticatedCaller }
  | { readonly ok: false; readonly reason: string };

export interface Authenticator {
  /** None where browsers are served publicly: nobody is this installation's owner by a token. */
  readonly localToken: string | undefined;
  readonly localOwner: () => OwnerPrincipal;
  readonly identity: RuntimeIdentity;
}

export async function authenticate(
  authenticator: Authenticator,
  credentials: RuntimeCredentials,
): Promise<AuthenticationResult> {
  const { localToken } = authenticator;
  if (localToken !== undefined && credentialMatches(credentials.bearer, localToken)) {
    if (credentials.headers[PRINCIPAL_HEADER] !== undefined) {
      return { ok: false, reason: `local token with a ${PRINCIPAL_HEADER} header` };
    }
    return { ok: true, caller: { principal: authenticator.localOwner(), channel: 'local' } };
  }
  const result = await authenticator.identity.authenticate(credentials);
  switch (result.status) {
    case 'authenticated':
      return { ok: true, caller: { principal: result.principal, channel: result.channel } };
    case 'invalid':
      return {
        ok: false,
        reason: `${authenticator.identity.name} refused the credential${result.reason ? `: ${result.reason}` : ''}`,
      };
    default:
      return {
        ok: false,
        reason: credentials.bearer === undefined ? 'no credential' : 'unknown credential',
      };
  }
}

/** The contract form of a caller. */
export function callerPrincipal({ principal, channel }: AuthenticatedCaller): CallerPrincipal {
  return {
    ownerId: principal.ownerId,
    kind: principal.kind,
    roles: [...principal.roles].sort(),
    assurance: principal.assurance,
    channel,
  };
}
