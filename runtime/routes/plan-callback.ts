import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { loadLocaleResource } from '@/lib/i18n/load-resource';
import type en from '@/lib/i18n/locales/en-US.json';
import { supportedLocaleOf } from '@/lib/i18n/types';
import { accountPlan } from '@/lib/server/plan-accounts/save';
import type { CallRuntime } from '@/lib/server/runtime-forward/forward';
import { finishPlanSignIn } from '@/lib/server/runtime-forward/plan-callback';
import { requestLocale, signInPage } from '@/lib/server/sign-in-page';

/**
 * GET /oauth/<plan>/callback — where a plan's provider returns a browser on
 * this machine. The page may have been opened at localhost, so none of its
 * cookies are here: the sign-in is found by its single-use `state`.
 */
export async function GET(request: Request, params: { plan: string }, call: CallRuntime) {
  const plan = accountPlan(params.plan);
  if (!plan || !isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });
  const result = await finishPlanSignIn(plan.id, request, call);
  const { outcome, returnTo, locale: startedIn } = result;
  const locale = supportedLocaleOf(startedIn) ?? requestLocale(request);
  const resource = (await loadLocaleResource(locale)) as typeof en;
  const { chatgptPlan: common, planAccount: copy } = resource.settings;
  const connected = outcome === 'connected';
  const message = connected
    ? common.callbackComplete
    : outcome === 'expired'
      ? common.errorExpired
      : outcome === 'denied' || outcome === 'cancelled'
        ? copy.cancelled
        : copy.failed;
  return signInPage({
    locale,
    ok: connected,
    title: (connected ? copy.connected : copy.notConnected).replace('{{name}}', () => plan.name),
    message,
    ...(returnTo ? { link: { origin: returnTo, label: common.callbackReturn } } : {}),
    close: connected,
  });
}
