/**
 * HTTP for the ChatGPT plan routes (`app/api/chatgpt-plan/*` and the loopback
 * callback at `app/auth/callback`).
 */
import 'server-only';

import type { NextRequest } from 'next/server';
import { chatGPTPlanFailureKey } from '@/lib/chatgpt-plan/shared';
import { supportedLocaleOf, type Locale } from '@/lib/i18n/types';
import { loadLocaleResource } from '@/lib/i18n/load-resource';
import type en from '@/lib/i18n/locales/en-US.json';
import { createLogger } from '@/lib/logger';
import { isSameOriginJsonRequest } from '@/lib/persistence/owner-claim-http';
import { apiError, type ApiErrorCode } from '@/lib/server/api-response';
import { capBodyStream } from '@/lib/server/capped-stream';
import { isPersonalInstallationOwner } from '@/lib/server/identity';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { requestLocale, signInPage } from '@/lib/server/sign-in-page';

import { ChatGPTPlanError, connectionErrorStatus } from './errors';

const log = createLogger('ChatGPT Plan');

function apiCode(error: ChatGPTPlanError): ApiErrorCode {
  if (error.code === 'unavailable') return 'PROVIDER_DISABLED';
  if (error.code === 'upstream' || error.code === 'sign-in-failed') return 'UPSTREAM_ERROR';
  return 'INVALID_REQUEST';
}

/**
 * Run a settings request: same-origin, for the owner of a personal
 * installation, never cached. A connection failure answers with its code as
 * `reason`, which the settings show in the user's language.
 */
export function chatGPTPlanRoute(
  request: Request,
  handle: () => Promise<Response>,
): Promise<Response> {
  return withRequestOwner(request, async (principal, headers) => {
    headers.set('cache-control', 'no-store');
    const respond = (response: Response) => {
      headers.forEach((value, key) => response.headers.set(key, value));
      return response;
    };
    const site = request.headers.get('sec-fetch-site');
    if (
      (site && site !== 'same-origin') ||
      (request.method !== 'GET' && !isSameOriginJsonRequest(request))
    ) {
      return respond(apiError('INVALID_REQUEST', 403, 'Cross-origin requests are refused.'));
    }
    if (!isPersonalInstallationOwner(principal)) {
      const error = new ChatGPTPlanError('unavailable');
      return respond(apiError(apiCode(error), 403, error.message, undefined, error.code));
    }
    try {
      return respond(await handle());
    } catch (error) {
      if (error instanceof ChatGPTPlanError) {
        if (error.code === 'upstream' || error.code === 'sign-in-failed') {
          log.warn('ChatGPT connection request failed:', error);
        }
        return respond(
          apiError(
            apiCode(error),
            connectionErrorStatus(error),
            error.message,
            undefined,
            error.code,
          ),
        );
      }
      log.error('ChatGPT plan route failed:', error);
      return respond(apiError('INTERNAL_ERROR', 500, 'The request could not be completed.'));
    }
  });
}

/** A small JSON object body. */
export async function chatGPTPlanBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) return {};
  const capped = capBodyStream(request.body, 8192);
  let value: unknown;
  try {
    value = JSON.parse(await new Response(capped.stream).text());
  } catch {
    throw new ChatGPTPlanError('invalid-callback');
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The page the browser shows after a loopback sign-in.
 */
export async function callbackPage(
  request: NextRequest,
  result: (
    | { ok: true; returnTo?: string; sharingDisabled?: true }
    | { ok: false; reason?: ChatGPTPlanError['code'] }
  ) & {
    locale?: Locale;
  },
): Promise<Response> {
  const locale = supportedLocaleOf(result.locale) ?? requestLocale(request);
  const resource = (await loadLocaleResource(locale)) as typeof en;
  const copy = resource.settings.chatgptPlan;
  const connected = result.ok && !result.sharingDisabled;
  const title = connected
    ? copy.callbackConnected
    : result.ok
      ? copy.callbackSharingDisabled
      : copy.callbackFailed;
  const message = result.ok
    ? result.sharingDisabled
      ? copy.sharingDisabled
      : copy.callbackComplete
    : copy[chatGPTPlanFailureKey(result.reason) ?? 'errorFailed'];
  return signInPage({
    locale,
    ok: result.ok,
    title,
    message,
    ...(result.ok && result.returnTo
      ? { link: { origin: result.returnTo, label: copy.callbackReturn } }
      : {}),
    close: connected,
  });
}
