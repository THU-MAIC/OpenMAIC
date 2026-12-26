/**
 * Buying from a connected plan's account, on the real routes and an in-memory
 * PostgreSQL, against a scripted order API on this machine.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import type { OwnerAuthMethod } from '@/lib/server/identity/types';

const sessionMethod: OwnerAuthMethod = {
  name: 'test-session',
  authenticate: async (req) => ({
    status: 'authenticated',
    principal: {
      ownerId: `user:${req.headers.get('x-test-session')}`,
      kind: 'user',
      roles: new Set(),
      assurance: 'verified',
    },
  }),
};

type Order = Record<string, unknown> & { id: string };
const CONFIG = {
  sales_enabled: true,
  intro_eligible: true,
  weekly_credits: 3,
  prices: { month_fen: 2, intro_fen: 1, year_fen: 5 },
  addon: {
    sales_enabled: true,
    skus: [{ sku_id: 'pack_small', name: 'Small', credits: 4, price_fen: 6 }],
  },
  providers: ['wechat', 'alipay'],
  agreements: [
    { type: 'terms', version: 'v3', title: 'Terms', url: 'https://plan.example.com/terms' },
    { type: 'bad', version: 'v1', title: 'Bad', url: 'javascript:alert(1)' },
  ],
};

/** The provider: its catalogue, its orders, what it was asked, and a refusal to give next. */
const shop = {
  config: CONFIG as Record<string, unknown>,
  orders: [] as Order[],
  asked: [] as { line: string; auth?: string; body?: Record<string, unknown> }[],
  refuse: undefined as undefined | { path: string; status: number; body: unknown },
};

const soon = () => Math.floor(Date.now() / 1000) + 1800;
function order(id: string, over: Record<string, unknown> = {}): Order {
  return {
    id,
    product: 'subscription',
    sku_id: '',
    cycle: 'month',
    provider: 'wechat',
    amount_fen: 1,
    payment_status: 'pending',
    credited_at: 0,
    payment_url: `weixin://pay/${id}`,
    expires_at: soon(),
    ...over,
  };
}

function startProvider(): Promise<Server> {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const url = new URL(req.url!, 'http://x');
    const path = url.pathname.replace('/api/app/subscription', '');
    shop.asked.push({ line: `${req.method} ${path}`, auth: req.headers.authorization, body });
    const answer = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (shop.refuse?.path === path) return answer(shop.refuse.status, shop.refuse.body);
    if (path === '/config') return answer(200, shop.config);
    const isOpen = (entry: Order) =>
      entry.payment_status === 'paid' || (entry.payment_status === 'pending' && entry.payment_url);
    if (path === '/orders' && req.method === 'GET') {
      const product = url.searchParams.get('product');
      return answer(200, {
        orders: shop.orders.filter((entry) => entry.product === product && isOpen(entry)),
      });
    }
    if (path === '/orders') {
      const open = shop.orders.find((entry) => entry.product === body.product && isOpen(entry));
      if (open) return answer(409, { error: { code: 'order_pending', order_id: open.id } });
      const made = order(`new_${shop.orders.length}`, {
        product: body.product,
        cycle: body.cycle ?? '',
        sku_id: body.sku_id ?? '',
        provider: body.provider,
      });
      shop.orders.push(made);
      return answer(200, made);
    }
    const [, , id, action] = path.split('/');
    const found = shop.orders.find((entry) => entry.id === id);
    if (!found) return answer(404, { error: { code: 'order_not_found' } });
    if (action === 'cancel' && found.payment_status === 'pending') found.payment_url = null;
    answer(200, found);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

describe("buying from a connected plan's account", () => {
  let db: PGlite;
  let server: Server;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    server = await startProvider();
    Object.assign(shop, { config: CONFIG, orders: [], asked: [], refuse: undefined });
    vi.stubEnv('DATABASE_URL', `postgres://plan-purchase-${randomUUID()}`);
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('ACCESS_CODE', '');
    vi.stubEnv('OPENMAIC_SECRET_KEY', 'plan-purchase-test-secret');
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    db = new PGlite();
    await db.waitReady;
    const query = async (text: string, params?: unknown[]) => {
      const result = await db.query(text, params);
      return { ...result, rowCount: result.affectedRows ?? result.rows.length };
    };
    const pool = {
      query,
      on() {},
      connect: async () => ({ query, release() {} }),
      end: async () => {},
    };
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    configureOwnerAuthentication({ methods: [sessionMethod] });
    (await import('@/lib/server/secret-box')).resetInstanceKeyForTests();
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
      layer: null,
      legacy: false,
      notices: [],
    });
    const { TOKEN_PLAN_PRESETS } = await import('@/lib/config/token-plan-presets');
    TOKEN_PLAN_PRESETS.find((plan) => plan.id === 'olive')!.account!.origin =
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { saveWorkspaceModelConfig } = await import('@/lib/persistence/workspace-model-config');
    const provider = (id: string, over = {}) => ({
      preset: tokenPlanPresetId(id),
      apiKey: `${id}-token`,
      ...over,
    });
    await saveWorkspaceModelConfig(
      pool as never,
      'user:alice',
      {
        providers: {
          mine: provider('olive'),
          elsewhere: provider('olive', { baseUrl: 'https://proxy.example.com/v1' }),
          keyed: provider('kimi'),
        },
      } as never,
      null,
    );
  });

  afterEach(async () => {
    (await import('@/lib/server/identity/registry')).resetOwnerAuthenticationForTests();
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function post(path: 'shop' | 'order', body: object, user = 'alice', site = 'same-origin') {
    const { POST } = await (path === 'shop'
      ? import('@/app/api/plan-accounts/shop/route')
      : import('@/app/api/plan-accounts/order/route'));
    const response = await POST(
      new NextRequest(`http://localhost:3000/api/plan-accounts/${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'sec-fetch-site': site,
          origin: site === 'same-origin' ? 'http://localhost:3000' : 'https://evil.example.com',
          'x-test-session': user,
        },
        body: JSON.stringify(body),
      }),
    );
    const text = await response.text();
    expect(text).not.toContain('olive-token');
    return { status: response.status, body: JSON.parse(text) };
  }

  const MONTH = {
    provider: 'mine',
    product: 'subscription',
    offerId: 'month',
    method: 'wechat',
    agreements: [{ type: 'terms', version: 'v3' }],
  };
  const lines = () => shop.asked.map((entry) => entry.line);

  it('lists what the provider sells, at its prices, and the open orders', async () => {
    shop.orders = [
      order('gone', { expires_at: 1 }),
      order('open', {
        product: 'subscription_addon',
        cycle: '',
        sku_id: 'pack_small',
        amount_fen: 6,
      }),
    ];
    const { status, body } = await post('shop', { provider: 'mine' });
    expect(status).toBe(200);
    expect(body).toEqual({
      offers: [
        { product: 'subscription', id: 'month', credits: 3, price: 1, laterPrice: 2 },
        { product: 'subscription', id: 'year', credits: 3, price: 5 },
        { product: 'credits', id: 'pack_small', credits: 4, price: 6 },
      ],
      methods: ['wechat', 'alipay'],
      agreements: [
        { type: 'terms', version: 'v3', title: 'Terms', url: 'https://plan.example.com/terms' },
      ],
      orders: [
        {
          id: 'open',
          product: 'credits',
          offerId: 'pack_small',
          method: 'wechat',
          amount: 6,
          state: 'pending',
          paymentUrl: 'weixin://pay/open',
        },
      ],
    });
    expect(new Set(shop.asked.map((entry) => entry.auth))).toEqual(new Set(['Bearer olive-token']));
  });

  it('offers nothing that is not on sale, and the full price without the first-month one', async () => {
    shop.config = { ...CONFIG, intro_eligible: false, addon: { sales_enabled: false, skus: null } };
    expect((await post('shop', { provider: 'mine' })).body.offers).toEqual([
      { product: 'subscription', id: 'month', credits: 3, price: 2 },
      { product: 'subscription', id: 'year', credits: 3, price: 5 },
    ]);
    shop.config = { ...CONFIG, sales_enabled: false };
    expect((await post('shop', { provider: 'mine' })).body.offers).toHaveLength(1);
  });

  it.each([
    ['a provider of another workspace', { provider: 'mine' }, 'bob'],
    ['a provider with its own endpoint', { provider: 'elsewhere' }, 'alice'],
    ['a plan connected with a key', { provider: 'keyed' }, 'alice'],
    ['no provider', {}, 'alice'],
  ])('sends no credential for %s', async (_, body, user) => {
    expect((await post('shop', body, user)).status).toBe(404);
    expect((await post('order', { ...MONTH, provider: undefined, ...body }, user)).status).toBe(
      404,
    );
    expect(shop.asked).toEqual([]);
  });

  it('refuses another site, and a request that is neither a purchase nor an order', async () => {
    expect((await post('order', MONTH, 'alice', 'cross-site')).status).toBe(403);
    for (const over of [
      { method: 'cash' },
      { product: 'x' },
      { offerId: '' },
      { orderId: '../x' },
    ]) {
      expect((await post('order', { ...MONTH, ...over })).status).toBe(400);
    }
    expect(shop.asked).toEqual([]);
  });

  it('orders with the agreements accepted, looks for the payment, and gives an order up', async () => {
    const made = (await post('order', MONTH)).body.order;
    expect(made).toMatchObject({ offerId: 'month', state: 'pending', amount: 1 });
    expect(shop.asked[0].body).toEqual({
      product: 'subscription',
      cycle: 'month',
      provider: 'wechat',
      agreements: [{ type: 'terms', version: 'v3' }],
      idempotency_key: expect.stringMatching(/^[\w-]{8,64}$/),
    });

    const check = async (over: object = {}) =>
      (await post('order', { provider: 'mine', orderId: made.id, ...over })).body.order;
    expect((await check()).state).toBe('pending');
    expect(lines().at(-1)).toBe(`POST /orders/${made.id}/reconcile`);
    shop.orders[0].payment_status = 'paid';
    expect((await check()).state).toBe('paid');
    shop.orders[0].credited_at = 1;
    // Too late to cancel: it says so.
    expect((await check({ cancel: true })).state).toBe('credited');

    const pack = { ...MONTH, product: 'credits', offerId: 'pack_small' };
    const second = (await post('order', pack)).body.order;
    expect(shop.asked.at(-1)!.body).toMatchObject({
      product: 'subscription_addon',
      sku_id: 'pack_small',
    });
    const dropped = await post('order', { provider: 'mine', orderId: second.id, cancel: true });
    expect(dropped.body.order).toMatchObject({ state: 'closed' });
    expect(dropped.body.order.paymentUrl).toBeUndefined();
  });

  it('goes on with the open order for the same choice, and replaces one for another', async () => {
    const first = (await post('order', MONTH)).body.order;
    expect((await post('order', MONTH)).body.order).toEqual(first);
    const second = (await post('order', { ...MONTH, offerId: 'year' })).body.order;
    expect(second).toMatchObject({ offerId: 'year', state: 'pending' });
    expect(second.id).not.toBe(first.id);
    expect(lines()).toContain(`POST /orders/${first.id}/cancel`);
  });

  it('returns the open order instead of replacing it once it is paid', async () => {
    shop.orders = [order('paid', { payment_status: 'paid' })];
    const answer = await post('order', { ...MONTH, offerId: 'year' });
    expect(answer.body.order).toMatchObject({ id: 'paid', state: 'paid' });
    expect(lines()).not.toContain('POST /orders/paid/cancel');
  });

  it('gives no Alipay address that is not a web page', async () => {
    shop.orders = [order('odd', { provider: 'alipay', payment_url: 'javascript:alert(1)' })];
    const answer = await post('order', { provider: 'mine', orderId: 'odd' });
    expect(answer.body.order).toMatchObject({ state: 'closed' });
  });

  it.each([
    [403, 'insufficient_scope', 409, 'RECONNECT'],
    [401, 'invalid_token', 409, 'RECONNECT'],
    [403, 'phone_required', 409, 'PHONE_REQUIRED'],
    [409, 'agreement_version_mismatch', 409, 'AGREEMENTS_CHANGED'],
    [403, 'sales_disabled', 409, 'NOT_ON_SALE'],
    [409, 'addon_sku_unavailable', 409, 'NOT_ON_SALE'],
    [429, 'rate_limited', 502, 'UNAVAILABLE'],
    [503, 'temporarily_unavailable', 502, 'UNAVAILABLE'],
  ])('answers HTTP %i %s with %i %s', async (from, code, status, reason) => {
    shop.refuse = { path: '/orders', status: from, body: { error: { code, message: 'inside' } } };
    const answer = await post('order', MONTH);
    expect(answer.status).toBe(status);
    expect(answer.body.error.code).toBe(reason);
    expect(JSON.stringify(answer.body)).not.toContain('inside');
  });
});
