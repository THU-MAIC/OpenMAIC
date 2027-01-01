// @vitest-environment jsdom

/**
 * Buying from a connected plan's account in the settings page: choosing,
 * accepting the agreements, the code on screen, and how it ends. The server's
 * answers are scripted; the i18n hook returns keys.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? [key, ...Object.values(options)].join('|') : key,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));
const toast = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { alipayForm } from '@/components/settings/payment-code';
import { AccountPlanQuota } from '@/components/settings/plan-purchase';
import { qrPngDataUrl } from '@/lib/export/qr-png';
import type { PlanQuota } from '@/lib/model-settings/plan-status';
import type { PlanOrder, PlanShop } from '@/lib/plan-accounts/purchase';
import { usePlanOrder } from '@/lib/plan-accounts/purchase-client';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PP = 'settings.planPurchase';
const NONE: PlanQuota = { status: 'no-subscription' };
const CREDITS: PlanQuota = {
  status: 'credits',
  week: { remaining: '0', limit: '3' },
  extra: '0',
};
const SHOP: PlanShop = {
  offers: [
    { product: 'subscription', id: 'month', credits: 3, price: 100, laterPrice: 200 },
    { product: 'subscription', id: 'year', credits: 3, price: 350 },
    { product: 'credits', id: 'small', credits: 4, price: 500 },
  ],
  methods: ['wechat', 'alipay'],
  agreements: [{ type: 'terms', version: 'v3', title: 'Terms', url: 'https://plan.example.com/t' }],
  orders: [],
};
const ALIPAY = 'https://openapi.alipay.com/gateway.do?charset=utf-8&sign=a%2Bb';

let root: Root | undefined;
let shop: PlanShop | string;
let refuse: string | undefined;
let state: PlanOrder['state'];
let gate: Promise<void> | undefined;
const orders: Record<string, unknown>[] = [];
const onRefresh = vi.fn();

const fail = (code: string) => Response.json({ error: { code } }, { status: 409 });

// Loaded on demand; the first code must not wait for it.
beforeAll(async () => void (await qrPngDataUrl('warm')));

beforeEach(() => {
  vi.useFakeTimers();
  orders.length = 0;
  shop = SHOP;
  refuse = undefined;
  state = 'pending';
  gate = undefined;
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      const [, provider, orderId, action] =
        /^\/api\/v1\/providers\/([^/]+)\/(?:shop|orders(?:\/([^/]+)\/(check|cancel))?)$/.exec(
          path,
        )!;
      expect(provider).toBe('mine');
      if (path.endsWith('/shop'))
        return typeof shop === 'string' ? fail(shop) : Response.json(shop);
      // What was asked for, whether the address or the body says so.
      const body = {
        provider,
        ...(orderId && { orderId }),
        ...(action === 'cancel' && { cancel: true }),
        ...(init.body ? JSON.parse(String(init.body)) : {}),
      };
      orders.push(body);
      await gate;
      if (refuse) return fail(refuse);
      const placed = orders.filter((entry) => entry.offerId).at(-1);
      const offer = SHOP.offers.find((entry) => entry.id === placed?.offerId) ?? SHOP.offers[0];
      const shown = body.cancel && state === 'pending' ? 'closed' : state;
      return Response.json({
        id: body.orderId ?? `o${orders.length}`,
        product: offer.product,
        offerId: offer.id,
        method: placed?.method ?? 'wechat',
        amount: offer.price,
        state: shown,
        ...(shown === 'pending'
          ? { paymentUrl: placed?.method === 'alipay' ? ALIPAY : 'weixin://pay/1' }
          : {}),
      });
    }),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function mount(quota: PlanQuota) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(AccountPlanQuota, {
        provider: 'mine',
        name: 'Plan',
        entry: { quota, loading: false },
        onRefresh,
        accountUrl: 'https://plan.example.com/account',
        reconnect: 'RECONNECT-HERE',
      }),
    ),
  );
  await settle();
}
const text = () => document.body.textContent ?? '';
async function press(label: string) {
  const found = [...document.body.querySelectorAll<HTMLElement>('button, label')].find((element) =>
    element.textContent?.includes(label),
  );
  if (!found) throw new Error(`No ${label} in ${text()}`);
  await act(async () => (found.querySelector<HTMLElement>('input, button') ?? found).click());
  await settle();
}
const code = () => document.body.querySelector('img, iframe');

describe('buying a subscription', () => {
  it('shows what the server sells, and orders nothing before the agreements are accepted', async () => {
    await mount(NONE);
    expect(text()).toContain(`${PP}.title|Plan`);
    expect(text()).toContain('CN¥1');
    expect(text()).toContain(`${PP}.laterPrice|CN¥2`);
    expect(text()).toContain('CN¥3.50');
    expect(text()).not.toContain('settings.tokenPlan.noSubscription');
    await press(`${PP}.yearly`);
    await press(`${PP}.alipay`);
    expect(text()).toContain(`${PP}.agreeFirst`);
    expect(orders).toEqual([]);

    await press(`${PP}.agree`);
    expect(orders).toEqual([
      {
        provider: 'mine',
        product: 'subscription',
        offerId: 'year',
        method: 'alipay',
        agreements: [{ type: 'terms', version: 'v3' }],
      },
    ]);
  });

  it('shows the code, looks for the payment every 4 seconds, and says when it is done', async () => {
    await mount(NONE);
    await press(`${PP}.agree`);
    expect(code()!.getAttribute('src')).toMatch(/^data:image\/png/);
    await settle(3900);
    expect(orders).toHaveLength(1);
    await settle(200);
    expect(orders.at(-1)).toEqual({ provider: 'mine', orderId: 'o1' });
    // An answer that fails leaves the code: it can still be paid.
    refuse = 'UNAVAILABLE';
    await settle(4000);
    expect(code()).not.toBeNull();
    refuse = undefined;
    state = 'paid';
    await settle(4000);
    expect(text()).toContain(`${PP}.confirming`);
    expect(onRefresh).not.toHaveBeenCalled();
    // Nor does a lost connection end the wait.
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await settle(4000);
    expect(text()).toContain(`${PP}.confirming`);
    state = 'credited';
    await settle(4000);
    expect(toast.success).toHaveBeenCalledWith(`${PP}.done`);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    const asked = orders.length;
    await settle(20_000);
    expect(orders).toHaveLength(asked);
  });

  it('stops looking for the payment when the page is closed', async () => {
    await mount(NONE);
    await press(`${PP}.agree`);
    act(() => root!.unmount());
    root = undefined;
    await settle(20_000);
    expect(orders).toHaveLength(1);
  });

  it('orders again for another choice, one request at a time and only for the last', async () => {
    await mount(NONE);
    let open = () => {};
    gate = new Promise((resolve) => (open = resolve));
    await press(`${PP}.agree`);
    await press(`${PP}.yearly`);
    await press(`${PP}.alipay`);
    expect(orders).toHaveLength(1);
    expect(code()).toBeNull();
    open();
    await settle();
    expect(orders.map(({ offerId, method }) => [offerId, method])).toEqual([
      ['month', 'wechat'],
      ['year', 'alipay'],
    ]);
    // Alipay draws its own code, in a frame it is posted to; the page also opens by itself.
    const frame = code()!;
    const form = document.body.querySelector('form')!;
    expect(form.target).toBe(frame.getAttribute('name'));
    expect(new FormData(form).get('sign')).toBe('a+b');
    expect(HTMLFormElement.prototype.submit).toHaveBeenCalledTimes(1);
    expect([...document.body.querySelectorAll('a')].map((link) => link.href)).toContain(ALIPAY);
  });

  it('gives the order up when the agreements are no longer accepted', async () => {
    await mount(NONE);
    await press(`${PP}.agree`);
    await press(`${PP}.agree`);
    expect(orders.at(-1)).toEqual({ provider: 'mine', orderId: 'o1', cancel: true });
    expect(code()).toBeNull();
    await settle(20_000);
    expect(orders).toHaveLength(2);
  });

  it('says once that an order is paid when a check and its cancellation both find it so', async () => {
    const onCredited = vi.fn();
    let cancel = () => {};
    const open: PlanOrder = {
      id: 'o1',
      product: 'subscription',
      offerId: 'month',
      method: 'wechat',
      amount: 100,
      state: 'pending',
      paymentUrl: 'weixin://pay/1',
    };
    root = createRoot(document.createElement('div'));
    act(() =>
      root!.render(
        createElement(() => {
          const { choose } = usePlanOrder('mine', open, onCredited);
          cancel = () => choose(null);
          return null;
        }),
      ),
    );
    let answer = () => {};
    gate = new Promise((resolve) => (answer = resolve));
    await settle(4000);
    state = 'credited';
    // Both are answered before the page is drawn again, which would stop the check.
    await act(async () => {
      cancel();
      await vi.advanceTimersByTimeAsync(0);
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(orders).toEqual([
      { provider: 'mine', orderId: 'o1' },
      { provider: 'mine', orderId: 'o1', cancel: true },
    ]);
    expect(onCredited).toHaveBeenCalledTimes(1);
  });

  it('goes on with an order left open, and offers a new code once it has expired', async () => {
    shop = {
      ...SHOP,
      orders: [
        {
          id: 'left',
          product: 'subscription',
          offerId: 'year',
          method: 'wechat',
          amount: 350,
          state: 'pending',
          paymentUrl: 'weixin://pay/left',
        },
      ],
    };
    await mount(NONE);
    expect(code()).not.toBeNull();
    state = 'closed';
    await settle(4000);
    expect(orders).toEqual([{ provider: 'mine', orderId: 'left' }]);
    expect(text()).toContain(`${PP}.expired`);
    state = 'pending';
    await press(`${PP}.refreshCode`);
    expect(orders.at(-1)).toMatchObject({ offerId: 'year', method: 'wechat' });
    expect(code()).not.toBeNull();
  });

  it.each([
    ['PHONE_REQUIRED', `${PP}.phoneRequired|Plan`],
    ['AGREEMENTS_CHANGED', `${PP}.agreementsChanged`],
    ['NOT_ON_SALE', `${PP}.notOnSale`],
    ['UNAVAILABLE', `${PP}.unavailable`],
    ['RECONNECT', 'RECONNECT-HERE'],
  ])('says why it cannot order: %s', async (reason, expected) => {
    refuse = reason;
    await mount(NONE);
    await press(`${PP}.agree`);
    expect(text()).toContain(expected);
    expect(code()).toBeNull();
  });

  it('asks to accept changed agreements again', async () => {
    refuse = 'AGREEMENTS_CHANGED';
    await mount(NONE);
    await press(`${PP}.agree`);
    shop = { ...SHOP, agreements: [{ ...SHOP.agreements[0], version: 'v4' }] };
    refuse = undefined;
    await press(`${PP}.reload`);
    expect(text()).toContain(`${PP}.agreeFirst`);
    await press(`${PP}.agree`);
    expect(orders.at(-1)).toMatchObject({ agreements: [{ type: 'terms', version: 'v4' }] });
  });

  it.each([
    ['nothing is on sale', { ...SHOP, offers: [] }],
    ['the server does not answer', 'UNAVAILABLE'],
  ])('only says there is no subscription when %s', async (_, answer) => {
    shop = answer;
    await mount(NONE);
    expect(text()).toContain('settings.tokenPlan.noSubscription|Plan');
    expect(text()).not.toContain(`${PP}.title`);
  });

  it('asks to connect again when the credential cannot buy', async () => {
    shop = 'RECONNECT';
    await mount(NONE);
    expect(text()).toContain('RECONNECT-HERE');
  });

  it('does not order on a phone', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Mobile/15E148 Safari/604.1',
    );
    await mount(NONE);
    expect(text()).toContain(`${PP}.useComputer`);
    expect(text()).not.toContain(`${PP}.agree`);
  });
});

describe('buying extra credits', () => {
  it('opens below the credits, and gives the order up when closed', async () => {
    await mount(CREDITS);
    expect(text()).not.toContain(`${PP}.creditsTitle`);
    await press(`${PP}.buy`);
    expect(text()).toContain(`${PP}.credits|4`);
    expect(text()).not.toContain(`${PP}.monthly`);
    await press(`${PP}.agree`);
    expect(orders[0]).toMatchObject({ product: 'credits', offerId: 'small' });
    await press('common.cancel');
    expect(orders.at(-1)).toMatchObject({ cancel: true });
    expect(text()).not.toContain(`${PP}.creditsTitle`);
    await press(`${PP}.buy`);
    expect(text()).toContain(`${PP}.agreeFirst`);
  });

  it('closes once paid', async () => {
    await mount(CREDITS);
    await press(`${PP}.buy`);
    await press(`${PP}.agree`);
    state = 'credited';
    await settle(4000);
    expect(toast.success).toHaveBeenCalledWith(`${PP}.creditsDone`);
    expect(text()).not.toContain(`${PP}.creditsTitle`);
  });

  it('is not offered when no pack is on sale', async () => {
    shop = { ...SHOP, offers: SHOP.offers.slice(0, 2) };
    await mount(CREDITS);
    expect(text()).not.toContain(`${PP}.buy`);
  });
});

describe("Alipay's payment page", () => {
  it('accepts only the known gateway even without URL.canParse', () => {
    vi.stubGlobal(
      'URL',
      Object.defineProperty(class extends URL {}, 'canParse', { value: undefined }),
    );
    expect(alipayForm(ALIPAY)).toEqual([
      ['charset', 'utf-8'],
      ['sign', 'a+b'],
    ]);
    expect(alipayForm('https://openapi.alipay.com.evil.example/gateway.do?a=1')).toBeUndefined();
    expect(alipayForm('nonsense')).toBeUndefined();
  });
});
