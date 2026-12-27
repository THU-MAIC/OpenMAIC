// @vitest-environment jsdom

/**
 * A plan connected by signing in, in the Token Plan panel: starting, waiting,
 * how it ends, the credits it shows, and connecting again. The server's
 * answers are scripted; the i18n hook returns keys.
 */
import zhCN from '@/lib/i18n/locales/zh-CN.json';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.fallbackLng === false
        ? key === 'errors.RUNTIME_UNAVAILABLE'
          ? zhCN.errors.RUNTIME_UNAVAILABLE
          : options.defaultValue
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

import { registryIdsFor } from '@/components/settings/service-display';
import { TokenPlanSettings } from '@/components/settings/token-plan-settings';
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import { modelSettingsClient } from '@/lib/model-settings/client';
import type { PlanQuota } from '@/lib/model-settings/plan-status';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { applyModelSettingsChange, modelSettingsView } from '@/lib/server/model-config/settings';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const tp = 'settings.tokenPlan';
const pa = 'settings.planAccount';

const roots: Root[] = [];
const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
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
      if (path.endsWith('/quota')) return Response.json(quota);
      // What the account can buy: plan-purchase-ui.test.ts.
      if (path.endsWith('/shop')) return Response.json({}, { status: 404 });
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
  act(() => root.render(createElement(TokenPlanSettings, { view, apply: vi.fn() })));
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
  [...document.body.querySelectorAll<HTMLElement>('button, a')].find((element) =>
    element.textContent?.includes(label),
  );
async function press(label: string) {
  const found = button(label);
  if (!found) throw new Error(`No button ${label}`);
  await act(async () => found.click());
  await settle();
}

describe('Token Plan → connecting by signing in', () => {
  it('opens the sign-in page, waits, and reads the settings again once connected', async () => {
    await mount(null);
    expect(document.body.querySelector('form')).toBeNull();
    await press(`${tp}.connectTitle|Olive`);
    expect(posts).toEqual([
      {
        path: '/api/v1/plans/olive/sign-in',
        body: { origin: window.location.origin, locale: 'zh-CN', slots: 'overwrite' },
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

  it('shows a code to enter, and asks no faster than the server says', async () => {
    start = CODE;
    await mount(null);
    await press(`${tp}.connectTitle|Olive`);
    expect(text()).toContain('BCDF-GHJK');
    expect(text()).toContain(`${pa}.waitingForCode|15`);
    await settle(4000);
    expect(posts).toHaveLength(1);
    await settle(1000);
    expect(posts).toHaveLength(2);
  });

  it('cancels, unless the account was approved already', async () => {
    await mount(null);
    await press(`${tp}.connectTitle|Olive`);
    await press('common.cancel');
    expect(posts.at(-1)!.path).toBe('/api/v1/plans/olive/sign-ins/a1/cancel');
    // Still pending: the approval is being saved, so the page keeps waiting.
    expect(text()).toContain('settings.chatgptPlan.waiting');
    outcome = 'cancelled';
    await press('common.cancel');
    expect(toast.info).toHaveBeenCalledWith(`${pa}.cancelled`);
    expect(button(`${tp}.connectTitle|Olive`)).toBeDefined();
  });

  it('goes on asking after a lost connection, and stops when the page is closed', async () => {
    await mount(null);
    await press(`${tp}.connectTitle|Olive`);
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await settle(2000);
    expect(text()).toContain('settings.chatgptPlan.waiting');
    await settle(2000);
    expect(posts.at(-1)!.path).toBe('/api/v1/plans/olive/sign-ins/a1/check');
    const asked = posts.length;
    act(() => roots.pop()!.unmount());
    await settle(20_000);
    expect(posts).toHaveLength(asked);
  });

  it('closes the tab it opened when the sign-in cannot start', async () => {
    start = undefined;
    await mount(null);
    await press(`${tp}.connectTitle|Olive`);
    expect(tab.close).toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(`${pa}.retry`);
  });

  it('explains an unavailable Runtime when connecting Olive', async () => {
    await mount(null);
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json(
        { error: { code: 'RUNTIME_UNAVAILABLE', message: 'Server diagnostic' } },
        { status: 503 },
      ),
    );
    await press(`${tp}.connectTitle|Olive`);
    expect(tab.close).toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(zhCN.errors.RUNTIME_UNAVAILABLE);
  });

  it('asks before replacing the models in use, and passes the choice on', async () => {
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
    await press('Olive');
    await press(`${tp}.connectTitle|Olive`);
    expect(posts).toEqual([]);
    await press(`${tp}.applyKeep`);
    expect(posts[0]).toMatchObject({
      path: '/api/v1/plans/olive/sign-in',
      body: { slots: 'keep' },
    });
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

describe('Token Plan → a plan connected by signing in', () => {
  const credits = (remaining: string, extra?: string): PlanQuota => ({
    status: 'credits',
    week: { remaining, limit: '1000' },
    ...(extra ? { extra } : {}),
  });

  it('shows the credits as given, and no key', async () => {
    quota = credits('<1', '200');
    await mount(await connected());
    expect(text()).toContain(`${tp}.creditsWeek <1`);
    expect(text()).toContain(' / 1000');
    expect(text()).toContain(`${tp}.creditsExtraNote`);
    expect(button(`${tp}.updateKey`)).toBeUndefined();
    expect(text()).not.toContain(`${tp}.keyLabel`);
  });

  it.each([
    ['the extra credits once the week is used up', credits('0', '200'), `${tp}.creditsExtra 200`],
    ['that everything is used up', credits('0', '0'), `${tp}.creditsUsedUp`],
    ['an account without a subscription', { status: 'no-subscription' }, `${tp}.noSubscription`],
  ] as const)('shows %s', async (_, answer, expected) => {
    quota = answer;
    await mount(await connected());
    expect(text()).toContain(expected);
  });

  it('links to the subscription page once', async () => {
    quota = { status: 'no-subscription' };
    await mount(await connected());
    const links = [...document.body.querySelectorAll('a')].filter((link) =>
      link.textContent?.includes(`${tp}.subscriptionLink`),
    );
    expect(links).toHaveLength(1);
  });

  it.each([
    ['the service refuses', { status: 'expired' } as const, []],
    ['no longer opens', { status: 'unavailable' } as const, ['olive']],
  ])(
    'offers to connect again with a credential that %s, keeping the models',
    async (_, answer, unreadable) => {
      quota = answer;
      await mount(await connected(), unreadable);
      expect(text()).toContain(`${pa}.expiredHint|Olive`);
      expect(text()).not.toContain(`${tp}.quotaTitle`);
      await press(`${pa}.reconnect`);
      expect(posts[0]).toMatchObject({
        path: '/api/v1/plans/olive/sign-in',
        body: { slots: 'keep' },
      });
    },
  );
});
