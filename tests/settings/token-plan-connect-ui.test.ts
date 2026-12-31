// @vitest-environment jsdom

/**
 * Connecting a key-based token plan from the ServiceSheet against the real
 * settings service: the plan's recommended configuration is applied, and when
 * it would replace models the workspace picked the sheet asks first.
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

import { PlanKeyForm } from '@/components/settings/plan-key-form';
import type { ApplyResult, ModelSettingsChange } from '@/lib/model-settings/client';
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

async function workspaceWithOwnPicks(): Promise<ModelConfigFile> {
  let config = await applyModelSettingsChange(null, {
    kind: 'provider',
    id: 'ds',
    preset: 'deepseek',
    apiKey: 'sk-ds-key-0001',
  });
  config = await applyModelSettingsChange(config, {
    kind: 'slots',
    set: { llm: 'ds:deepseek-v4-pro', 'course.content.slide': 'ds:deepseek-flash' },
  });
  return config;
}

function mountForm(initial: ModelConfigFile | null, presetId: string) {
  let config = initial;
  const changes: ModelSettingsChange[] = [];
  const apply = vi.fn(async (change: ModelSettingsChange): Promise<ApplyResult> => {
    changes.push(change);
    config = await applyModelSettingsChange(config, change);
    return { ok: true, view: viewOf(config) };
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const view = viewOf(initial);
  const preset = view.presets.find((entry) => entry.id === presetId)!;
  act(() =>
    root.render(
      createElement(PlanKeyForm, {
        view,
        apply,
        preset,
        name: preset.name,
        onDone: () => {},
        onCancel: () => {},
      }),
    ),
  );
  return { changes, config: () => config };
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((settle) => setTimeout(settle, 0));
    });
  }
}

async function connectPlan(presetId: string, key = 'td-key-123456') {
  const input = document.body.querySelector<HTMLInputElement>(`[name="plan-api-key-${presetId}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, key);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => document.body.querySelector('form')!.requestSubmit());
  await flush();
}
const chip = (group: string) =>
  document.body.querySelector<HTMLElement>(`[data-testid="plan-capability-${group}"]`)!;
const toggle = (group: string) => act(() => chip(group).click());

describe('PlanKeyForm → connecting a plan for the capabilities switched on', () => {
  it('on a fresh workspace, sets up everything the plan recommends', async () => {
    const form = mountForm(null, 'tokendance');
    await connectPlan('tokendance');
    expect(form.changes).toEqual([
      { kind: 'provider', id: 'tokendance', preset: 'tokendance', apiKey: 'td-key-123456' },
      {
        kind: 'slots',
        set: {
          llm: 'tokendance:cogevol-base',
          'course.content.slide': 'tokendance:cogevol-slide-0828',
          'course.content.interactive': 'tokendance:cogevol-interactive-0828',
          agent: 'tokendance:deepseek-v4.1-flash',
          tts: 'tokendance:minimax-speech-2.8-turbo',
          image: 'tokendance:seedream-5.0-flash',
          video: 'tokendance:minimax-h3',
          webSearch: 'tokendance',
        },
      },
    ]);
  });

  it('starts with what has nothing chosen, so nothing in use is replaced unasked', async () => {
    const form = mountForm(await workspaceWithOwnPicks(), 'tokendance');
    expect(chip('chat').getAttribute('aria-pressed')).toBe('false');
    expect(chip('image').getAttribute('aria-pressed')).toBe('true');
    await connectPlan('tokendance');
    expect(form.config()?.slots).toMatchObject({
      llm: 'ds:deepseek-v4-pro',
      'course.content.slide': 'ds:deepseek-flash',
      image: 'tokendance:seedream-5.0-flash',
    });
  });

  it('replaces a capability in use once it is switched on', async () => {
    const form = mountForm(await workspaceWithOwnPicks(), 'tokendance');
    toggle('chat');
    await connectPlan('tokendance');
    expect(form.config()?.slots).toMatchObject({
      llm: 'tokendance:cogevol-base',
      'course.content.slide': 'tokendance:cogevol-slide-0828',
    });
  });

  it('leaves locked slots alone', async () => {
    const picks = await workspaceWithOwnPicks();
    deployment({
      providers: { operator: { preset: 'deepseek', apiKey: 'sk-operator-secret-0001' } },
      slots: { 'course.content.slide': 'operator:deepseek-v4-pro' },
      lock: ['course.content.slide'],
    });
    const form = mountForm(picks, 'tokendance');
    toggle('chat');
    await connectPlan('tokendance');
    const set = (form.changes[1] as Extract<ModelSettingsChange, { kind: 'slots' }>).set!;
    expect(set).not.toHaveProperty('course.content.slide');
    expect(set.llm).toMatch(/^tokendance:/);
  });

  it('leaves a capability that is switched off as it is', async () => {
    const form = mountForm(null, 'tokendance');
    toggle('video');
    await connectPlan('tokendance');
    expect(form.config()?.slots).not.toHaveProperty('video');
    expect(form.config()?.slots).toHaveProperty('image');
  });

  it('takes over the built-in page reader when Kimi connects', async () => {
    const form = mountForm(null, 'kimi-coding-plan');
    await connectPlan('kimi-coding-plan', 'sk-kimi-123456');
    expect(form.config()?.slots?.webFetch).toBe('kimi-coding-plan');
  });
});
