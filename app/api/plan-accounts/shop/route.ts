import { withPlanCheckout } from '@/lib/server/plan-accounts/purchase';
import { planAccountRoute } from '@/lib/server/plan-accounts/route';

export const runtime = 'nodejs';

/** POST /api/plan-accounts/shop `{ provider }` — what the connected plan sells, and the orders still open. */
export function POST(request: Request) {
  return planAccountRoute(request, (ownerId, { provider }) =>
    withPlanCheckout(ownerId, provider, (checkout, connection) => checkout.shop(connection)),
  );
}
