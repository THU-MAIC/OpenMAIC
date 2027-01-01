// @vitest-environment jsdom

/**
 * The 3-tab settings dialog (`model-services`, `general`, `skills`),
 * ModelServicesPanel capability rows, SlotPicker defaults/resets,
 * GenerationToolbar controls, and deployment opt-out switches (`allowUserKeys`,
 * `allowAccountPlans`, `lock`).
 */
import 'fake-indexeddb/auto';
import { act, createElement, type ReactElement } from 'react';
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

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), warning: vi.fn() }),
}));

vi.mock('@/components/settings/general-settings', () => ({
  GeneralSettings: () => createElement('div', { 'data-testid': 'panel-general' }),
}));
vi.mock('@/components/settings/skill-settings', () => ({
  SkillSettings: () => createElement('div', { 'data-testid': 'panel-skills' }),
}));

import { GenerationToolbar } from '@/components/generation/generation-toolbar';
import { SettingsDialog } from '@/components/settings';
import { ModelServicesPanel } from '@/components/settings/model-services';
import { groupOf } from '@/components/settings/capability-groups';
import { PickerBody } from '@/components/settings/models/row-picker';
import {
  modelSettingsClient,
  type ApplyResult,
  type ModelSettingsChange,
  type ModelSettingsView,
} from '@/lib/model-settings/client';
import { MODEL_SETTINGS_URL, modelSettingsAnswer } from '../helpers/model-settings-view';
import type { ModelConfigLayer } from '@/lib/server/model-config/resolve-slot';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import {
  applyModelSettingsChange,
  modelSettingsView,
  type StoredWorkspaceConfig,
} from '@/lib/server/model-config/settings';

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
let served: ModelSettingsView | null = null;

beforeEach(() => {
  vi.stubEnv('ALLOW_LOCAL_NETWORKS', '');
  served = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input) === MODEL_SETTINGS_URL
        ? Response.json(served && modelSettingsAnswer(served))
        : String(input).includes('/sandbox-settings')
          ? Response.json({ error: { code: 'SANDBOX_SETTINGS_FORBIDDEN' } }, { status: 403 })
          : Response.json({ enabled: false, runtimeEnabled: false }),
    ),
  );
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  modelSettingsClient.adopt(null);
  setDeploymentConfigForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mount(element: ReactElement) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(element));
  return host;
}

async function flush() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((settle) => setTimeout(settle, 0));
    });
  }
}

function click(element: HTMLElement) {
  act(() => element.click());
}

function byText(text: string, selector = 'button'): HTMLElement {
  const found = [...document.body.querySelectorAll<HTMLElement>(selector)].find((element) =>
    element.textContent?.includes(text),
  );
  if (!found) throw new Error(`No ${selector} with ${text}`);
  return found;
}

const providers = {
  operator: {
    preset: 'deepseek',
    apiKey: 'sk-operator-secret-0001',
    models: ['deepseek-flash'],
  },
  voice: { preset: 'minimax', apiKey: 'sk-operator-secret-0002' },
};

function viewFor(
  config: ModelConfigLayer['config'],
  stored: StoredWorkspaceConfig | null = null,
): ModelSettingsView {
  setDeploymentConfigForTests({
    layer: { source: 'deployment', config },
    legacy: false,
    notices: [],
  });
  return modelSettingsView(stored);
}

function recordingApply(view: ModelSettingsView) {
  const changes: ModelSettingsChange[] = [];
  const apply = vi.fn(async (change: ModelSettingsChange): Promise<ApplyResult> => {
    changes.push(change);
    return { ok: true, view };
  });
  return { apply, changes };
}

async function openDialog(view: ModelSettingsView) {
  served = view;
  modelSettingsClient.adopt(view);
  mount(createElement(SettingsDialog, { open: true, onOpenChange: () => {} }));
  await flush();
  return [...document.body.querySelectorAll('[data-testid^="settings-nav-"]')].map((item) =>
    item.getAttribute('data-testid')!.replace('settings-nav-', ''),
  );
}

describe('the three-pane settings dialog', () => {
  it('lists Models and services and General when agent runtime is off, opening on Models and services', async () => {
    const nav = await openDialog(
      viewFor({ providers, slots: { llm: 'operator:deepseek-v4-pro' } }),
    );
    expect(nav).toEqual(['model-services', 'general']);
    expect(document.body.querySelector('[data-testid="settings-capability-chat"]')).not.toBeNull();
  });

  it('lands on General when every slot is locked by the administrator', async () => {
    const nav = await openDialog(
      viewFor({ providers, slots: { llm: 'operator:deepseek-v4-pro' }, lock: 'all' }),
    );
    expect(nav).toEqual(['model-services', 'general']);
    expect(document.body.querySelector('[data-testid="panel-general"]')).not.toBeNull();
  });

  it('lists six capability rows with one control each, and no scenario overrides', () => {
    const view = viewFor({ providers, slots: { llm: 'operator:deepseek-v4-pro' } });
    const { apply } = recordingApply(view);
    mount(createElement(ModelServicesPanel, { view, apply }));
    const rows = [
      ...document.body.querySelectorAll<HTMLElement>('[data-testid^="settings-capability-"]'),
    ];
    expect(rows).toHaveLength(6);
    expect(rows.map((row) => row.querySelectorAll('button').length)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(rows[0].textContent).toContain('DeepSeek');
    expect(rows[2].textContent).toContain('settings.serviceRows.configure');
    expect(document.body.querySelector('[data-testid^="settings-scenario-"]')).toBeNull();
  });

  it('hides built-in account plans under allowAccountPlans: false while keeping BYOK enabled', () => {
    const view = viewFor({ allowUserKeys: true, allowAccountPlans: false });
    expect(view.allowUserKeys).toBe(true);
    expect(view.presets.some((preset) => preset.id === 'olive')).toBe(false);
    expect(view.presets.some((preset) => preset.id === 'chatgpt-plan')).toBe(false);
    expect(view.presets.some((preset) => preset.id === 'openai')).toBe(true);
    const { apply } = recordingApply(view);
    mount(createElement(ModelServicesPanel, { view, apply }));
    expect(document.body.querySelector('[data-testid="quick-card-olive"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="quick-card-chatgpt-plan"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="quick-card-minimax-intl"]')).not.toBeNull();
  });
});

describe('labels and server defaults in the row picker', () => {
  const chat = groupOf('chat');
  const mountPicker = (
    view: ModelSettingsView,
    apply: ReturnType<typeof recordingApply>['apply'],
  ) =>
    mount(
      createElement(PickerBody, {
        view,
        apply,
        group: chat,
        part: chat.parts[0],
        onPart: () => {},
        onDone: () => {},
        onManage: () => {},
      }),
    );

  it('names deployment providers under allowUserKeys: false', () => {
    const view = viewFor({
      providers: { deepseek: { preset: 'deepseek', apiKey: 'sk-operator-secret-0001' } },
      slots: { llm: 'deepseek:deepseek-flash' },
      allowUserKeys: false,
    });
    expect(view.presets).toEqual([]);
    mountPicker(view, recordingApply(view).apply);
    expect(
      document.body
        .querySelector('[data-testid="picker-llm"] [role="group"]')
        ?.getAttribute('aria-label'),
    ).toBe('DeepSeek');
  });

  it('offers "Reset to server default" once the user changed it, and resets by clearing', async () => {
    const view = viewFor(
      { providers, slots: { llm: 'operator:deepseek-v4-pro' } },
      {
        config: { slots: { llm: 'operator:deepseek-flash' } },
        revision: 1,
        unreadableSecrets: [],
      },
    );
    const { apply, changes } = recordingApply(view);
    mountPicker(view, apply);
    click(byText('settings.modelSettings.picker.resetDefault'));
    await flush();
    expect(changes).toEqual([{ kind: 'slots', clear: ['llm'] }]);
  });

  it('offers no reset while the user has not changed the default', () => {
    const view = viewFor({ providers, slots: { llm: 'operator:deepseek-flash' } });
    mountPicker(view, recordingApply(view).apply);
    expect(
      document.body.querySelector('[data-picker-row][aria-pressed="true"]')?.textContent,
    ).toMatch(/deepseek/i);
    expect(document.body.textContent).not.toContain('settings.modelSettings.picker.resetDefault');
  });
});

describe('the course material extractor picker', () => {
  const openMaterials = async () => {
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
    click(document.body.querySelector<HTMLElement>('[data-testid="course-material-button"]')!);
    await flush();
  };

  it('offers the extractor while the document slot can be set', async () => {
    modelSettingsClient.adopt(viewFor({ providers, slots: { llm: 'operator:deepseek-v4-pro' } }));
    await openMaterials();
    expect(document.body.textContent).toContain('toolbar.documentExtractor');
  });

  for (const lock of [['document'], 'all'] as const) {
    it(`hides it when the administrator fixed ${lock === 'all' ? 'everything' : 'the document slot'}`, async () => {
      modelSettingsClient.adopt(
        viewFor({
          providers: {
            ...providers,
            docs: { preset: 'mineru-cloud', apiKey: 'sk-operator-secret-0009' },
          },
          slots: { llm: 'operator:deepseek-v4-pro', document: 'docs' },
          lock: lock === 'all' ? 'all' : [...lock],
        }),
      );
      await openMaterials();
      expect(document.body.textContent).not.toContain('toolbar.documentExtractor');
      expect(document.body.textContent).toContain('toolbar.courseMaterialUpload');
    });
  }
});

describe('the home toolbar model picker', () => {
  const toolbar = () =>
    createElement(GenerationToolbar, {
      maxDocumentBytes: 50 * 1024 * 1024,
      courseMaterials: [],
      onCourseMaterialsAdd: () => {},
      onCourseMaterialRemove: () => {},
      onPdfError: () => {},
      onSettingsOpen: () => {},
    });

  it('opens model-services from the home toolbar when no chat provider is configured yet', async () => {
    const view = viewFor({ allowUserKeys: true });
    modelSettingsClient.adopt(view);
    const open = vi.fn();
    mount(
      createElement(GenerationToolbar, {
        maxDocumentBytes: 50 * 1024 * 1024,
        courseMaterials: [],
        onCourseMaterialsAdd: () => {},
        onCourseMaterialRemove: () => {},
        onPdfError: () => {},
        onSettingsOpen: open,
      }),
    );
    await flush();
    click(byText('toolbar.configureProvider'));
    expect(open).toHaveBeenLastCalledWith('model-services');
  });

  it('offers the choice while llm can be set', () => {
    modelSettingsClient.adopt(viewFor({ providers, slots: { llm: 'operator:deepseek-v4-pro' } }));
    mount(toolbar());
    expect(document.body.querySelector('[aria-label="toolbar.pickModel"]')).toBeNull();
    expect(document.body.querySelector('button[aria-label*="deepseek-v4-pro"]')).not.toBeNull();
  });

  it('keeps the picker for unlocked server defaults on the stages, which choosing a default replaces', async () => {
    const config = {
      providers,
      slots: {
        llm: 'operator:deepseek-v4-pro',
        'course.outline': 'operator:deepseek-flash',
        'course.content': 'operator:deepseek-flash',
        'course.actions': 'operator:deepseek-flash',
      },
    } satisfies ModelConfigLayer['config'];
    const view = viewFor(config);
    modelSettingsClient.adopt(view);
    mount(toolbar());
    expect(document.body.querySelector('button[aria-label*="deepseek-v4-pro"]')).not.toBeNull();

    const chosen = await applyModelSettingsChange(null, {
      kind: 'slots',
      set: { llm: 'operator:deepseek-flash' },
    });
    const after = viewFor(config, { config: chosen, revision: 1, unreadableSecrets: [] });
    for (const stage of ['course.outline', 'course.content.slide', 'course.actions']) {
      expect(after.slots.find((slot) => slot.slot === stage)).toMatchObject({
        source: { kind: 'inherited', from: 'llm' },
        effective: { source: 'workspace', modelId: 'deepseek-flash' },
      });
    }
  });

  it('renders no model control at all when the administrator fixed llm', () => {
    modelSettingsClient.adopt(
      viewFor({ providers, slots: { llm: 'operator:deepseek-v4-pro' }, lock: ['llm'] }),
    );
    mount(toolbar());
    expect(document.body.textContent).not.toMatch(/deepseek-v4-pro|DeepSeek V4 Pro/);
    expect(document.body.querySelector('[aria-label="toolbar.pickModel"]')).toBeNull();
    expect(document.body.textContent).not.toContain('toolbar.configureProvider');
  });

  it('offers no setup shortcut where nothing can set up a language model', () => {
    modelSettingsClient.adopt(viewFor({ lock: 'all' }));
    mount(toolbar());
    expect(document.body.textContent).not.toContain('toolbar.configureProvider');
  });
});
