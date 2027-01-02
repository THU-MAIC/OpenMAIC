// @vitest-environment jsdom

/**
 * Server-backed settings components (`ServerSettingsGate`, `ProviderForm`,
 * `ChatGPTPlanAccount`, `CapabilityView`): error translation, write-only API key
 * handling, connection tests never leaking keys, and ChatGPT account lifecycle.
 */
import zhCN from '@/lib/i18n/locales/zh-CN.json';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options?.fallbackLng === false) {
        const found = key
          .split('.')
          .reduce<unknown>((group, name) => (group as Record<string, unknown>)?.[name], zhCN);
        return found ?? options.defaultValue;
      }
      return options ? [key, ...Object.values(options)].join('|') : key;
    },
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

const planAccount = vi.hoisted(() => ({
  current: undefined as
    | undefined
    | {
        status: { available: boolean; state: string; noticeAcknowledged: boolean } | null;
        statusFailed: boolean;
        loadStatus: () => unknown;
      },
}));
vi.mock('@/lib/chatgpt-plan/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chatgpt-plan/client')>();
  return {
    ...actual,
    useChatGPTPlanStatus: (offered: boolean) =>
      planAccount.current ?? actual.useChatGPTPlanStatus(offered),
  };
});
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), warning: vi.fn() }),
}));

import { ChatGPTPlanAccount } from '@/components/settings/chatgpt-plan-account';
import { ServerSettingsGate, applyErrorText } from '@/components/settings/server-settings';
import { applyErrorText as slotErrorText } from '@/components/settings/models/slot-meta';
import { groupOf, type CapabilityGroupId } from '@/components/settings/capability-groups';
import { CapabilityView } from '@/components/settings/capability-view';
import { ProviderForm } from '@/components/settings/provider-form';
import {
  createModelSettingsClient,
  type ApplyResult,
  type ModelSettingsChange,
  type ModelSettingsView,
  type PresetView,
  type ProviderView,
} from '@/lib/model-settings/client';

import {
  MODEL_SETTINGS_UPDATE_URL,
  MODEL_SETTINGS_URL,
  modelSettingsAnswer,
  modelSettingsReceipt,
} from '../helpers/model-settings-view';
import {
  chatPreset,
  compatiblePreset,
  makeView,
  workspaceProvider,
} from '../model-settings/fixtures';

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

const roots: Root[] = [];
afterEach(() => {
  planAccount.current = undefined;
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mount(element: ReactElement) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(element));
  return { render: (next: ReactElement) => act(() => root.render(next)) };
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((settle) => setTimeout(settle, 0));
    });
  }
}

function byName(name: string): HTMLElement {
  const found = document.body.querySelector<HTMLElement>(`[name="${name}"]`);
  if (!found) throw new Error(`No element named ${name}`);
  return found;
}

function byText(text: string, selector = 'button'): HTMLElement {
  const found = [...document.body.querySelectorAll<HTMLElement>(selector)].find((element) =>
    element.textContent?.includes(text),
  );
  if (!found) throw new Error(`No ${selector} with ${text}`);
  return found;
}

function click(element: HTMLElement) {
  act(() => {
    element.click();
  });
}

function type(element: HTMLElement, value: string) {
  const prototype =
    element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    );
  });
}

type Apply = (change: ModelSettingsChange, basis?: ModelSettingsView) => Promise<ApplyResult>;

function recordingApply(answer: (change: ModelSettingsChange) => ModelSettingsView) {
  const changes: ModelSettingsChange[] = [];
  const apply = vi.fn(async (change: ModelSettingsChange): Promise<ApplyResult> => {
    changes.push(change);
    return { ok: true, view: answer(change) };
  });
  return { apply, changes };
}

const chat = groupOf('chat');
/** A single service that takes a key, as most providers are. */
const service = { ...chatPreset, kind: 'single' as const };
const formProps = (view: ModelSettingsView, apply: Apply, entryId: string | null = 'acme') => ({
  view,
  apply,
  group: chat,
  part: chat.parts[0],
  entryId,
  onBack: vi.fn(),
  onMain: vi.fn(),
});
const submit = async () => {
  act(() => document.body.querySelector('form')!.requestSubmit());
  await flush();
};

describe('ServerSettingsGate and ProviderForm', () => {
  it('translates a failed settings read and keeps the server message out of the sentence', async () => {
    const client = createModelSettingsClient(async () =>
      Response.json(
        { error: { code: 'RUNTIME_UNAVAILABLE', message: 'Server diagnostic' } },
        { status: 503 },
      ),
    );
    const props = { client, children: vi.fn(() => null) };
    mount(createElement(ServerSettingsGate, props));
    await flush();
    expect(props.children).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(zhCN.errors.RUNTIME_UNAVAILABLE);
    expect(document.body.textContent).not.toContain('Server diagnostic');
  });

  it.each([applyErrorText, slotErrorText])('translates a refused settings change', (sentence) => {
    const refusal = { reason: 'failed', code: 'OWNER_BUSY', message: 'Server diagnostic' };
    const t = (key: string) => (key === 'errors.OWNER_BUSY' ? zhCN.errors.OWNER_BUSY : '');
    expect(sentence(refusal, t)).toBe(zhCN.errors.OWNER_BUSY);
  });

  it('saves nothing until Save, then the key, and uses the service', async () => {
    const provider = workspaceProvider('acme', service);
    const view = makeView({
      presets: [service],
      providers: [{ ...provider, key: { set: false } }],
    });
    const saved = makeView({ presets: [service], providers: [provider] });
    const { apply, changes } = recordingApply(() => saved);
    const props = formProps(view, apply);
    mount(createElement(ProviderForm, props));
    type(byName('chat-api-key-acme'), 'sk-new-key-1234');
    await flush();
    expect(changes).toEqual([]);
    await submit();
    expect(changes).toEqual([
      { kind: 'provider', id: 'acme', preset: 'acme', apiKey: 'sk-new-key-1234' },
    ]);
    expect(props.onBack).toHaveBeenCalledOnce();
  });

  it('keeps a typed key in the field when the server refuses it', async () => {
    const view = makeView({ providers: [workspaceProvider('acme')] });
    const apply = vi.fn(
      async (): Promise<ApplyResult> => ({ ok: false, reason: 'invalid', message: 'bad key' }),
    );
    const props = formProps(view, apply);
    mount(createElement(ProviderForm, props));
    const key = byName('chat-api-key-acme') as HTMLInputElement;
    type(key, 'sk-typed-0001');
    await submit();
    expect(key.value).toBe('sk-typed-0001');
    expect(props.onBack).not.toHaveBeenCalled();
  });

  it('shows a stored key only as its mask, and sends an empty one to remove it', async () => {
    const view = makeView({
      providers: [{ ...workspaceProvider('gateway', compatiblePreset), baseUrl: 'https://a.test' }],
    });
    view.providers[0].capabilities = { chat: { models: [{ id: 'm', name: 'M' }] } };
    const { apply, changes } = recordingApply(() => view);
    mount(createElement(ProviderForm, formProps(view, apply, 'gateway')));
    const key = byName('chat-api-key-gateway') as HTMLInputElement;
    expect(key.placeholder).toContain('settings.serverConfig.keyStoredPlaceholder|…abcd');
    click(byText('settings.serverConfig.removeKey'));
    await submit();
    expect(changes).toEqual([
      { kind: 'provider', id: 'gateway', preset: 'openai-compatible', apiKey: '' },
    ]);
  });

  it('sends no key with anything but the settings write', async () => {
    const view = makeView({ presets: [chatPreset], providers: [workspaceProvider('acme')] });
    const added = { ...view, revision: 1 };
    const calls: { url: string; init?: RequestInit }[] = [];
    let written = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === MODEL_SETTINGS_UPDATE_URL) {
        written = true;
        return Response.json(modelSettingsReceipt(1), { status: 202 });
      }
      if (url === MODEL_SETTINGS_URL) {
        return Response.json(modelSettingsAnswer(written ? added : view));
      }
      return Response.json({ message: 'Connection successful' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = createModelSettingsClient(fetchMock);
    await client.load();
    mount(createElement(ProviderForm, formProps(view, client.apply)));
    type(byName('chat-api-key-acme'), 'sk-secret-9876');
    click(byText('settings.serviceForm.saveAndTest'));
    await flush();
    await flush();

    const verify = calls.find((call) => call.url === '/api/v1/providers/acme/check');
    expect(JSON.parse(String(verify?.init?.body))).toEqual({
      capability: 'chat',
      model: 'acme-large',
    });
    for (const call of calls) {
      const isWrite = call.url === MODEL_SETTINGS_UPDATE_URL;
      const text = `${call.url} ${String(call.init?.body ?? '')} ${JSON.stringify(call.init?.headers ?? {})}`;
      if (!isWrite) {
        expect(text).not.toContain('sk-secret-9876');
        expect(text).not.toMatch(/apiKey|x-api-key/i);
      }
    }
    expect(calls.some((call) => String(call.init?.body ?? '').includes('sk-secret-9876'))).toBe(
      true,
    );
  });

  it('shows a provider under the name the workspace gave it', () => {
    const view = makeView({ providers: [{ ...workspaceProvider('qa'), name: 'QA Service' }] });
    const { apply } = recordingApply(() => view);
    mount(
      createElement(CapabilityView, {
        view,
        apply,
        group: chat,
        part: chat.parts[0],
        onPart: vi.fn(),
        onSwitch: vi.fn(),
        onBack: vi.fn(),
        onOpen: vi.fn(),
        onCustom: vi.fn(),
        onPlan: vi.fn(),
      }),
    );
    expect(document.body.querySelector('[data-testid="service-added-qa"]')?.textContent).toContain(
      'QA Service',
    );
  });
});

describe('ChatGPTPlanAccount', () => {
  it('shows the marked account recovery message when refreshing models fails', async () => {
    const messageKey = 'settings.chatgptPlan.usageLimit';
    vi.stubGlobal('fetch', async () =>
      Response.json(
        { error: { code: 'PROVIDER_ACTION_REQUIRED', message: 'In English', messageKey } },
        { status: 429 },
      ),
    );
    planAccount.current = {
      status: { available: true, state: 'connected', noticeAcknowledged: true },
      statusFailed: false,
      loadStatus: vi.fn(),
    };
    mount(createElement(ChatGPTPlanAccount, { save: vi.fn() }));
    click(byText('settings.chatgptPlan.refreshModels'));
    await flush();
    expect(document.body.textContent).toContain(messageKey);
    expect(document.body.textContent).not.toContain('In English');
  });

  it.each([
    ['denied', 'errorDenied'],
    ['expired', 'errorExpired'],
    ['failed', 'errorFailed'],
    ['account-mismatch', 'errorAccountMismatch'],
    ['sharing-disabled', 'sharingDisabled'],
    ['cancel', 'sharingDisabled'],
  ])(
    'ends a loopback retry whose account state does not change: %s',
    async (outcome, expectedMessage) => {
      vi.spyOn(window, 'open').mockReturnValue(null);
      const calls = vi.fn(async (path: string) =>
        Response.json(
          path.endsWith('/sign-in')
            ? {
                url: 'https://example.invalid/approve',
                attemptId: 'receipt',
                flow: 'browser',
                expiresAt: Date.now() + 60000,
              }
            : { outcome: outcome === 'cancel' ? 'cancelled' : outcome },
        ),
      );
      vi.stubGlobal('fetch', calls);
      const status = {
        available: true,
        state: 'sharing-disabled' as const,
        noticeAcknowledged: true,
      };
      planAccount.current = { status, statusFailed: false, loadStatus: vi.fn(async () => status) };
      mount(createElement(ChatGPTPlanAccount, { save: vi.fn() }));
      vi.useFakeTimers();
      try {
        await act(async () => {
          byText('settings.chatgptPlan.signInAgain').click();
        });
        expect(document.body.textContent).toContain('settings.chatgptPlan.waiting');
        if (outcome === 'cancel') {
          await act(async () => {
            byText('common.cancel').click();
          });
        } else {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(2000);
          });
        }
        expect(calls).toHaveBeenCalledWith(
          `/api/v1/plans/chatgpt-plan/sign-ins/receipt/${outcome === 'cancel' ? 'cancel' : 'check'}`,
          expect.objectContaining({ method: 'POST' }),
        );
        expect(document.body.textContent).not.toContain('settings.chatgptPlan.waiting');
        expect(document.body.textContent).toContain(`settings.chatgptPlan.${expectedMessage}`);
        if (outcome === 'cancel') {
          expect(document.body.textContent).not.toMatch(/settings\.chatgptPlan\.error/);
        }
      } finally {
        vi.useRealTimers();
        vi.mocked(window.open).mockRestore();
      }
    },
  );

  it('words a refused sign-in by message key, else reason, else code', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const status = { available: true, state: 'disconnected' as const, noticeAcknowledged: true };
    planAccount.current = { status, statusFailed: false, loadStatus: vi.fn(async () => status) };
    let error: Record<string, string> = {};
    vi.stubGlobal('fetch', async () => Response.json({ error }, { status: 502 }));
    mount(createElement(ChatGPTPlanAccount, { save: vi.fn() }));
    try {
      for (const [refusal, expected] of [
        [{ messageKey: 'settings.chatgptPlan.usageLimit' }, 'settings.chatgptPlan.usageLimit'],
        [{ reason: 'reauth-required' }, 'settings.chatgptPlan.reauthRequired'],
        [{}, zhCN.errors.UPSTREAM_ERROR],
      ] as const) {
        error = { code: 'UPSTREAM_ERROR', message: 'written by the server', ...refusal };
        click(byText('settings.chatgptPlan.signIn'));
        await flush();
        expect(document.querySelector('.text-destructive')?.textContent).toContain(expected);
        expect(document.body.textContent).not.toContain('written by the server');
      }
    } finally {
      vi.mocked(window.open).mockRestore();
    }
  });

  it('shows a failed welcome acknowledgement in place and still lets the user disconnect', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({}, { status: 503 })),
    );
    planAccount.current = {
      status: { available: true, state: 'connected', noticeAcknowledged: false },
      statusFailed: false,
      loadStatus: vi.fn(),
    };
    mount(createElement(ChatGPTPlanAccount, { save: vi.fn() }));
    const notice = () => document.querySelector('[data-testid="chatgpt-plan-notice"]');
    click(byText('settings.chatgptPlan.noticeAccept'));
    await flush();
    expect(notice()?.querySelector('[role="alert"]')?.textContent).toBe(
      'settings.chatgptPlan.errorFailed',
    );
    click(byText('common.close'));
    expect(notice()).toBeNull();
    // Disconnecting asks on the button itself: nothing is sent on the first press.
    click(byText('settings.tokenPlan.disconnect'));
    expect(byText('settings.quickAccess.confirmDisconnect')).toBeDefined();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('multi-host token plan endpoints (#2750)', () => {
  const arkPlanUrls = {
    chat: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    image: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    video: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    webSearch: 'https://open.feedcoopapi.com',
    tts: 'https://openspeech.bytedance.com/api/v3/plan/tts',
  };

  const arkPreset: PresetView = {
    id: 'volcengine-ark',
    name: '火山方舟 Agent Plan',
    kind: 'token-plan',
    capabilities: {
      chat: {
        registryId: 'doubao',
        models: [{ id: 'doubao-seed-2.1-pro', name: 'doubao-seed-2.1-pro' }],
      },
      image: {
        registryId: 'seedream',
        models: [{ id: 'doubao-seedream-5.0-pro', name: 'doubao-seedream-5.0-pro' }],
      },
      video: {
        registryId: 'seedance',
        models: [{ id: 'doubao-seedance-2.0-mini', name: 'doubao-seedance-2.0-mini' }],
      },
      webSearch: { registryId: 'doubao', models: [] },
      tts: { registryId: 'doubao-tts', models: [{ id: 'seed-tts-2.0', name: 'seed-tts-2.0' }] },
    },
    requiresBaseUrl: false,
    customEndpoint: false,
    recommended: {},
    capabilityBaseUrls: arkPlanUrls,
  };

  function arkView(extra?: Partial<ProviderView>): ModelSettingsView {
    return makeView({
      presets: [arkPreset],
      providers: [{ ...workspaceProvider('volcengine-ark', arkPreset), ...extra }],
    });
  }

  function arkForm(
    view: ModelSettingsView,
    apply: Apply,
    groupId: CapabilityGroupId,
    partIndex = 0,
  ) {
    const group = groupOf(groupId);
    return {
      view,
      apply,
      group,
      part: group.parts[partIndex],
      entryId: 'volcengine-ark',
      onBack: vi.fn(),
      onMain: vi.fn(),
    };
  }

  function unmount() {
    for (const root of roots.splice(0)) act(() => root.unmount());
  }

  it('shows the plan chat endpoint and no global API Host override', () => {
    const view = arkView();
    const { apply, changes } = recordingApply(() => view);
    mount(createElement(ProviderForm, arkForm(view, apply, 'chat')));

    expect(document.body.textContent).toContain(arkPlanUrls.chat);
    expect(document.body.textContent).not.toContain('https://ark.cn-beijing.volces.com/api/v3');
    expect(document.body.querySelector('input[name="base-url"]')).toBeNull();
    expect(document.body.textContent).toContain('settings.serverConfig.multiHostEndpoints');
    expect(changes.filter((change) => change.kind === 'provider' && 'baseUrl' in change)).toEqual(
      [],
    );
  });

  it('shows the plan image and video endpoints instead of the registry host', () => {
    const view = arkView();
    const { apply } = recordingApply(() => view);
    mount(createElement(ProviderForm, arkForm(view, apply, 'image')));
    expect(document.body.textContent).toContain(arkPlanUrls.image);
    expect(document.body.textContent).not.toContain('https://ark.cn-beijing.volces.com/api/v3');

    unmount();
    mount(createElement(ProviderForm, arkForm(view, apply, 'video')));
    expect(document.body.textContent).toContain(arkPlanUrls.video);
  });

  it('shows the plan TTS and web-search endpoints', () => {
    const view = arkView();
    const { apply } = recordingApply(() => view);
    mount(createElement(ProviderForm, arkForm(view, apply, 'voice')));
    expect(document.body.textContent).toContain(arkPlanUrls.tts);
    expect(document.body.textContent).not.toContain(
      'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
    );

    unmount();
    mount(createElement(ProviderForm, arkForm(view, apply, 'web')));
    expect(document.body.textContent).toContain(arkPlanUrls.webSearch);
  });

  it('keeps a single-host chat API Host field editable', () => {
    const view = makeView({ providers: [workspaceProvider('acme')] });
    const { apply } = recordingApply(() => view);
    mount(createElement(ProviderForm, formProps(view, apply)));
    expect(document.body.querySelector('input[name="base-url"]')).not.toBeNull();
  });

  it('refreshes the read-only URL after the server clears a stored override', () => {
    const override = 'https://1.1.1.1/v1';
    const withOverride = arkView({ baseUrl: override });
    const cleared = arkView();
    const { apply } = recordingApply(() => cleared);
    const panel = mount(createElement(ProviderForm, arkForm(withOverride, apply, 'chat')));
    expect(document.body.textContent).toContain(override);

    panel.render(createElement(ProviderForm, arkForm(cleared, apply, 'chat')));
    expect(document.body.textContent).toContain(arkPlanUrls.chat);
    expect(document.body.textContent).not.toContain(override);
  });

  it.each([
    ['kimi-coding-plan', 'https://api.kimi.com/coding/v1'],
    ['kimi-intl', 'https://api.kimi.ai/coding/v1'],
  ])('shows the Kimi Code search endpoint for %s, not /tools/search_pro', (presetId, baseUrl) => {
    const preset: PresetView = {
      id: presetId,
      name: 'Kimi',
      kind: 'token-plan',
      capabilities: {
        chat: {
          registryId: 'kimi',
          models: [{ id: 'kimi-for-coding', name: 'kimi-for-coding' }],
        },
        webSearch: { registryId: 'kimi', models: [] },
        webFetch: { registryId: 'kimi', models: [] },
      },
      requiresBaseUrl: false,
      customEndpoint: true,
      recommended: {},
      capabilityBaseUrls: { chat: baseUrl, webSearch: baseUrl, webFetch: baseUrl },
    };
    const view = makeView({
      presets: [preset],
      providers: [workspaceProvider(presetId, preset)],
    });
    const group = groupOf('web');
    const { apply } = recordingApply(() => view);
    mount(
      createElement(ProviderForm, {
        view,
        apply,
        group,
        part: group.parts[0],
        entryId: presetId,
        onBack: vi.fn(),
        onMain: vi.fn(),
      }),
    );
    const host = document.body.querySelector<HTMLInputElement>('input[name="base-url"]');
    expect(host?.placeholder).toBe(`${baseUrl}/search`);
    expect(document.body.textContent).not.toContain(`${baseUrl}/tools/search_pro`);
    expect(host?.placeholder).not.toContain('/tools/search_pro');
  });
});
