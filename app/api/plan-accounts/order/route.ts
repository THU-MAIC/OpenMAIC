import { withPlanCheckout, type PlanPurchase } from '@/lib/server/plan-accounts/purchase';
import { PlanAccountRequestError, planAccountRoute } from '@/lib/server/plan-accounts/route';

export const runtime = 'nodejs';

const ORDER_ID = /^[\w-]{1,128}$/;

function purchaseOf(body: Record<string, unknown>): PlanPurchase | undefined {
  const { product, offerId, method, agreements } = body;
  if (product !== 'subscription' && product !== 'credits') return undefined;
  if (method !== 'wechat' && method !== 'alipay') return undefined;
  if (typeof offerId !== 'string' || !offerId || !Array.isArray(agreements)) return undefined;
  const accepted = agreements.map((entry) => Object(entry) as Record<string, unknown>);
  return {
    product,
    offerId,
    method,
    agreements: accepted.map(({ type, version }) => ({
      type: String(type),
      version: String(version),
    })),
  };
}

/**
 * POST /api/plan-accounts/order — `{ provider, product, offerId, method, agreements }`
 * orders, `{ provider, orderId }` asks whether it was paid, and `cancel: true`
 * with it gives it up. Answers `{ order }`.
 */
export function POST(request: Request) {
  return planAccountRoute(request, async (ownerId, body) => {
    const { provider, orderId, cancel } = body;
    const purchase = orderId === undefined ? purchaseOf(body) : undefined;
    if (!purchase && !(typeof orderId === 'string' && ORDER_ID.test(orderId))) {
      throw new PlanAccountRequestError(400, 'INVALID_REQUEST', 'Expected a purchase or an order');
    }
    const order = await withPlanCheckout(ownerId, provider, (checkout, connection) =>
      purchase
        ? checkout.create(connection, purchase)
        : cancel === true
          ? checkout.cancel(connection, orderId as string)
          : checkout.check(connection, orderId as string),
    );
    return { order };
  });
}
