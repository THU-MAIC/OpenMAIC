/**
 * The OAuth requests of a token plan connected with an account: the
 * authorization code flow with PKCE (RFC 7636, loopback redirect per RFC
 * 8252), the device flow (RFC 8628) and revocation (RFC 7009). The provider
 * issues one long-lived access token, which then serves as the plan's key.
 */
import { createHash, randomBytes } from 'node:crypto';

import type { TokenPlanAccount } from '@/lib/config/token-plan-presets';
import { createLogger } from '@/lib/logger';
import { providerFetch } from '@/lib/server/provider-fetch';

const log = createLogger('PlanAccounts');

const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');
export const randomToken = () => randomBytes(32).toString('base64url');
/** How a browser sign-in is stored: by its `state`, which is itself never kept. */
export const hashState = sha256;

/** The provider could not be reached, or answered something this flow does not know. */
export class PlanAccountProviderError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PlanAccountProviderError';
  }
}

type Answer = { ok: boolean; status: number; body: Record<string, unknown> };

async function post(
  account: TokenPlanAccount,
  path: string,
  form: Record<string, string>,
): Promise<Answer> {
  try {
    const response = await providerFetch(
      new URL(path, account.origin),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      { rejectRedirects: true, maxResponseBytes: MAX_RESPONSE_BYTES },
    );
    const body: unknown = await response.json().catch(() => undefined);
    return {
      ok: response.ok,
      status: response.status,
      body: body && typeof body === 'object' ? (body as Record<string, unknown>) : {},
    };
  } catch (error) {
    throw new PlanAccountProviderError(`${path} could not be reached`, { cause: error });
  }
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
/** Whether the provider's text is a code to log, not something it echoes. */
export const isErrorCode = (value: string) => /^[a-z_]{1,64}$/.test(value);
const seconds = (value: unknown, fallback: number) =>
  typeof value === 'number' && value > 0 ? Math.ceil(value) : fallback;

export function authorizationUrl(
  account: TokenPlanAccount,
  request: { redirectUri: string; state: string; verifier: string },
): string {
  const url = new URL('/oauth/authorize', account.origin);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: account.clientId,
    redirect_uri: request.redirectUri,
    scope: account.scope,
    state: request.state,
    code_challenge: sha256(request.verifier),
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

function accessToken({ ok, status, body }: Answer): string {
  const token = text(body.access_token);
  if (ok && token) return token;
  // The code alone, when it is one: the rest of an answer may carry a credential.
  const code = text(body.error);
  throw new PlanAccountProviderError(
    `token endpoint answered HTTP ${status} (${code && isErrorCode(code) ? code : 'no error code'})`,
  );
}

export async function exchangeCode(
  account: TokenPlanAccount,
  request: { code: string; redirectUri: string; verifier: string },
): Promise<string> {
  return accessToken(
    await post(account, '/oauth/token', {
      grant_type: 'authorization_code',
      client_id: account.clientId,
      code: request.code,
      redirect_uri: request.redirectUri,
      code_verifier: request.verifier,
    }),
  );
}

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  url: string;
  expiresIn: number;
  interval: number;
}

export async function startDeviceAuthorization(
  account: TokenPlanAccount,
): Promise<DeviceAuthorization> {
  const { ok, status, body } = await post(account, '/oauth/device_authorization', {
    client_id: account.clientId,
    scope: account.scope,
  });
  const deviceCode = text(body.device_code);
  const userCode = text(body.user_code);
  const address = text(body.verification_uri);
  const url = address && URL.canParse(address) ? new URL(address) : undefined;
  if (!ok || !deviceCode || !userCode || url?.origin !== new URL(account.origin).origin) {
    throw new PlanAccountProviderError(`device authorization answered HTTP ${status}`);
  }
  return {
    deviceCode,
    userCode,
    url: url.href,
    expiresIn: seconds(body.expires_in, 900),
    interval: seconds(body.interval, 5),
  };
}

export type DevicePoll =
  | { status: 'approved'; token: string }
  | { status: 'pending' | 'slow-down' | 'denied' | 'expired' };

export async function pollDeviceToken(
  account: TokenPlanAccount,
  deviceCode: string,
): Promise<DevicePoll> {
  const answer = await post(account, '/oauth/token', {
    grant_type: DEVICE_GRANT,
    client_id: account.clientId,
    device_code: deviceCode,
  });
  switch (answer.ok ? undefined : answer.body.error) {
    case 'authorization_pending':
      return { status: 'pending' };
    case 'slow_down':
      return { status: 'slow-down' };
    case 'access_denied':
      return { status: 'denied' };
    case 'expired_token':
      return { status: 'expired' };
  }
  // An overloaded server says nothing about this sign-in: ask again later.
  if (answer.status === 429 || answer.status >= 500) return { status: 'slow-down' };
  return { status: 'approved', token: accessToken(answer) };
}

/** Best effort: the local copy is gone either way, and the account can revoke it too. */
export async function revokeToken(account: TokenPlanAccount, token: string): Promise<void> {
  try {
    const { ok, status } = await post(account, '/oauth/revoke', {
      client_id: account.clientId,
      token,
    });
    if (!ok) log.warn(`Revoking a plan credential answered HTTP ${status}`);
  } catch (error) {
    log.warn('Revoking a plan credential failed:', error);
  }
}
