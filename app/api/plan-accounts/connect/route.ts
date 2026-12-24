import type { NextRequest } from 'next/server';

import { PlanAccountRequestError, planAccountRoute } from '@/lib/server/plan-accounts/route';
import { accountPlan, planOffered } from '@/lib/server/plan-accounts/save';
import { startPlanSignIn } from '@/lib/server/plan-accounts/sign-in';
import { requestLocale } from '@/lib/server/sign-in-page';

export const runtime = 'nodejs';

/**
 * POST /api/plan-accounts/connect `{ plan, mode }` — start signing in to a
 * token plan's account. The browser's origin decides how it comes back.
 */
export function POST(request: NextRequest) {
  return planAccountRoute(request, async (ownerId, { plan: id, mode }) => {
    const plan = typeof id === 'string' ? accountPlan(id) : undefined;
    if (!plan || (mode !== 'keep' && mode !== 'overwrite')) {
      throw new PlanAccountRequestError(400, 'INVALID_REQUEST', 'Expected { plan, mode }');
    }
    if (!planOffered(plan)) {
      throw new PlanAccountRequestError(
        403,
        'PROVIDERS_NOT_ALLOWED',
        'This deployment does not let workspaces add providers',
      );
    }
    return startPlanSignIn(ownerId, plan, {
      origin: request.headers.get('origin'),
      mode,
      locale: requestLocale(request),
    });
  });
}
