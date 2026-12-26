/** Olive's order API (`/api/app/subscription/*`), read into what the settings page shows. */
import { isErrorCode, randomToken } from './oauth';
import type { PlanCheckout } from './purchase';
import { PurchaseError } from './purchase-error';

import type {
  PaymentMethod,
  PlanAgreement,
  PlanOffer,
  PlanOrder,
  PlanProduct,
  PurchaseRefusal,
} from '@/lib/plan-accounts/purchase';
import { providerFetch } from '@/lib/server/provider-fetch';

const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

const API = '/api/app/subscription';
const PRODUCTS: Record<PlanProduct, string> = {
  subscription: 'subscription',
  credits: 'subscription_addon',
};

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  value && typeof value === 'object' ? (value as Fields) : {};
const list = (value: unknown): Fields[] => (Array.isArray(value) ? value.map(fields) : []);
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
const amount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const isMethod = (value: unknown): value is PaymentMethod =>
  value === 'wechat' || value === 'alipay';
const webUrl = (value: unknown) => {
  const url = text(value);
  return url && /^https?:\/\//i.test(url) && URL.canParse(url) ? url : undefined;
};

const REFUSALS: Record<string, PurchaseRefusal> = {
  insufficient_scope: 'RECONNECT',
  phone_required: 'PHONE_REQUIRED',
  agreement_version_mismatch: 'AGREEMENTS_CHANGED',
  sales_disabled: 'NOT_ON_SALE',
  addon_sales_disabled: 'NOT_ON_SALE',
  addon_sku_unavailable: 'NOT_ON_SALE',
  subscription_required: 'NOT_ON_SALE',
  cycle_change_not_allowed: 'NOT_ON_SALE',
  provider_unavailable: 'NOT_ON_SALE',
};

type Call = { origin: string; credential: string };

async function call(
  { origin, credential }: Call,
  method: 'GET' | 'POST',
  path: string,
  body?: object,
): Promise<{ ok: true; body: unknown } | { ok: false; code?: string; body: Fields }> {
  let response;
  let answer: unknown;
  try {
    response = await providerFetch(
      new URL(`${API}${path}`, origin),
      {
        method,
        headers: {
          authorization: `Bearer ${credential}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      { rejectRedirects: true, maxResponseBytes: MAX_RESPONSE_BYTES },
    );
    answer = await response.json().catch(() => undefined);
  } catch (error) {
    throw new PurchaseError('UNAVAILABLE', `${path} could not be reached`, { cause: error });
  }
  if (response.ok) return { ok: true, body: answer };
  if (response.status === 401) throw new PurchaseError('RECONNECT', `${path} answered HTTP 401`);
  const error = fields(fields(answer).error);
  return { ok: false, code: text(error.code) ?? `HTTP ${response.status}`, body: error };
}

/** The call's answer; an answer it cannot go on from is thrown as the reason to show. */
async function ask(...request: Parameters<typeof call>): Promise<unknown> {
  const answer = await call(...request);
  if (answer.ok) return answer.body;
  throw refusal(request[2], answer.code);
}

function refusal(path: string, code = ''): PurchaseError {
  const reason = Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : 'UNAVAILABLE';
  const shown = isErrorCode(code) || /^HTTP \d+$/.test(code) ? code : 'an unknown code';
  return new PurchaseError(reason, `${path} answered ${shown}`);
}

function readOrder(value: unknown): PlanOrder | undefined {
  const order = fields(value);
  const id = text(order.id);
  const product = order.product === PRODUCTS.credits ? 'credits' : 'subscription';
  const offerId = text(product === 'credits' ? order.sku_id : order.cycle);
  const price = amount(order.amount_fen);
  if (!id || !offerId || !price || !isMethod(order.provider)) return undefined;
  // WeChat's is a code to draw (`weixin://`); Alipay's is a page to open.
  const paymentUrl =
    order.provider === 'alipay' ? webUrl(order.payment_url) : text(order.payment_url);
  const expired = typeof order.expires_at === 'number' && order.expires_at * 1000 <= Date.now();
  const state: PlanOrder['state'] = amount(order.credited_at)
    ? 'credited'
    : order.payment_status === 'paid'
      ? 'paid'
      : order.payment_status === 'pending' && paymentUrl && !expired
        ? 'pending'
        : 'closed';
  return {
    id,
    product,
    offerId,
    method: order.provider,
    amount: price,
    state,
    ...(state === 'pending' ? { paymentUrl } : {}),
  };
}

function orderOf(value: unknown): PlanOrder {
  const order = readOrder(value);
  if (!order) throw new PurchaseError('UNAVAILABLE', 'an order could not be read');
  return order;
}

function readOffers(config: Fields): PlanOffer[] {
  const offers: PlanOffer[] = [];
  const credits = amount(config.weekly_credits);
  if (config.sales_enabled === true && credits) {
    const prices = fields(config.prices);
    const month = amount(prices.month_fen);
    const intro = config.intro_eligible === true ? amount(prices.intro_fen) : undefined;
    const year = amount(prices.year_fen);
    const product = 'subscription';
    if (month) {
      offers.push({
        product,
        id: 'month',
        credits,
        ...(intro && intro !== month ? { price: intro, laterPrice: month } : { price: month }),
      });
    }
    if (year) offers.push({ product, id: 'year', credits, price: year });
  }
  const addon = fields(config.addon);
  for (const sku of addon.sales_enabled === true ? list(addon.skus) : []) {
    const id = text(sku.sku_id);
    const amountOf = amount(sku.credits);
    const price = amount(sku.price_fen);
    if (id && amountOf && price) offers.push({ product: 'credits', id, credits: amountOf, price });
  }
  return offers;
}

const orderPath = (id: string) => `/orders/${encodeURIComponent(id)}`;

export const oliveCheckout: PlanCheckout = {
  async shop(connection) {
    const pending = (product: PlanProduct) =>
      ask(connection, 'GET', `/orders?product=${PRODUCTS[product]}&status=pending`);
    const [config, ...open] = await Promise.all([
      ask(connection, 'GET', '/config'),
      pending('subscription'),
      pending('credits'),
    ]);
    const shown = fields(config);
    return {
      offers: readOffers(shown),
      methods: Array.isArray(shown.providers) ? shown.providers.filter(isMethod) : [],
      agreements: list(shown.agreements).flatMap((item): PlanAgreement[] => {
        const [type, version] = [text(item.type), text(item.version)];
        const url = webUrl(item.url);
        return type && version && url
          ? [{ type, version, title: text(item.title) ?? type, url }]
          : [];
      }),
      orders: open.flatMap((answer) => {
        const latest = list(fields(answer).orders)
          .map(readOrder)
          .find((order) => order?.state === 'pending' || order?.state === 'paid');
        return latest ? [latest] : [];
      }),
    };
  },

  async create(connection, { product, offerId, method, agreements }) {
    const chosen = (order: PlanOrder) => order.offerId === offerId && order.method === method;
    // The account keeps one open order per product: the same choice goes on
    // with it, another one takes its place.
    for (let attempt = 1; ; attempt += 1) {
      const answer = await call(connection, 'POST', '/orders', {
        product: PRODUCTS[product],
        ...(product === 'credits' ? { sku_id: offerId } : { cycle: offerId }),
        provider: method,
        idempotency_key: randomToken(),
        agreements,
      });
      if (answer.ok) return orderOf(answer.body);
      const openId = answer.code === 'order_pending' ? text(answer.body.order_id) : undefined;
      if (attempt === 3 || answer.code !== 'order_pending') throw refusal('/orders', answer.code);
      // Without an id the open order was finished meanwhile: just ask again.
      if (!openId) continue;
      const open = orderOf(await ask(connection, 'GET', orderPath(openId)));
      if (open.state === 'paid' || open.state === 'credited') return open;
      if (open.state === 'pending' && chosen(open)) return open;
      const cancelled = await oliveCheckout.cancel(connection, openId);
      if (cancelled.state === 'paid' || cancelled.state === 'credited') return cancelled;
    }
  },

  async check(connection, orderId) {
    return orderOf(await ask(connection, 'POST', `${orderPath(orderId)}/reconcile`));
  },

  async cancel(connection, orderId) {
    return orderOf(await ask(connection, 'POST', `${orderPath(orderId)}/cancel`));
  },
};
