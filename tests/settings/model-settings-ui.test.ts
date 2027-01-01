// @vitest-environment jsdom

/**
 * SlotPicker interactions in the Models settings: root slot clearing,
 * keyboard navigation, thinking controls on stages vs. the agent slot, and
 * keyless service setup.
 */
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? [key, ...Object.values(options)].join('|') : key,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

vi.mock('@/components/ui/select', async () => {
  const { createElement: h, Fragment } = await import('react');
  type Props = { children?: React.ReactNode };
  return {
    Select: ({
      value,
      onValueChange,
      children,
    }: Props & { value?: string; onValueChange?: (value: string) => void }) =>
      h(
        'select',
        {
          value: value ?? '',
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

import { groupOf, type CapabilityGroupId } from '@/components/settings/capability-groups';
import { PickerBody } from '@/components/settings/models/row-picker';
import {
  type ApplyResult,
  type ModelSettingsChange,
  type ModelSettingsView,
  type PresetView,
  type ProviderView,
  type SlotView,
} from '@/lib/model-settings/client';

import { makeView, withLlm, workspaceProvider } from '../model-settings/fixtures';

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
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

function mount(element: ReactElement): { host: HTMLElement; render: (next: ReactElement) => void } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(element));
  return { host, render: (next) => act(() => root.render(next)) };
}

async function flush() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((settle) => setTimeout(settle, 0));
    });
  }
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

function recordingApply(view: ModelSettingsView) {
  const changes: ModelSettingsChange[] = [];
  const apply = vi.fn(async (change: ModelSettingsChange): Promise<ApplyResult> => {
    changes.push(change);
    return { ok: true, view };
  });
  return { apply, changes };
}

function open(view: ModelSettingsView, id: CapabilityGroupId = 'chat', part = 0) {
  const recorded = recordingApply(view);
  const onDone = vi.fn();
  const group = groupOf(id);
  mount(
    createElement(PickerBody, {
      view,
      apply: recorded.apply,
      group,
      part: group.parts[part],
      onPart: () => {},
      onDone,
      onManage: () => {},
    }),
  );
  return { ...recorded, onDone };
}

const rows = () => [...document.body.querySelectorAll<HTMLElement>('[data-picker-row]')];
const press = (key: string) =>
  act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });

describe('the picker of a capability row', () => {
  it('lists every model by provider and switches with one press', async () => {
    const view = withLlm(
      makeView({ providers: [workspaceProvider('other'), workspaceProvider('acme')] }),
    );
    const { changes } = open(view);
    const groups = [...document.body.querySelectorAll('[data-testid="picker-llm"] [role="group"]')];
    // The provider in use leads.
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual(['Acme', 'other']);
    expect(rows()).toHaveLength(4);
    click(byText('Acme Small'));
    await flush();
    expect(changes).toEqual([{ kind: 'slots', set: { llm: 'acme:acme-small' } }]);
  });

  it('is one Tab stop on the model in use, moved through with the arrows', async () => {
    const { changes } = open(withLlm(makeView({ providers: [workspaceProvider('acme')] })));
    expect(rows().map((row) => row.tabIndex)).toEqual([0, -1]);
    expect(document.activeElement).toBe(rows()[0]);
    press('ArrowDown');
    expect(document.activeElement).toBe(rows()[1]);
    press('Home');
    expect(document.activeElement).toBe(rows()[0]);
    press('End');
    press('Enter');
    await flush();
    expect(changes).toEqual([{ kind: 'slots', set: { llm: 'acme:acme-small' } }]);
  });

  it('turns a capability off, but never text', async () => {
    const view = makeView({ providers: [workspaceProvider('acme')] });
    open(view);
    expect(document.body.textContent).not.toContain('settings.picker.none');
    const { changes } = open(view, 'voice');
    click(byText('settings.picker.none'));
    await flush();
    expect(changes).toEqual([{ kind: 'slots', set: { tts: null } }]);
  });
});

describe('the thinking bar', () => {
  const effortProvider = (): ProviderView => ({
    ...workspaceProvider('acme'),
    capabilities: {
      chat: {
        models: [
          {
            id: 'acme-large',
            name: 'Acme Large',
            capabilities: {
              thinking: {
                control: 'effort',
                requestAdapter: 'deepseek',
                effortValues: ['none', 'high', 'max'],
                defaultEffort: 'high',
                defaultMode: 'enabled',
                toggleable: true,
              },
            },
          },
          {
            id: 'acme-always',
            name: 'Acme Always',
            capabilities: {
              thinking: {
                control: 'effort',
                requestAdapter: 'openai',
                effortValues: ['low', 'medium', 'high'],
                defaultEffort: 'medium',
              },
            },
          },
        ],
      },
    },
  });

  const openWith = (thinking?: Record<string, unknown>, model = 'acme-large') => {
    const view = withLlm(makeView({ providers: [effortProvider()] }), `acme:${model}`);
    const llm = view.slots.find((slot) => slot.slot === 'llm')!;
    if (thinking) llm.assignment = { model: `acme:${model}`, thinking } as SlotView['assignment'];
    return open(view);
  };
  const bar = () => document.body.querySelector('[data-testid="picker-thinking"]');
  const steps = () => [...(bar()?.querySelectorAll('button') ?? [])].map((b) => b.textContent);

  it('offers automatic and the usual steps the model has', () => {
    openWith(undefined, 'acme-always');
    expect(steps()).toEqual(['auto', 'low', 'medium', 'high'].map((s) => `settings.picker.${s}`));
  });

  it('keeps a depth set elsewhere visible, and automatic drops it', async () => {
    const { changes } = openWith({ mode: 'enabled', effort: 'max' });
    expect(steps()).toEqual(['settings.picker.auto', 'settings.picker.high', 'max']);
    click(byText('settings.picker.auto'));
    await flush();
    expect(changes).toEqual([{ kind: 'slots', set: { llm: 'acme:acme-large' } }]);
  });

  it('saves a depth with the model', async () => {
    const { changes } = openWith();
    click(byText('settings.picker.high'));
    await flush();
    expect(changes).toMatchObject([
      { kind: 'slots', set: { llm: { model: 'acme:acme-large', thinking: { effort: 'high' } } } },
    ]);
  });

  it('is absent for a model that cannot reason', () => {
    open(withLlm(makeView({ providers: [workspaceProvider('acme')] })));
    expect(bar()).toBeNull();
  });
});

describe('services without a key', () => {
  it('adds and chooses one, from an empty workspace', async () => {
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
    const group = groupOf('voice');
    mount(
      createElement(PickerBody, {
        view: empty,
        apply,
        group,
        part: group.parts[0],
        onPart: () => {},
        onDone: () => {},
        onManage: () => {},
      }),
    );
    click(byText('settings.providerBrowserNativeTTS'));
    await flush();
    expect(changes).toEqual([
      { kind: 'provider', id: 'browser-native-tts', preset: 'browser-native-tts' },
      { kind: 'slots', set: { tts: 'browser-native-tts' } },
    ]);
    expect(bases).toEqual([1, 2]);
  });
});
