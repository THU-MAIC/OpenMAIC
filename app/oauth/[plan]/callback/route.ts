import type { NextRequest } from 'next/server';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { loadLocaleResource } from '@/lib/i18n/load-resource';
import type en from '@/lib/i18n/locales/en-US.json';
import { createLogger } from '@/lib/logger';
import { accountPlan } from '@/lib/server/plan-accounts/save';
import { completePlanSignIn, type PlanCallbackResult } from '@/lib/server/plan-accounts/sign-in';
import { requestLocale, signInPage } from '@/lib/server/sign-in-page';

export const runtime = 'nodejs';

const log = createLogger('PlanAccounts');

/**
 * GET /oauth/<plan>/callback — where a plan's provider returns a browser on
 * this machine. The page may have been opened at localhost, so none of its
 * cookies are here: the sign-in is found by its single-use `state`.
 */
export async function GET(request: NextRequest, context: { params: Promise<{ plan: string }> }) {
  const plan = accountPlan((await context.params).plan);
  if (!plan || !isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });
  let result: PlanCallbackResult;
  try {
    result = await completePlanSignIn(plan, new URL(request.url).searchParams);
  } catch (error) {
    log.error('A plan sign-in callback failed:', error);
    result = { outcome: 'failed' };
  }
  const { outcome, returnTo } = result;
  const locale = result.locale ?? requestLocale(request);
  const { chatgptPlan: common, planAccount: copy } = (
    (await loadLocaleResource(locale)) as typeof en
  ).settings;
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
