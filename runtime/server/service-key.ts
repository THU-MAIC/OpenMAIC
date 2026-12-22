/**
 * The default identity: a trusted service (the web app) that holds the
 * service key and names the owner it resolved with its own identity methods.
 *
 * The web app keeps resolving owners as it does today (`lib/server/identity`)
 * and forwards the result. The runtime trusts the named owner only on a
 * request that carries the correct service key.
 */
import { PRINCIPAL_HEADER } from '@/runtime/contract';
import type { RuntimeIdentity } from '@/runtime/extensions';

import type { RuntimeEnv } from './config';
import { credentialMatches, decodeForwardedPrincipal } from './credentials';

export const SERVICE_KEY_ENV = 'OPENMAIC_RUNTIME_SERVICE_KEY';

/**
 * Transitional, for the web app's `/api/generation-runs/*` routes only, and
 * deleted with them: a service that sends `resource` has its command's key
 * compared within its generation and by action only, as those routes always
 * compared a `commandId`. Not part of the contract, and ignored from any other
 * caller.
 */
export const KEY_SCOPE_HEADER = 'x-openmaic-key-scope';

/** Shorter keys are refused at startup. */
export const MIN_SERVICE_KEY_LENGTH = 32;

/**
 * The configured service key, or undefined when unset. Throws on a key too
 * short to protect a network listener.
 */
export function readServiceKey(env: RuntimeEnv = process.env): string | undefined {
  const key = env[SERVICE_KEY_ENV]?.trim();
  if (!key) return undefined;
  if (key.length < MIN_SERVICE_KEY_LENGTH || /\s/.test(key)) {
    throw new Error(
      `${SERVICE_KEY_ENV} must be at least ${MIN_SERVICE_KEY_LENGTH} characters with no spaces. ` +
        'Generate one with `openssl rand -base64 48`.',
    );
  }
  return key;
}

export function serviceKeyIdentity(serviceKey: string | undefined): RuntimeIdentity {
  return {
    name: 'serviceKey',
    authenticatesRemoteCallers: serviceKey !== undefined,
    async authenticate({ bearer, headers }) {
      if (serviceKey === undefined || !credentialMatches(bearer, serviceKey)) {
        return { status: 'not-applicable' };
      }
      const principal = decodeForwardedPrincipal(headers[PRINCIPAL_HEADER]);
      if (!principal) {
        return { status: 'invalid', reason: `missing or malformed ${PRINCIPAL_HEADER} header` };
      }
      return { status: 'authenticated', principal, channel: 'service' };
    },
  };
}
