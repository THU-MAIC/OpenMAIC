// @vitest-environment jsdom

/**
 * The settings panels (Token Plan, Model Services, Course Model) on the
 * server's model configuration, driven through their components: what each
 * action sends to the Runtime's model settings, what the server's locks disable, and
 * that no other request carries a key.
 *
 * The i18n hook returns keys (with interpolated values appended) and the
 * select primitive renders as a native <select>, so the flows can be driven
 * without a layout engine. Popovers and switches render for real.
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

// The account panel reads the shared ChatGPT status; a test can supply it.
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

vi.mock('@/components/ui/select', async () => {
  const { createElement: h, Fragment } = await import('react');
  type Props = { children?: React.ReactNode };
  return {
    Select: ({
      value,
      onValueChange,
      disabled,
      children,
    }: Props & {
      value?: string;
      disabled?: boolean;
      onValueChange?: (value: string) => void;
    }) =>
      h(
        'select',
        {
          value: value ?? '',
          disabled,
          onChange: (event: { target: { value: string } }) => onValueChange?.(event.target.value),
        },
        h('option', { value: '' }),
        children,
      ),
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: ({ children }: Props) => h(Fragment, null, children),
    SelectGroup: ({ children }: Props) => h(Fragment, null, children),
    SelectLabel: () => null,
    SelectItem: ({ value, children }: Props & { value: string }) =>
      h('option', { value }, children),
  };
});

import { GenerationToolbar } from '@/components/generation/generation-toolbar';
import { ChatGPTPlanAccount } from '@/components/settings/chatgpt-plan-account';
import { ServerSettingsGate, applyErrorText } from '@/components/settings/server-settings';
import { applyErrorText as slotErrorText } from '@/components/settings/models/slot-meta';
import { lineText } from '@/components/settings/models/station-text';
import { ModelServicesPanel } from '@/components/settings/model-services';
import { ModelMap } from '@/components/settings/models/model-map';
import { SlotPicker } from '@/components/settings/models/slot-picker';
import { llmPickerGroups } from '@/components/settings/use-llm-picker-groups';
import { ProviderConfigPanel } from '@/components/settings/provider-config-panel';
import { TokenPlanSettings } from '@/components/settings/token-plan-settings';
import { TTSSettings } from '@/components/settings/tts-settings';
import {
  createModelSettingsClient,
  modelSettingsClient,
  type ApplyResult,
  type ModelSettingsChange,
  type ModelSettingsView,
  type PresetView,
} from '@/lib/model-settings/client';
import { serviceEntries } from '@/lib/model-settings/services';

import {
  MODEL_SETTINGS_UPDATE_URL,
  MODEL_SETTINGS_URL,
  modelSettingsAnswer,
  modelSettingsReceipt,
} from '../helpers/model-settings-view';
import { chatPreset, makeView, withLlm, workspaceProvider } from '../model-settings/fixtures';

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
function unmountAll() {
  for (const root of roots.splice(0)) act(() => root.unmount());
}
afterEach(() => {
  planAccount.current = undefined;
  unmountAll();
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

function byLabel(label: string): HTMLElement {
  const found = document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`No element labelled ${label}`);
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

/** Type into a React-controlled field. */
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

function blur(element: HTMLElement) {
  act(() => {
    element.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

/** An apply that records each change and answers with the view it is given per call. */
function recordingApply(answer: (change: ModelSettingsChange) => ModelSettingsView) {
  const changes: ModelSettingsChange[] = [];
  const apply = vi.fn(async (change: ModelSettingsChange): Promise<ApplyResult> => {
    changes.push(change);
    return { ok: true, view: answer(change) };
  });
  return { apply, changes };
}

/** Pick a model in an open picker (or the follow row) by its visible text. */
function pickInPopover(text: string) {
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="button"], button')].find(
    (element) => element.textContent?.trim().startsWith(text),
  );
  if (!option) throw new Error(`No option ${text}`);
  click(option);
}

describe('Model Services → provider changes', () => {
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

  it('keeps the server diagnostic off an invalid model card', () => {
    const view = makeView();
    const slot = {
      ...view.slots[0]!,
      effective: { status: 'invalid' as const, message: 'Server diagnostic' },
    };
    expect(lineText(view, slot, (key) => key)).toMatchObject({
      value: 'settings.modelSettings.card.invalid',
      source: '',
    });
  });

  it.each([applyErrorText, slotErrorText])('translates a refused settings change', (sentence) => {
    const refusal = { reason: 'failed', code: 'OWNER_BUSY', message: 'Server diagnostic' };
    const t = (key: string) => (key === 'errors.OWNER_BUSY' ? zhCN.errors.OWNER_BUSY : '');
    expect(sentence(refusal, t)).toBe(zhCN.errors.OWNER_BUSY);
  });

  it("saves a service's key as a workspace provider and fills the empty default model", async () => {
    const view = makeView();
    const added = { ...view, providers: [workspaceProvider('acme')] };
    const { apply, changes } = recordingApply((change) =>
      change.kind === 'provider' ? added : added,
    );
    const entry = serviceEntries(view, 'chat', ['acme'])[0];
    expect(entry).toMatchObject({ id: 'acme', state: 'available' });
    mount(createElement(ProviderConfigPanel, { view, apply, entry }));

    const key = byLabel('llm-api-key-acme');
    type(key, 'sk-new-key-1234');
    blur(key);
    await flush();

    expect(changes).toEqual([
      { kind: 'provider', id: 'acme', preset: 'acme', apiKey: 'sk-new-key-1234' },
      // The new provider fills the root slots of what it serves that have nothing set.
      { kind: 'slots', set: { llm: 'acme:acme-large', tts: 'acme:acme-voice', webSearch: 'acme' } },
    ]);
  });

  it('keeps a typed key in the field when the server refuses it, and clears it once saved', async () => {
    const view = makeView();
    const answers: ApplyResult[] = [
      { ok: false, reason: 'invalid', message: 'bad key' },
      { ok: true, view: { ...view, providers: [workspaceProvider('acme')] } },
      { ok: true, view: { ...view, providers: [workspaceProvider('acme')] } },
    ];
    const apply = vi.fn(async () => answers.shift()!);
    const entry = serviceEntries(view, 'chat', ['acme'])[0];
    mount(createElement(ProviderConfigPanel, { view, apply, entry }));

    const key = byLabel('llm-api-key-acme') as HTMLInputElement;
    type(key, 'sk-typed-0001');
    blur(key);
    await flush();
    expect(key.value).toBe('sk-typed-0001');
    blur(key);
    await flush();
    expect(key.value).toBe('');
  });

  it('keeps a stored key write-only: replace sends the new one, remove sends an empty one', async () => {
    const view = makeView({ providers: [workspaceProvider('acme')] });
    const { apply, changes } = recordingApply(() => view);
    const entry = serviceEntries(view, 'chat', ['acme'])[0];
    mount(createElement(ProviderConfigPanel, { view, apply, entry }));

    // The mask is shown, never the key.
    expect(document.body.textContent).toContain('settings.serverConfig.keyStored|…abcd');
    click(byText('settings.serverConfig.removeKey'));
    await flush();
    expect(changes).toEqual([{ kind: 'provider', id: 'acme', preset: 'acme', apiKey: '' }]);
  });

  it('shows the marked account recovery message when refreshing the ChatGPT models', async () => {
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
    mount(
      createElement(ChatGPTPlanAccount, {
        save: vi.fn(),
      }),
    );
    click(byText('settings.chatgptPlan.refreshModels'));
    await flush();
    expect(document.body.textContent).toContain(messageKey);
    expect(document.body.textContent).not.toContain('In English');
  });

  it('offers the ChatGPT account only on the international Token Plan page', async () => {
    const view = makeView({
      presets: [
        { ...chatPreset, id: 'tokendance', name: 'TokenDance' },
        {
          ...chatPreset,
          id: 'chatgpt-plan',
          name: 'ChatGPT plan',
          capabilities: { chat: { models: [] } },
        },
      ],
    });
    let state = 'disconnected';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ available: true, state, noticeAcknowledged: true })),
    );
    const { apply } = recordingApply(() => view);
    const panel = mount(
      createElement(ModelServicesPanel, { view, apply, tab: 'providers', onTabChange: () => {} }),
    );
    expect(document.body.textContent).toContain('OpenAI');
    expect(document.body.textContent).not.toContain('ChatGPT');
    panel.render(createElement(TokenPlanSettings, { view, apply }));
    await flush();
    click(byText('settings.providerLinks.domestic'));
    expect(document.querySelector('[role="tablist"]')?.textContent).toContain('TokenDance');
    expect(document.querySelector('[role="tabpanel"]')?.textContent).not.toContain(
      'settings.chatgptPlan.signIn',
    );
    click(byText('settings.providerLinks.international'));
    await flush();
    expect(document.body.textContent).toContain('settings.chatgptPlan.signIn');
    expect(document.body.textContent).toContain('settings.tokenPlan.capLlm');
    expect(document.body.textContent).not.toContain('settings.tokenPlan.capImage');
    expect(document.querySelector('input[type="password"]')).toBeNull();
    for (state of ['connected', 'reauth-required', 'sharing-disabled', 'disconnected']) {
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await flush();
      const tab = document.querySelector('[role="tab"][aria-selected="true"]');
      const statusKey =
        state === 'connected'
          ? 'settings.tokenPlan.statusConnected'
          : 'settings.tokenPlan.statusNotConnected';
      expect(tab?.textContent).toContain(statusKey);
      expect(document.querySelector('[role="tabpanel"]')?.textContent).toContain(statusKey);
    }
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'sign-in and refresh only save account models (existing default: %s)',
    async (hasDefault) => {
      const preset: PresetView = {
        ...chatPreset,
        id: 'chatgpt-plan',
        name: 'ChatGPT plan',
        kind: 'single',
        capabilities: { chat: { models: [] } },
        recommended: {},
      };
      const initial = makeView({ presets: [preset] });
      const view = hasDefault ? withLlm(initial, 'other:chosen') : initial;
      const offered = { id: 'solar', name: 'Solar', contextWindow: 120000 };
      const provider = {
        ...workspaceProvider(preset.id, preset),
        capabilities: { chat: { models: [offered] } },
      };
      const { apply, changes } = recordingApply(() => ({ ...view, providers: [provider] }));
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      let connected = false;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path.endsWith('/sign-in'))
          return Response.json({
            url: 'https://example.invalid/approve',
            attemptId: 'receipt',
            flow: 'paste',
            expiresAt: Date.now() + 60000,
          });
        if (path.endsWith('/complete-sign-in')) {
          connected = true;
          return Response.json({ outcome: 'connected' });
        }
        if (path.includes('/models')) return Response.json({ models: [offered] });
        return Response.json({
          available: true,
          state: connected ? 'connected' : 'disconnected',
          noticeAcknowledged: true,
        });
      });
      try {
        mount(createElement(TokenPlanSettings, { view, apply }));
        await flush();
        click(byText('settings.chatgptPlan.signIn'));
        await flush();
        type(
          byLabel('settings.chatgptPlan.returnAddress'),
          'http://127.0.0.1:1455/auth/callback?code=example',
        );
        click(byText('settings.chatgptPlan.pasteSubmit'));
        await flush();
        click(byText('settings.chatgptPlan.refreshModels'));
        await flush();
        expect(changes).toHaveLength(2);
        for (const change of changes)
          expect(change).toMatchObject({
            kind: 'provider',
            id: 'chatgpt-plan',
            models: ['solar'],
            modelContextWindows: { solar: 120000 },
          });
      } finally {
        open.mockRestore();
      }
    },
  );

  it('warns when upstream revocation is unconfirmed and explicitly confirms a registration change', async () => {
    const { toast } = await import('sonner');
    let state = 'reauth-required';
    let registered = true;
    const fetchMock = vi.fn(async (path: string) => {
      if (path.endsWith('/disconnect')) {
        state = 'disconnected';
        return Response.json({ revoked: false });
      }
      if (path.endsWith('/forget-registration')) registered = false;
      return Response.json({
        available: true,
        state,
        noticeAcknowledged: true,
        canForgetRegistration: state === 'disconnected' && registered,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const view = makeView({
      presets: [{ ...chatPreset, id: 'chatgpt-plan', capabilities: { chat: { models: [] } } }],
    });
    mount(createElement(TokenPlanSettings, { view, apply: recordingApply(() => view).apply }));
    await flush();
    click(byText('settings.tokenPlan.disconnect'));
    const dialogAction = () =>
      document.querySelector<HTMLElement>('[role="alertdialog"] button:last-child')!;
    click(dialogAction());
    await flush();
    expect(toast.warning).toHaveBeenCalledWith('settings.chatgptPlan.notRevoked');
    expect(byText('settings.chatgptPlan.signIn').hasAttribute('data-oai-siwc-button')).toBe(true);
    expect(document.body.textContent).toContain('settings.chatgptPlan.reconnectHint');
    click(byText('settings.chatgptPlan.differentAccount'));
    click(byText('common.cancel'));
    expect(registered).toBe(true);
    click(byText('settings.chatgptPlan.differentAccount'));
    click(dialogAction());
    await flush();
    expect(registered).toBe(false);
    expect(document.body.textContent).not.toContain('settings.chatgptPlan.differentAccount');
    expect(document.body.textContent).not.toContain('settings.chatgptPlan.reconnectHint');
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
      mount(
        createElement(ChatGPTPlanAccount, {
          save: vi.fn(),
        }),
      );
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
        // Cancelling reports nothing beyond the unchanged account state.
        if (outcome === 'cancel') {
          expect(document.body.textContent).not.toMatch(/settings\.chatgptPlan\.error/);
        }
      } finally {
        vi.useRealTimers();
        vi.mocked(window.open).mockRestore();
      }
    },
  );

  it('words a refused sign-in itself: by message key, else reason, else code', async () => {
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

  it('shows a failed welcome acknowledgement in the dialog and still lets the user reach disconnect', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({}, { status: 503 })),
    );
    planAccount.current = {
      status: { available: true, state: 'connected', noticeAcknowledged: false },
      statusFailed: false,
      loadStatus: vi.fn(),
    };
    mount(
      createElement(ChatGPTPlanAccount, {
        save: vi.fn(),
      }),
    );
    click(byText('settings.chatgptPlan.noticeAccept'));
    await flush();
    expect(document.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toBe(
      'settings.chatgptPlan.errorFailed',
    );
    click(byText('common.close'));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    click(byText('settings.tokenPlan.disconnect'));
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'settings.chatgptPlan.disconnectConfirm',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('welcomes the first successful connection once, even after disconnect and reconnect', async () => {
    const preset = { ...chatPreset, id: 'chatgpt-plan', capabilities: { chat: { models: [] } } };
    const view = makeView({ presets: [preset] });
    let state = 'disconnected';
    let acknowledged = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path) => {
        if (path === '/api/v1/plans/chatgpt-plan/acknowledge-notice') acknowledged = true;
        return Response.json({ available: true, state, noticeAcknowledged: acknowledged });
      }),
    );
    const { apply } = recordingApply(() => view);
    mount(createElement(TokenPlanSettings, { view, apply }));
    await flush();
    expect(document.body.textContent).toContain('settings.chatgptPlan.signIn');
    for (const next of ['sharing-disabled', 'connected', 'disconnected', 'connected']) {
      state = next;
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await flush();
      const welcome = document.querySelector('[role="alertdialog"]');
      if (next === 'connected' && !acknowledged) {
        expect(welcome?.querySelector('a')?.href).toBe('https://chatgpt.com/settings/usage');
        click(byText('settings.chatgptPlan.noticeAccept'));
        await flush();
        expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      } else expect(welcome).toBeNull();
    }
  });

  it('shows a custom name in the service list and panel', () => {
    const view = makeView({ providers: [{ ...workspaceProvider('qa'), name: 'QA Service' }] });
    const { apply } = recordingApply(() => view);
    mount(
      createElement(ModelServicesPanel, { view, apply, tab: 'providers', onTabChange: () => {} }),
    );
    expect(document.querySelector('button[aria-pressed="true"]')?.textContent).toContain(
      'QA Service',
    );
    expect(document.querySelector('.overflow-y-auto.p-4 p.truncate')?.textContent).toBe(
      'QA Service',
    );
  });

  it("shows the server's providers read-only and says what only the server can set up", () => {
    const view = makeView({
      providers: [{ ...workspaceProvider('operator'), source: 'deployment', key: undefined }],
      presets: [],
      allowUserKeys: false,
    });
    const { apply } = recordingApply(() => view);
    mount(
      createElement(ModelServicesPanel, { view, apply, tab: 'providers', onTabChange: () => {} }),
    );
    expect(document.body.textContent).toContain('settings.serverConfiguredNotice');
    expect(document.body.querySelector('[name="llm-api-key-operator"]')).toBeNull();

    // Another service: the server does not let the workspace add it.
    click(byText('OpenAI'));
    expect(document.body.textContent).toContain('settings.serverConfig.serverOnlyPolicy');
  });

  it('brings the selected service into view, so the highlighted row is the one the panel shows', () => {
    // A connected token plan whose provider is named after a built-in service
    // far down the list, and in use: the panel opens on it.
    const plan: PresetView = { ...chatPreset, id: 'minimax', name: 'MiniMax' };
    const view = withLlm(
      makeView({ presets: [plan], providers: [workspaceProvider('minimax', plan)] }),
      'minimax:acme-large',
    );
    const { apply } = recordingApply(() => view);
    const scrolled: Element[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this);
    });
    const selectedRow = () => {
      const rows = [...document.body.querySelectorAll<HTMLElement>('button[aria-pressed="true"]')];
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    const panelTitle = () =>
      document.body.querySelector('.overflow-y-auto.p-4 p.truncate')?.textContent ?? '';
    try {
      mount(
        createElement(ModelServicesPanel, { view, apply, tab: 'providers', onTabChange: () => {} }),
      );
      // The list does not open on its first row: the plan's row is selected
      // further down, and the panel beside it shows that same service.
      const rows = [...document.body.querySelectorAll<HTMLElement>('button[aria-pressed]')];
      expect(rows.indexOf(selectedRow())).toBeGreaterThan(0);
      expect(selectedRow().textContent).toContain('MiniMax');
      expect(panelTitle()).toBe('MiniMax');
      expect(scrolled).toEqual([selectedRow()]);

      // Picking another row moves the highlight and the panel together.
      click(byText('OpenAI'));
      expect(selectedRow().textContent).toContain('OpenAI');
      expect(panelTitle()).toBe('OpenAI');
      expect(scrolled.at(-1)).toBe(selectedRow());
    } finally {
      vi.mocked(Element.prototype.scrollIntoView).mockRestore();
    }
  });

  it('sends no key with anything but the settings write', async () => {
    const view = makeView({
      presets: [chatPreset],
      providers: [],
    });
    const added = { ...view, revision: 1, providers: [workspaceProvider('acme')] };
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
    const entry = serviceEntries(view, 'chat', ['acme'])[0];
    const { render } = mount(
      createElement(ProviderConfigPanel, { view, apply: client.apply, entry }),
    );
    const key = byLabel('llm-api-key-acme');
    type(key, 'sk-secret-9876');
    blur(key);
    await flush();
    // The panel now shows the saved provider: test it.
    const saved = serviceEntries(added, 'chat', ['acme'])[0];
    render(createElement(ProviderConfigPanel, { view: added, apply: client.apply, entry: saved }));
    click(byText('settings.testConnection'));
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
});

describe('Token Plan → provider and recommended slots', () => {
  it('connecting adds the plan provider and fills the empty slots it recommends', async () => {
    const plan: PresetView = {
      ...chatPreset,
      id: 'tokendance',
      name: 'TokenDance',
      recommended: { llm: 'acme-large', 'course.content.slide': 'acme-small' },
    };
    const view = makeView({ presets: [plan] });
    const added = {
      ...view,
      providers: [{ ...workspaceProvider('tokendance', plan) }],
    };
    const { apply, changes } = recordingApply(() => added);
    mount(createElement(TokenPlanSettings, { view, apply }));
    // The English interface opens on the international side; TokenDance is mainland-only.
    click(byText('settings.providerLinks.domestic'));
    click(byText('TokenDance'));
    type(byLabel('settings.tokenPlan.apiKey'), 'td-key-123456');
    act(() => {
      (document.body.querySelector('form') as HTMLFormElement).requestSubmit();
    });
    await flush();
    expect(changes).toEqual([
      { kind: 'provider', id: 'tokendance', preset: 'tokendance', apiKey: 'td-key-123456' },
      {
        kind: 'slots',
        set: { llm: 'tokendance:acme-large', 'course.content.slide': 'tokendance:acme-small' },
      },
    ]);
  });

  it('disconnecting removes the plan provider', async () => {
    const plan: PresetView = { ...chatPreset, id: 'tokendance', name: 'TokenDance' };
    const view = makeView({ presets: [plan], providers: [workspaceProvider('tokendance', plan)] });
    const { apply, changes } = recordingApply(() => view);
    mount(createElement(TokenPlanSettings, { view, apply }));
    // The English interface opens on the international side; TokenDance is mainland-only.
    click(byText('settings.providerLinks.domestic'));
    click(byText('TokenDance'));
    expect(document.body.textContent).toContain('settings.tokenPlan.statusConnected');
    act(() => {
      byLabel('settings.tokenPlan.more').dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flush();
    click(byText('settings.tokenPlan.disconnect', '[role="menuitem"]'));
    await flush();
    click(byText('settings.tokenPlan.disconnect', '[role="alertdialog"] button'));
    await flush();
    expect(changes).toEqual([{ kind: 'remove-provider', id: 'tokendance' }]);
  });
});

/** The server's providers as a deployment declares them: an OpenAI-compatible gateway and DeepSeek. */
function deploymentView(): ModelSettingsView {
  return makeView({
    presets: [],
    allowUserKeys: false,
    providers: [
      {
        id: 'gateway',
        preset: 'openai-compatible',
        presetName: 'OpenAI-compatible endpoint',
        presetKind: 'single',
        source: 'deployment',
        models: ['gpt-5.1', 'gpt-5.4-mini', 'deepseek-v4-flash-0731'],
        capabilities: {
          chat: {
            registryId: 'openai',
            models: ['gpt-5.1', 'gpt-5.4-mini', 'deepseek-v4-flash-0731'].map((id) => ({
              id,
              name: id,
            })),
          },
        },
      },
      {
        id: 'deepseek',
        preset: 'deepseek',
        presetName: 'DeepSeek',
        presetKind: 'single',
        source: 'deployment',
        capabilities: {
          chat: {
            registryId: 'deepseek',
            models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
          },
        },
      },
    ],
  });
}

describe("the server's providers wherever chat models are offered", () => {
  it('offers their models in the shared picker groups', () => {
    const groups = llmPickerGroups(deploymentView());
    expect(groups.map((group) => [group.id, group.models.map((model) => model.id)])).toEqual([
      ['gateway', ['gpt-5.1', 'gpt-5.4-mini', 'deepseek-v4-flash-0731']],
      ['deepseek', ['deepseek-v4-pro']],
    ]);
  });

  it('offers them on the map instead of saying no model is available', () => {
    const view = deploymentView();
    const { apply, changes } = recordingApply(() => view);
    mount(
      createElement(ModelMap, {
        view,
        apply,
        t: (key: string, options?: Record<string, unknown>) =>
          options ? [key, ...Object.values(options)].join('|') : key,
        onManageProviders: () => {},
        offMemory: new Map(),
      }),
    );
    expect(document.body.textContent).not.toContain('settings.modelSettings.empty.prompt');
    click(document.body.querySelector<HTMLElement>('[data-slot-id="llm"]')!);
    pickInPopover('gpt-5.4-mini');
    return flush().then(() => {
      expect(changes.at(-1)).toEqual({ kind: 'slots', set: { llm: 'gateway:gpt-5.4-mini' } });
    });
  });

  it('shows Sign in again when opening Token Plan after the toolbar loaded a connected account', async () => {
    const plan = { ...chatPreset, id: 'chatgpt-plan', name: 'ChatGPT plan' };
    const view = makeView({
      presets: [plan],
      providers: [{ ...workspaceProvider(plan.id, plan), accountPlan: 'chatgpt-plan' }],
    });
    let state = 'connected';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path) =>
        Response.json(
          path === MODEL_SETTINGS_URL
            ? modelSettingsAnswer(view)
            : { available: true, state, noticeAcknowledged: true },
        ),
      ),
    );
    modelSettingsClient.adopt(view);
    try {
      mount(
        createElement(GenerationToolbar, {
          maxDocumentBytes: 50 * 1024 * 1024,
          courseMaterials: [],
          onCourseMaterialsAdd: () => {},
          onCourseMaterialRemove: () => {},
          onPdfError: () => {},
        }),
      );
      await flush();
      expect(fetch).toHaveBeenCalledWith('/api/v1/plans/chatgpt-plan', expect.anything());

      state = 'reauth-required';
      mount(createElement(TokenPlanSettings, { view, apply: vi.fn() }));
      await flush();
      expect(document.querySelector('[role="tabpanel"]')?.textContent).toContain(
        'settings.chatgptPlan.signInAgain',
      );
    } finally {
      unmountAll();
      modelSettingsClient.adopt(null);
    }
  });

  it('offers the assigned ChatGPT model and its usage link only while the account is connected', async () => {
    const plan: PresetView = {
      ...chatPreset,
      id: 'chatgpt-plan',
      capabilities: {
        chat: {
          models: [
            {
              id: 'gpt',
              name: 'Account model',
              capabilities: {
                vision: true,
                thinking: {
                  control: 'effort',
                  requestAdapter: 'openai',
                  effortValues: ['low', 'high'],
                },
              },
            },
          ],
        },
      },
    };
    const view = withLlm(
      makeView({ providers: [workspaceProvider('personal', plan)], presets: [plan] }),
      'personal:gpt',
    );
    let state = 'connected';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ available: true, state, noticeAcknowledged: true })),
    );
    const llm = view.slots.find((slot) => slot.slot === 'llm')!.effective;
    if (llm.status !== 'assigned') throw new Error('Expected assigned model');
    llm.registryId = 'chatgpt-plan';
    modelSettingsClient.adopt(view);
    try {
      mount(
        createElement(GenerationToolbar, {
          maxDocumentBytes: 50 * 1024 * 1024,
          courseMaterials: [],
          onCourseMaterialsAdd: () => {},
          onCourseMaterialRemove: () => {},
          onPdfError: () => {},
        }),
      );
      const { apply } = recordingApply(() => view);
      mount(createElement(TokenPlanSettings, { view, apply }));
      mount(
        createElement(SlotPicker, {
          view,
          slot: view.slots.find(({ slot }) => slot === 'llm')!,
          apply,
          t: (key: string) => key,
          onDone: () => {},
        }),
      );
      expect(
        vi.mocked(fetch).mock.calls.filter(([path]) => path === '/api/v1/plans/chatgpt-plan'),
      ).toHaveLength(1);
      await flush();
      click(document.querySelector<HTMLElement>('button[aria-label$="/ gpt"]')!);
      for (const next of [
        'connected',
        'disconnected',
        'reauth-required',
        'sharing-disabled',
        'connected',
      ]) {
        state = next;
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
        await flush();
        const active = next === 'connected';
        expect(document.body.textContent?.includes('toolbar.usingAccount')).toBe(active);
        expect(
          [...document.querySelectorAll('[role="button"]')].some((el) =>
            el.textContent?.includes('Account model'),
          ),
        ).toBe(active);
        expect(!!document.querySelector('[title="settings.capabilities.vision"]')).toBe(active);
        const efforts = document.querySelectorAll<HTMLOptionElement>(
          '[aria-label="settings.modelSettings.picker.thinking"] option:not([value=""])',
        );
        expect([...efforts].map((option) => option.value)).toEqual(active ? ['low', 'high'] : []);
        expect(modelSettingsClient.getState().view).toBe(view);
      }
      expect(byText('settings.modelServices.manageUsage', 'a').getAttribute('href')).toBe(
        'https://chatgpt.com/settings/usage',
      );
    } finally {
      unmountAll();
      modelSettingsClient.adopt(null);
    }
  });

  it('offers them in the home toolbar', () => {
    modelSettingsClient.adopt(deploymentView());
    try {
      mount(
        createElement(GenerationToolbar, {
          maxDocumentBytes: 50 * 1024 * 1024,
          courseMaterials: [],
          onCourseMaterialsAdd: () => {},
          onCourseMaterialRemove: () => {},
          onPdfError: () => {},
          onSettingsOpen: () => {},
        }),
      );
      expect(document.body.querySelector('[aria-label="toolbar.pickModel"]')).not.toBeNull();
      expect(document.body.textContent).not.toContain('toolbar.configureProvider');
    } finally {
      modelSettingsClient.adopt(null);
    }
  });

  it('names a custom endpoint by its preset and id, and merges one named after a service', () => {
    const view = deploymentView();
    const { apply } = recordingApply(() => view);
    mount(
      createElement(ModelServicesPanel, { view, apply, tab: 'providers', onTabChange: () => {} }),
    );
    const rows = [...document.body.querySelectorAll<HTMLElement>('button[aria-pressed]')];
    const gateway = rows.find((row) =>
      row.textContent?.includes('settings.serverConfig.openaiCompatible · gateway'),
    );
    expect(gateway).toBeDefined();
    // A generic logo, not OpenAI's.
    expect(gateway!.querySelector('img')).toBeNull();
    // The server's `deepseek` is the DeepSeek entry, configured, listed once.
    const deepseek = rows.filter((row) => row.textContent?.includes('DeepSeek'));
    expect(deepseek).toHaveLength(1);
    expect(deepseek[0].textContent).toContain('settings.modelServices.configured');
    expect(deepseek[0].textContent).not.toContain('·');
  });
});

describe('TTS panel → Gemini TTS', () => {
  const geminiTts: PresetView = {
    id: 'google-tts',
    name: 'Google Gemini TTS',
    kind: 'single',
    capabilities: {
      tts: {
        registryId: 'google-tts',
        models: [{ id: 'gemini-3.1-flash-tts-preview', name: 'Gemini 3.1 Flash TTS Preview' }],
      },
    },
    requiresBaseUrl: false,
    customEndpoint: false,
    recommended: {},
  };

  it('saves its key as a workspace provider and locks the speed it ignores', async () => {
    const view = makeView({ presets: [geminiTts] });
    const added = {
      ...view,
      providers: [workspaceProvider('google-tts', geminiTts)],
    };
    const { apply, changes } = recordingApply(() => added);
    const entry = serviceEntries(view, 'tts', ['google-tts'])[0];
    expect(entry).toMatchObject({ id: 'google-tts', state: 'available' });
    mount(createElement(TTSSettings, { view, apply, entry }));

    const speed = byLabel('settings.ttsSpeed') as HTMLInputElement;
    expect(speed.disabled).toBe(true);
    expect(speed.value).toBe('1');
    expect(document.body.textContent).toContain('settings.ttsSpeedUnsupported');
    expect(document.body.textContent).toContain(
      'https://generativelanguage.googleapis.com/v1beta/interactions',
    );

    const key = byLabel('tts-api-key-google-tts');
    type(key, 'gemini-key-1234');
    blur(key);
    await flush();
    expect(changes[0]).toEqual({
      kind: 'provider',
      id: 'google-tts',
      preset: 'google-tts',
      apiKey: 'gemini-key-1234',
    });
  });
});

const FAILURE = zhCN.settings.serverConfig.failure;

describe('review fixes', () => {
  it('makes the browser speech the narration from an empty workspace', async () => {
    const browserTts: PresetView = {
      id: 'browser-native-tts',
      name: 'Browser TTS',
      kind: 'single',
      capabilities: { tts: { registryId: 'browser-native-tts', models: [] } },
      requiresBaseUrl: false,
      customEndpoint: false,
      recommended: {},
    };
    const empty = makeView({ revision: 1, presets: [browserTts] });
    const added = {
      ...empty,
      revision: 2,
      providers: [
        {
          id: 'browser-native-tts',
          preset: 'browser-native-tts',
          presetName: 'Browser TTS',
          presetKind: 'single' as const,
          source: 'workspace' as const,
          capabilities: browserTts.capabilities,
          key: { set: false },
        },
      ],
    };
    const changes: ModelSettingsChange[] = [];
    const bases: (number | null)[] = [];
    const apply = vi.fn(async (change: ModelSettingsChange, basis?: ModelSettingsView) => {
      changes.push(change);
      bases.push(basis?.revision ?? null);
      return { ok: true as const, view: added };
    });
    const entry = serviceEntries(empty, 'tts', ['browser-native-tts'])[0];
    expect(entry.state).toBe('available');
    mount(createElement(TTSSettings, { view: empty, apply, entry }));
    click(byText('settings.serverConfig.useForNarration'));
    await flush();
    expect(changes).toEqual([
      { kind: 'provider', id: 'browser-native-tts', preset: 'browser-native-tts' },
      { kind: 'slots', set: { tts: 'browser-native-tts' } },
    ]);
    expect(bases).toEqual([1, 2]);
  });

  it.each([
    ['testConnection', 'PROVIDER_AUTH_FAILED', FAILURE.PROVIDER_AUTH_FAILED],
    ['testConnection', 'RATE_LIMITED', zhCN.errors.RATE_LIMITED],
    ['fetchModels', 'PROVIDER_UNREACHABLE', FAILURE.PROVIDER_UNREACHABLE],
    ['fetchModels', 'PROVIDER_AUTH_FAILED', zhCN.settings.fetchModelsAuthError],
    ['fetchModels', 'PROVIDER_NOT_FOUND', zhCN.settings.fetchModelsNoEndpoint],
    ['fetchModels', 'UNKNOWN', 'settings.fetchModelsFailed'],
  ])('localizes %s failures for %s and keeps the details', async (button, code, sentence) => {
    const view = makeView({ providers: [workspaceProvider('acme')] });
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: { code, message: 'Server diagnostic' } }, { status: 403 }),
    );
    const entry = serviceEntries(view, 'chat', ['acme'])[0];
    mount(createElement(ProviderConfigPanel, { view, apply: vi.fn(), entry }));
    click(byText('settings.' + button));
    await flush();
    expect(document.body.textContent).toContain(sentence);
    expect(document.body.textContent).not.toContain('Server diagnostic');
    click(byText('workbench.system.technicalDetails'));
    expect(document.body.textContent).toContain('Server diagnostic');
  });

  it.each([
    ['MISSING_API_KEY', FAILURE.MISSING_API_KEY],
    ['GENERATION_FAILED', 'settings.ttsTestFailed'],
  ])('explains a failed speech test for %s and keeps the details', async (code, sentence) => {
    const preset: PresetView = {
      ...chatPreset,
      id: 'openai-tts',
      name: 'OpenAI TTS',
      capabilities: { tts: { models: [], registryId: 'openai-tts' } },
    };
    const view = makeView({
      presets: [preset],
      providers: [workspaceProvider('openai-tts', preset)],
    });
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: { code, message: 'Server diagnostic' } }, { status: 500 }),
    );
    const entry = serviceEntries(view, 'tts', ['openai-tts'])[0];
    mount(createElement(TTSSettings, { view, apply: vi.fn(), entry }));
    click(document.querySelector<HTMLElement>('button.w-32')!);
    await flush();
    expect(document.body.textContent).toContain(sentence);
    expect(document.body.textContent).not.toContain('Server diagnostic');
    click(byText('workbench.system.technicalDetails'));
    expect(document.body.textContent).toContain('Server diagnostic');
  });

  it('does not report fetched models as added when saving them is refused', async () => {
    const view = makeView({ providers: [workspaceProvider('acme')] });
    const apply = vi.fn(
      async (): Promise<ApplyResult> => ({ ok: false, reason: 'conflict', message: 'stale' }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ success: true, models: [{ id: 'acme-new' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );
    const entry = serviceEntries(view, 'chat', ['acme'])[0];
    mount(createElement(ProviderConfigPanel, { view, apply, entry }));
    click(byText('settings.fetchModels'));
    await flush();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('settings.serverConfig.fetchNotSaved');
    expect(document.body.textContent).not.toContain('settings.fetchModelsResult');
    // The button stays usable for another try.
    expect((byText('settings.fetchModels') as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    { baseUrl: undefined, visible: false },
    { baseUrl: 'https://gateway.example/v1', visible: true },
  ])(
    'only hides Fetch Models on a no-discovery preset when its built-in endpoint is used (%j)',
    ({ baseUrl, visible }) => {
      const preset: PresetView = {
        ...chatPreset,
        id: 'volcengine-ark',
        name: 'Ark Agent Plan',
        kind: 'single',
        capabilities: { chat: { ...chatPreset.capabilities.chat!, registryId: 'doubao' } },
        recommended: {},
        supportsModelDiscovery: false,
      };
      const view = makeView({
        presets: [preset],
        providers: [{ ...workspaceProvider('mine', preset), ...(baseUrl ? { baseUrl } : {}) }],
      });
      const entry = serviceEntries(view, 'chat', [])[0];
      mount(createElement(ProviderConfigPanel, { view, apply: vi.fn(), entry }));

      const button = [...document.body.querySelectorAll('button')].find((element) =>
        element.textContent?.includes('settings.fetchModels'),
      );
      expect(Boolean(button)).toBe(visible);
    },
  );

  it("shows the provider's logo on the home picker and on every group and model", () => {
    const view = deploymentView();
    view.slots = view.slots.map((slot) =>
      slot.slot === 'llm'
        ? {
            ...slot,
            assignment: 'deepseek:deepseek-v4-pro',
            effective: {
              status: 'assigned',
              resolvedAt: 'llm',
              source: 'workspace',
              requirements: [],
              providerId: 'deepseek',
              providerSource: 'deployment',
              presetId: 'deepseek',
              registryId: 'deepseek',
              modelId: 'deepseek-v4-pro',
            },
          }
        : slot,
    );
    const groups = llmPickerGroups(view);
    expect(groups.find((group) => group.id === 'deepseek')?.icon).toContain('deepseek');
    // A custom endpoint gets the generic icon (null), as in Model Services.
    expect(groups.find((group) => group.id === 'gateway')?.icon).toBeNull();
    modelSettingsClient.adopt(view);
    try {
      mount(
        createElement(GenerationToolbar, {
          maxDocumentBytes: 50 * 1024 * 1024,
          courseMaterials: [],
          onCourseMaterialsAdd: () => {},
          onCourseMaterialRemove: () => {},
          onPdfError: () => {},
          onSettingsOpen: () => {},
        }),
      );
      const trigger = document.body.querySelector<HTMLElement>(
        '[aria-label="deepseek / deepseek-v4-pro"]',
      )!;
      expect(trigger.querySelector('img')?.getAttribute('src')).toContain('deepseek');
      click(trigger);
      const options = [...document.body.querySelectorAll<HTMLElement>('[role="button"]')];
      expect(options.length).toBe(4);
      for (const option of options) {
        const gateway =
          option.textContent?.includes('gpt-') || option.textContent?.includes('flash');
        if (gateway) expect(option.querySelector('svg.lucide-box')).not.toBeNull();
        else expect(option.querySelector('img')?.getAttribute('src')).toContain('deepseek');
      }
    } finally {
      modelSettingsClient.adopt(null);
    }
  });
});
