/**
 * Buying from the account a workspace's plan is connected with. The browser
 * names the plan's provider in the settings; the server calls the plan's order
 * API with the credential saved for it. The user pays by scanning a code.
 */
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import { TOKEN_PLAN_PRESETS } from '@/lib/config/token-plan-presets';
import { createLogger } from '@/lib/logger';
import type { PaymentMethod, PlanOrder, PlanProduct, PlanShop } from '@/lib/plan-accounts/purchase';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { readWorkspaceModelConfig } from '@/lib/persistence/workspace-model-config';

import { oliveCheckout } from './olive-checkout';
import { PurchaseError } from './purchase-error';
import { PlanAccountRequestError } from './route';

const log = createLogger('PlanAccounts');

export interface PlanConnection {
  origin: string;
  credential: string;
}

export interface PlanPurchase {
  product: PlanProduct;
  offerId: string;
  method: PaymentMethod;
  /** The agreements the user accepted, at the versions they were shown. */
  agreements: { type: string; version: string }[];
}

/** One plan's order API. Every call throws a `PurchaseError` when it is refused. */
export interface PlanCheckout {
  shop(connection: PlanConnection): Promise<PlanShop>;
  /** Order, or go on with the open order for the same choice; an open order for another is cancelled. */
  create(connection: PlanConnection, purchase: PlanPurchase): Promise<PlanOrder>;
  /** Have the provider look for the payment now. */
  check(connection: PlanConnection, orderId: string): Promise<PlanOrder>;
  /** An order paid meanwhile comes back as such. */
  cancel(connection: PlanConnection, orderId: string): Promise<PlanOrder>;
}

const CHECKOUTS: Record<string, PlanCheckout> = { olive: oliveCheckout };

/** Run a purchase request with the order API and credential of the owner's own provider. */
export async function withPlanCheckout<T>(
  ownerId: string,
  providerId: unknown,
  run: (checkout: PlanCheckout, connection: PlanConnection) => Promise<T>,
): Promise<T> {
  const pool = (await getServerPersistenceProvider(process.env.DATABASE_URL ?? '')).pool;
  const providers = (await readWorkspaceModelConfig(pool, ownerId))?.config.providers ?? {};
  const provider =
    typeof providerId === 'string' && Object.hasOwn(providers, providerId)
      ? providers[providerId]
      : undefined;
  const plan = TOKEN_PLAN_PRESETS.find((entry) => tokenPlanPresetId(entry.id) === provider?.preset);
  const checkout = plan && Object.hasOwn(CHECKOUTS, plan.id) ? CHECKOUTS[plan.id] : undefined;
  // A custom endpoint is not the plan's own: the credential stays with it.
  if (!provider?.apiKey || provider.baseUrl || !plan?.account || !checkout) {
    throw new PlanAccountRequestError(404, 'NOT_FOUND', 'Nothing can be bought for this provider');
  }
  try {
    return await run(checkout, { origin: plan.account.origin, credential: provider.apiKey });
  } catch (error) {
    if (!(error instanceof PurchaseError)) throw error;
    log.warn(`A purchase from ${plan.id} was refused:`, error);
    const status = error.reason === 'UNAVAILABLE' ? 502 : 409;
    throw new PlanAccountRequestError(status, error.reason, 'The plan provider refused');
  }
}
