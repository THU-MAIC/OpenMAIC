// @vitest-environment jsdom

/**
 * The way through Models and services on the server's own rules: from a capability's
 * row to its providers, a provider's form with several models, and back to a row
 * whose picker has them. Everything opens in place of the page.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? [key, ...Object.values(options)].join('|') : key,
    locale: 'zh-CN',
    setLocale: () => {},
  }),
}));

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), warning: vi.fn() }),
}));

import { ModelServicesPanel } from '@/components/settings/model-services';
import { quickPlans } from '@/components/settings/quick-access';
import type {
  ApplyResult,
  ModelSettingsChange,
  ModelSettingsView,
} from '@/lib/model-settings/client';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';
import type { ModelConfigLayer } from '@/lib/server/model-config/resolve-slot';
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

const deployment = (config: ModelConfigLayer['config'] | null) =>
  setDeploymentConfigForTests({
    layer: config ? { source: 'deployment', config } : null,
    legacy: false,
    notices: [],
  });

const roots: Root[] = [];
beforeEach(() => {
  vi.stubEnv('ALLOW_LOCAL_NETWORKS', '');
  deployment(null);
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  setDeploymentConfigForTests();
  vi.unstubAllEnvs();
});

let revision = 0;
const viewOf = (config: ModelConfigFile | null) =>
  modelSettingsView(config ? { config, revision: ++revision, unreadableSecrets: [] } : null);

function mountPanel(initial: ModelConfigFile | null = null) {
  let config = initial;
  let view: ModelSettingsView = viewOf(initial);
  const changes: ModelSettingsChange[] = [];
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = () => root.render(createElement(ModelServicesPanel, { view, apply }));
  const apply = vi.fn(async (change: ModelSettingsChange): Promise<ApplyResult> => {
    changes.push(change);
    config = await applyModelSettingsChange(config, change);
    view = viewOf(config);
    render();
    return { ok: true, view };
  });
  act(render);
  return { changes, config: () => config, view: () => view };
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((settle) => setTimeout(settle, 0));
    });
  }
}

const find = (selector: string) => {
  const found = document.body.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`No ${selector}`);
  return found;
};
const id = (testId: string) => find(`[data-testid="${testId}"]`);
const press = async (element: HTMLElement) => {
  act(() => element.click());
  await flush();
};
const pressText = (text: string) => {
  const found = [...document.body.querySelectorAll<HTMLElement>('button')].find((button) =>
    button.textContent?.includes(text),
  );
  if (!found) throw new Error(`No button ${text}`);
  return press(found);
};
const type = (name: string, value: string) =>
  act(() => {
    const input = find(`[name="${name}"]`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = async () => {
  act(() => document.body.querySelector('form')!.requestSubmit());
  await flush();
};
const modelSwitch = (model: string) => find(`[role="switch"][aria-label="${model}"]`);
const SF = 'settings.serviceForm';

const deepseek = async () =>
  applyModelSettingsChange(
    await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'deepseek',
      preset: 'deepseek',
      apiKey: 'sk-ds-key-0001',
    }),
    { kind: 'slots', set: { llm: 'deepseek:deepseek-flash', agent: 'deepseek:deepseek-flash' } },
  );

describe('Models and services', () => {
  it('sets up a provider with several models, which the row then offers', async () => {
    const panel = mountPanel();
    expect(id('settings-capability-chat').textContent).toContain('settings.serviceRows.required');
    await press(find('#settings-pick-chat'));
    expect(document.body.querySelector('[data-testid="settings-capability-chat"]')).toBeNull();
    await press(id('service-card-deepseek'));

    type('chat-api-key-deepseek', 'sk-ds-key-0001');
    type('model-add', 'my-finetune');
    await pressText(`${SF}.addModel`);
    await press(modelSwitch('deepseek-flash'));
    expect(panel.changes).toEqual([]);
    await submit();

    const models = panel.config()!.providers!.deepseek.models!;
    expect(models).toContain('my-finetune');
    expect(models).toContain('deepseek-v4-pro');
    expect(models).not.toContain('deepseek-flash');
    expect(panel.config()!.slots!.llm).toMatch(/^deepseek:/);
    // Back at the providers, with this one in use; and from there at the page.
    expect(id('service-added-deepseek').textContent).toContain('settings.serviceView.current');
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    await press(find('header button'));
    await press(find('#settings-pick-chat'));
    const rows = [...document.body.querySelectorAll('[data-picker-row]')].map((r) => r.textContent);
    expect(rows).toHaveLength(models.length);
    expect(rows).toContain('my-finetune');
  });

  it('asks for a key and for one model before anything is saved', async () => {
    const panel = mountPanel();
    await press(find('#settings-pick-chat'));
    await press(id('service-card-deepseek'));
    for (const model of document.querySelectorAll<HTMLElement>('[data-model] [role="switch"]')) {
      act(() => model.click());
    }
    await submit();
    expect(document.body.textContent).toContain('settings.quickAccess.keyRequired');
    expect(document.body.textContent).toContain(`${SF}.needModel`);
    expect(panel.changes).toEqual([]);
  });

  it('moves text to another model when the one in use is switched off', async () => {
    const panel = mountPanel(await deepseek());
    await press(find('#settings-pick-chat'));
    await pressText('settings.picker.manage');
    await press(find('#service-edit-deepseek'));
    await press(modelSwitch('deepseek-flash'));
    await submit();
    const { slots, providers } = panel.config()!;
    expect(slots!.llm).toBe(`deepseek:${providers!.deepseek.models![0]}`);
    // A stage of its own goes back to following text.
    expect(slots).not.toHaveProperty('agent');
  });

  it('follows the built-in list again once every model of it is on', async () => {
    const config = await applyModelSettingsChange(await deepseek(), {
      kind: 'provider',
      id: 'deepseek',
      preset: 'deepseek',
      models: ['deepseek-flash'],
    });
    const panel = mountPanel(config);
    await press(find('#settings-pick-chat'));
    await pressText('settings.picker.manage');
    await press(find('#service-edit-deepseek'));
    for (const model of document.querySelectorAll<HTMLElement>(
      '[data-model] [role="switch"][aria-checked="false"]',
    )) {
      act(() => model.click());
    }
    await submit();
    expect(panel.config()!.providers!.deepseek.models).toBeUndefined();
  });

  it('adds an endpoint of the workspace with its own models', async () => {
    const panel = mountPanel();
    await press(find('#settings-pick-chat'));
    await press(id('service-card-custom'));
    type('provider-name', 'School Gateway');
    type('base-url', 'https://1.1.1.1/v1');
    type('model-add', 'alpha, beta');
    await pressText(`${SF}.addModel`);
    await submit();
    expect(panel.config()!.providers!['school-gateway']).toMatchObject({
      preset: 'openai-compatible',
      name: 'School Gateway',
      baseUrl: 'https://1.1.1.1/v1',
      models: ['alpha', 'beta'],
    });
    expect(panel.config()!.slots!.llm).toBe('school-gateway:alpha');
  });

  it('deletes a provider only on the second press', async () => {
    const panel = mountPanel(await deepseek());
    await press(find('#settings-pick-chat'));
    await pressText('settings.picker.manage');
    await press(find('#service-edit-deepseek'));
    await pressText(`${SF}.remove`);
    expect(panel.changes).toEqual([]);
    await pressText(`${SF}.confirmRemove`);
    expect(panel.changes).toEqual([{ kind: 'remove-provider', id: 'deepseek' }]);
  });
});

describe('quick access', () => {
  const t = (key: string) => key;
  const names = (locale: string, view = viewOf(null), asked?: string) =>
    quickPlans(view, locale, t, asked).map((plan) => plan.id);

  it('shows the plans of the region the reader is in', () => {
    expect(names('zh-CN')).toEqual(
      expect.arrayContaining(['olive', 'volcengine-ark', 'minimax', 'kimi-coding-plan']),
    );
    expect(names('zh-CN')).not.toContain('minimax-intl');
    expect(names('en-US')).toContain('minimax-intl');
    expect(names('en-US')).not.toContain('kimi-coding-plan');
  });

  it('always shows a plan that is connected or was asked for', async () => {
    const config = await applyModelSettingsChange(null, {
      kind: 'provider',
      id: 'minimax',
      preset: 'minimax',
      apiKey: 'sk-minimax-0001',
    });
    expect(names('en-US', viewOf(config))).toContain('minimax');
    expect(names('en-US', viewOf(null), 'kimi-coding-plan')).toContain('kimi-coding-plan');
  });

  it('gives every card its name and the six capabilities, and no other words', () => {
    mountPanel();
    const card = id('quick-card-volcengine-ark');
    expect(card.querySelectorAll('p')).toHaveLength(1);
    expect(card.querySelectorAll('span[title]')).toHaveLength(6);
  });
});
