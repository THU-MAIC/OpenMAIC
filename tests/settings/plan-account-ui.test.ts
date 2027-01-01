// @vitest-environment jsdom

/**
 * Olive in the redesigned Models and services panel:
 * - OAuth scope narrowed to `model:invoke subscription:read` (no `subscription:purchase`)
 * - Browser redirect and device-code sign-in flows, polling, cancel, errors, conflict prompt
 * - Connected status strip and Manage dialog: combined remaining credits, no-subscription,
 *   external subscription link (`https://platform.cogevol.com/subscription`, new tab),
 *   adjacent Refresh button, Disconnect, and expired/reconnect
 * - Deployment opt-out (`allowAccountPlans: false`) hides Olive while preserving BYOK
 */
import zhCN from '@/lib/i18n/locales/zh-CN.json';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sentences: Record<string, string> = {
  'errors.RUNTIME_UNAVAILABLE': zhCN.errors.RUNTIME_UNAVAILABLE,
  'errors.COOKIES_NOT_KEPT': zhCN.errors.COOKIES_NOT_KEPT,
};
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.fallbackLng === false
        ? (sentences[key] ?? options.defaultValue)
        : options
          ? [key, ...Object.values(options)].join('|')
          : key,
    locale: 'zh-CN',
    setLocale: () => {},
  }),
}));

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

import { ModelServicesPanel } from '@/components/settings/model-services';
import { registryIdsFor } from '@/components/settings/service-display';
import { OLIVE_ORIGIN } from '@/lib/config/olive';
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import { TOKEN_PLAN_PRESETS } from '@/lib/config/token-plan-presets';
import { modelSettingsClient } from '@/lib/model-settings/client';
import type { PlanQuota } from '@/lib/model-settings/plan-status';
import { authorizationUrl } from '@/lib/server/plan-accounts/oauth';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { applyModelSettingsChange, modelSettingsView } from '@/lib/server/model-config/settings';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= function () {};
});

const tp = 'settings.tokenPlan';
const pa = 'settings.planAccount';
const ov = 'settings.olive';
const card = () => document.body.querySelector<HTMLElement>('li[data-testid="quick-card-olive"]');
/** The whole card is one button: it connects, or opens the menu of a connected Olive. */
async function pressCard() {
  await act(async () => document.getElementById('quick-card-olive')!.click());
  await settle();
}

const roots: Root[] = [];
const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
let quotaCalls = 0;
let quota: PlanQuota;
let start: Record<string, unknown> | undefined;
let outcome: string;
let tab: { opener: unknown; location: { href: string }; close: ReturnType<typeof vi.fn> };

const BROWSER = { flow: 'browser', attemptId: 'a1', url: 'https://plan.example.com/authorize' };
const CODE = {
  flow: 'code',
  attemptId: 'a1',
  url: 'https://plan.example.com/device',
  userCode: 'BCDF-GHJK',
  interval: 5,
};

beforeEach(() => {
  vi.useFakeTimers();
  posts.length = 0;
  quotaCalls = 0;
  quota = { status: 'unavailable' };
  start = BROWSER;
  outcome = 'pending';
  tab = { opener: window, location: { href: '' }, close: vi.fn() };
  vi.stubGlobal(
    'open',
    vi.fn(() => tab),
  );
  setDeploymentConfigForTests({ layer: null, legacy: false, notices: [] });
  vi.spyOn(modelSettingsClient, 'load').mockResolvedValue(undefined as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/quota')) {
        quotaCalls += 1;
        return Response.json(quota);
      }
      posts.push({ path, body: init?.body ? JSON.parse(String(init.body)) : {} });
      if (path.endsWith('/sign-in')) {
        return start
          ? Response.json({ ...start, expiresAt: Date.now() + 15 * 60_000 })
          : Response.json({}, { status: 502 });
      }
      return Response.json({ outcome });
    }),
  );
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  setDeploymentConfigForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

async function mount(config: ModelConfigFile | null, unreadableSecrets: string[] = []) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const view = modelSettingsView(config ? { config, revision: 1, unreadableSecrets } : null);
  act(() => root.render(createElement(ModelServicesPanel, { view, apply: vi.fn() })));
  await settle();
}

const connected = () =>
  applyModelSettingsChange(null, {
    kind: 'provider',
    id: 'olive',
    preset: tokenPlanPresetId('olive'),
    apiKey: 'account-token',
  });

const text = () => document.body.textContent ?? '';
const button = (label: string) =>
  [...document.body.querySelectorAll<HTMLElement>('button, a')].find(
    (element) =>
      element.textContent?.includes(label) || element.getAttribute('aria-label')?.includes(label),
  );
async function press(label: string) {
  const found = button(label);
  if (!found) throw new Error(`No button ${label}`);
  await act(async () => found.click());
  await settle();
}

/** The open panel says why, offers both ways on, and waits for nothing. */
function expectFailed(message: string) {
  const panel = document.body.querySelector('[data-testid="quick-panel"]');
  expect(panel?.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(panel?.querySelector('.animate-spin')).toBeNull();
  expect(panel?.textContent).not.toContain(`${ov}.opening`);
  expect(button('settings.skills.retry')).toBeDefined();
  expect(button(`${pa}.useCode`)).toBeDefined();
  expect(toast.error).not.toHaveBeenCalled();
}

describe('Olive OAuth scope', () => {
  it('requests only model:invoke and subscription:read without subscription:purchase', () => {
    const olive = TOKEN_PLAN_PRESETS.find((plan) => plan.id === 'olive');
    expect(olive?.account?.scope).toBe('model:invoke subscription:read');
    expect(olive?.account?.scope).not.toContain('subscription:purchase');

    const url = new URL(
      authorizationUrl(olive!.account!, {
        redirectUri: 'http://127.0.0.1:3000/oauth/olive/callback',
        state: 'state-1',
        verifier: 'verifier-1',
      }),
    );
    expect(url.searchParams.get('scope')).toBe('model:invoke subscription:read');
  });
});

describe('Olive → connecting by signing in', () => {
  it('opens the sign-in page from the card, waits, and reloads settings once connected', async () => {
    await mount(null);
    expect(card()?.dataset.connected).toBeUndefined();
    // Whose service it is belongs to the menu, not to the page.
    expect(text()).not.toContain(`${ov}.attribution`);
    await pressCard();
    expect(posts).toEqual([
      {
        path: '/api/v1/plans/olive/sign-in',
        body: { origin: window.location.origin, locale: 'zh-CN', slots: 'keep' },
      },
    ]);
    expect(tab.location.href).toBe(BROWSER.url);
    expect(tab.opener).toBeNull();
    expect(text()).toContain('settings.chatgptPlan.waiting');

    await settle(2000);
    expect(text()).toContain('settings.chatgptPlan.waiting');
    outcome = 'connected';
    await settle(2000);
    expect(toast.success).toHaveBeenCalledWith(`${pa}.connected|Olive`);
    expect(modelSettingsClient.load).toHaveBeenCalledWith({ fresh: true });
  });

  it('shows a device code to enter and polls at the interval the server specifies', async () => {
    start = CODE;
    await mount(null);
    await pressCard();
    expect(text()).toContain('BCDF-GHJK');
    expect(text()).toContain(`${pa}.waitingForCode|15`);
    await settle(4000);
    expect(posts).toHaveLength(1);
    await settle(1000);
    expect(posts).toHaveLength(2);
  });

  it('cancels, unless the account was approved already', async () => {
    await mount(null);
    await pressCard();
    await press('common.cancel');
    expect(posts.at(-1)!.path).toBe('/api/v1/plans/olive/sign-ins/a1/cancel');
    expect(text()).toContain('settings.chatgptPlan.waiting');
    outcome = 'cancelled';
    await press('common.cancel');
    expect(toast.info).toHaveBeenCalledWith(`${pa}.cancelled`);
  });

  it('closes the tab it opened when the sign-in cannot start', async () => {
    start = undefined;
    await mount(null);
    await pressCard();
    expect(tab.close).toHaveBeenCalled();
    expectFailed(`${pa}.retry`);
  });

  it('starts again from the failure, or with a code instead', async () => {
    start = undefined;
    await mount(null);
    await pressCard();
    start = BROWSER;
    await press('settings.skills.retry');
    expect(text()).toContain('settings.chatgptPlan.waiting');
    expect(document.body.querySelector('[role="alert"]')).toBeNull();

    // The page that comes back does not work out: the code needs no origin.
    start = CODE;
    await press(`${pa}.useCode`);
    expect(posts.at(-1)).toEqual({
      path: '/api/v1/plans/olive/sign-in',
      body: { locale: 'zh-CN', slots: 'keep' },
    });
    expect(text()).toContain('BCDF-GHJK');
    expect(window.open).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['failed', `${pa}.retry`],
    ['denied', `${pa}.cancelled`],
    ['expired', 'settings.chatgptPlan.errorExpired'],
  ])('says so in the panel when a waiting sign-in ends as %s', async (ended, message) => {
    start = CODE;
    await mount(null);
    await pressCard();
    outcome = ended;
    await settle(5000);
    expectFailed(message);
    expect(text()).not.toContain('BCDF-GHJK');
  });

  it('gives up a start that gets no answer', async () => {
    await mount(null);
    vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {}));
    await pressCard();
    expect(text()).toContain(`${ov}.opening`);
    await settle(30_000);
    expect(tab.close).toHaveBeenCalled();
    expectFailed(`${pa}.retry`);
  });

  it('drops a start whose panel was closed, and ends the attempt that answers late', async () => {
    let answer!: (response: Response) => void;
    await mount(null);
    vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await pressCard();
    await press('common.close');
    expect(document.body.querySelector('[data-testid="quick-panel"]')).toBeNull();
    answer(Response.json({ ...BROWSER, expiresAt: Date.now() + 60_000 }));
    await settle();
    expect(tab.close).toHaveBeenCalled();
    expect(posts.at(-1)!.path).toBe('/api/v1/plans/olive/sign-ins/a1/cancel');
    await pressCard();
    expect(text()).toContain('settings.chatgptPlan.waiting');
  });

  it('explains an unavailable Runtime when connecting Olive', async () => {
    await mount(null);
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json(
        { error: { code: 'RUNTIME_UNAVAILABLE', message: 'Server diagnostic' } },
        { status: 503 },
      ),
    );
    await pressCard();
    expect(tab.close).toHaveBeenCalled();
    expectFailed(zhCN.errors.RUNTIME_UNAVAILABLE);
  });

  it('says that the browser keeps no cookies here, instead of an expired sign-in', async () => {
    await mount(null);
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ error: { code: 'COOKIES_NOT_KEPT', message: 'x' } }, { status: 409 }),
    );
    await pressCard();
    expectFailed(zhCN.errors.COOKIES_NOT_KEPT);
    expect(text()).not.toContain('settings.chatgptPlan.errorExpired');
    // Nothing was started, so nothing is asked for.
    await settle(10_000);
    expect(posts).toEqual([]);
  });

  it('keeps waiting for a code while the server says pending, and through a lost answer', async () => {
    start = CODE;
    await mount(null);
    await pressCard();
    await settle(5000);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await settle(15_000);
    expect(text()).toContain('BCDF-GHJK');
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps the models in use when a workspace with its own key connects', async () => {
    let config = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'ds',
      preset: 'deepseek',
      apiKey: 'sk-ds-key-0001',
    });
    config = await applyModelSettingsChange(config, {
      kind: 'slots',
      set: { llm: 'ds:deepseek-v4-pro' },
    });
    await mount(config);
    await pressCard();
    expect(posts[0]).toMatchObject({
      path: '/api/v1/plans/olive/sign-in',
      body: { slots: 'keep' },
    });
  });

  it('hides Olive completely when deployment sets allowAccountPlans: false', async () => {
    setDeploymentConfigForTests({
      layer: { source: 'deployment', config: { allowUserKeys: true, allowAccountPlans: false } },
      legacy: false,
      notices: [],
    });
    await mount(null);
    expect(card()).toBeNull();
    // All six capability rows remain available for BYOK setup.
    expect(document.body.querySelectorAll('[data-testid^="settings-capability-"]')).toHaveLength(6);
  });
});

describe('Model Services', () => {
  it.each(['webSearch', 'webFetch', 'tts'] as const)(
    'does not offer the services of an account plan by themselves: %s',
    (capability) => {
      const ids = registryIdsFor(modelSettingsView(null), capability);
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.filter((id) => id.startsWith('olive'))).toEqual([]);
    },
  );
});

describe('Olive → connected card and its menu', () => {
  const credits = (remaining: string, extra?: string, limit = '5000'): PlanQuota => ({
    status: 'credits',
    week: { remaining, limit, resetsAt: '2027-01-04T00:00:00Z' },
    ...(extra ? { extra } : {}),
  });

  it('merges weekly and extra credits into remaining credits, hides limit/meter and attribution, and keeps subscription link, Refresh, and Disconnect', async () => {
    quota = credits('4508', '5000', '5000');
    await mount(await connected());
    expect(card()?.dataset.connected).toBe('');
    expect(text()).toContain('9508');

    await pressCard();
    const menu = document.body.querySelector<HTMLElement>('[data-testid="olive-menu"]');
    expect(menu).not.toBeNull();
    const header = menu!.firstElementChild as HTMLElement;
    expect(header.children).toHaveLength(2);
    expect(header.children[0]!.textContent).toContain(`${tp}.remainingCredits`);
    expect(header.children[0]!.textContent).toContain(`${tp}.quotaResetsAt`);
    expect(header.children[1]!.textContent).toContain('9508');
    expect(menu!.textContent).not.toContain(`${tp}.creditsOf`);
    expect(menu!.textContent).not.toContain(`${tp}.leftExtra`);
    expect(menu!.textContent).not.toContain(`${ov}.attribution`);
    expect(menu!.textContent).not.toContain('planPurchase');
    expect(menu!.querySelector('.bg-\\(--settings-ok\\)')).toBeNull();

    const link = document.body.querySelector<HTMLAnchorElement>(
      '[data-testid="olive-subscription-link"]',
    );
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe(`${OLIVE_ORIGIN}/subscription`);
    expect(link!.getAttribute('target')).toBe('_blank');
    expect(link!.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link!.textContent).toContain(`${ov}.manageSubscription`);

    const before = quotaCalls;
    const refresh = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="olive-refresh-quota"]',
    );
    expect(refresh).not.toBeNull();
    await act(async () => refresh!.click());
    await settle();
    expect(quotaCalls).toBe(before + 1);
    expect(button(`${tp}.disconnect`)).toBeDefined();
  });

  it('shows the weekly limit and meter when no extra credits are stacked', async () => {
    quota = credits('4508', undefined, '5000');
    await mount(await connected());
    expect(text()).toContain('4508');

    await pressCard();
    const menu = document.body.querySelector<HTMLElement>('[data-testid="olive-menu"]');
    expect(menu!.textContent).toContain('4508');
    expect(menu!.textContent).toContain(`${tp}.creditsOf|5000`);
    expect(menu!.textContent).toContain(`${tp}.remainingCredits`);
    expect(menu!.textContent).not.toContain(`${ov}.attribution`);
    expect(menu!.querySelector('[style*="width:"]')).not.toBeNull();
  });

  it('handles sub-1 weekly credits plus extra credits cleanly', async () => {
    quota = credits('<1', '200', '1000');
    await mount(await connected());
    expect(text()).toContain('200');

    await pressCard();
    const menu = document.body.querySelector<HTMLElement>('[data-testid="olive-menu"]');
    expect(menu!.textContent).toContain('200');
    expect(menu!.textContent).toContain(`${tp}.remainingCredits`);
    expect(menu!.textContent).not.toContain(`${tp}.creditsOf`);
  });

  it('links directly to the Olive subscription page when unsubscribed or out of credits', async () => {
    quota = { status: 'no-subscription' };
    await mount(await connected());
    expect(text()).toContain(`${tp}.notSubscribed`);
    await pressCard();
    const link = document.body.querySelector<HTMLAnchorElement>(
      '[data-testid="olive-subscription-link"]',
    );
    expect(link?.getAttribute('href')).toBe(`${OLIVE_ORIGIN}/subscription`);
    expect(document.body.querySelector('[data-testid="olive-refresh-quota"]')).not.toBeNull();
  });

  it.each([
    ['the service refuses', { status: 'expired' } as const, []],
    ['no longer opens', { status: 'unavailable' } as const, ['olive']],
  ])(
    'offers to reconnect under the card when a credential %s, keeping the models',
    async (_, answer, unreadable) => {
      quota = answer;
      await mount(await connected(), unreadable);
      expect(card()?.dataset.connected).toBeUndefined();
      expect(card()?.textContent).toContain(`${pa}.expired`);
      await pressCard();
      expect(posts).toEqual([]);
      expect(text()).toContain(`${pa}.expiredHint|Olive`);
      await press(`${pa}.reconnect`);
      expect(posts[0]).toMatchObject({
        path: '/api/v1/plans/olive/sign-in',
        body: { slots: 'keep' },
      });
    },
  );
});
