/** The page of the loopback callback at `runtime/routes/chatgpt-callback.ts`. */
import 'server-only';

import { chatGPTPlanFailureKey, chatGPTPlanOutcomeKey } from '@/lib/chatgpt-plan/shared';
import { supportedLocaleOf } from '@/lib/i18n/types';
import { loadLocaleResource } from '@/lib/i18n/load-resource';
import type en from '@/lib/i18n/locales/en-US.json';
import type { PlanCallbackResult } from '@/lib/server/runtime-forward/plan-callback';
import { requestLocale, signInPage } from '@/lib/server/sign-in-page';

/**
 * The page the browser shows after a loopback sign-in.
 */
export async function callbackPage(
  request: Request,
  result: PlanCallbackResult,
): Promise<Response> {
  const locale = supportedLocaleOf(result.locale) ?? requestLocale(request);
  const resource = (await loadLocaleResource(locale)) as typeof en;
  const copy = resource.settings.chatgptPlan;
  const connected = result.outcome === 'connected';
  const sharingDisabled = result.outcome === 'sharing-disabled';
  const ok = connected || sharingDisabled;
  const title = connected
    ? copy.callbackConnected
    : sharingDisabled
      ? copy.callbackSharingDisabled
      : copy.callbackFailed;
  const failure =
    result.outcome === undefined
      ? chatGPTPlanFailureKey(result.reason)
      : chatGPTPlanOutcomeKey(result.outcome);
  const message = connected
    ? copy.callbackComplete
    : sharingDisabled
      ? copy.sharingDisabled
      : copy[failure ?? 'errorFailed'];
  return signInPage({
    locale,
    ok,
    title,
    message,
    ...(ok && result.returnTo
      ? { link: { origin: result.returnTo, label: copy.callbackReturn } }
      : {}),
    close: connected,
  });
}
