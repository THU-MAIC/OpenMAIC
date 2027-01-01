// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
const mocked = vi.hoisted(() => ({ request: vi.fn(), t: (key: string) => key }));
vi.mock('@/components/sandbox/client', () => ({
  readSandboxSettings: mocked.request,
  saveSandboxSettings: mocked.request,
}));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: mocked.t }) }));
vi.mock('next/link', () => ({ default: 'a' }));
import { SandboxSettings } from '@/components/settings/sandbox-settings';
let root: Root;
let host: HTMLElement;
const view = () => ({
  revision: 0,
  source: 'deployment',
  locked: false,
  hasOverrides: false,
  fields: {
    enabled: true,
    provider: 'e2b-compatible',
    connectionId: 'test',
    apiUrl: 'https://api.e2b.dev',
    domain: 'e2b.app',
    template: 'code',
    desktopTemplate: '',
    lifetimeMs: 300000,
    maxActive: 5,
    maxActivePerOwner: 1,
  },
  keySet: true,
  keyUnreadable: false,
  configured: true,
  activeEnvironments: 0,
  previewConfigured: true,
  checkpointConfigured: true,
});
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  }
  document.body.innerHTML = '<div id="root"></div>';
  host = document.getElementById('root')!;
  root = createRoot(host);
  mocked.request.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
const button = (key: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === `sandbox.settings.${key}`)!;
it('saves edited fields without reading or submitting the inherited key', async () => {
  mocked.request
    .mockResolvedValueOnce(view())
    .mockResolvedValueOnce({ ...view(), source: 'settings', revision: 1 });
  await act(async () => root.render(createElement(SandboxSettings)));
  expect(host.querySelector<HTMLInputElement>('#sandbox-key')!.value).toBe('');
  expect(button('save').disabled).toBe(true);
  const input = host.querySelector<HTMLInputElement>('#sandbox-template')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'updated-code',
    );
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => button('save').click());
  expect(mocked.request).toHaveBeenLastCalledWith({
    revision: 0,
    fields: { ...view().fields, template: 'updated-code' },
  });
  expect(host.textContent).toContain('sandbox.settings.saved');
  await act(async () => button('advanced').click());
  expect(button('refresh').title).toBe('sandbox.settings.settings');
  expect(button('save').disabled).toBe(true);
});
it('locks editing while environments remain outstanding', async () => {
  mocked.request.mockResolvedValue({ ...view(), activeEnvironments: 1 });
  await act(async () => root.render(createElement(SandboxSettings)));
  expect(host.querySelector('fieldset')!.hasAttribute('disabled')).toBe(true);
  expect(button('save').disabled).toBe(true);
  expect(host.textContent).toContain('sandbox.settings.activeWarning');
});
it('shows denied access without rendering editable configuration', async () => {
  mocked.request.mockRejectedValue(new Error('Administrator only'));
  await act(async () => root.render(createElement(SandboxSettings)));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('Administrator only');
  expect(host.querySelector('#sandbox-key')).toBeNull();
});

it('renders deployment-locked settings read-only and does not offer reset', async () => {
  mocked.request.mockResolvedValue({ ...view(), locked: true });
  await act(async () => root.render(createElement(SandboxSettings)));
  expect(host.querySelector('fieldset')!.hasAttribute('disabled')).toBe(true);
  expect(button('save').disabled).toBe(true);
  await act(async () => button('advanced').click());
  expect(button('reset')).toBeUndefined();
  expect(host.textContent).toContain('sandbox.settings.locked');
  expect(button('refresh').title).toBe('sandbox.settings.deployment');
});
it('resets web overrides using the current revision without resubmitting a secret', async () => {
  mocked.request
    .mockResolvedValueOnce({ ...view(), source: 'settings', hasOverrides: true, revision: 3 })
    .mockResolvedValueOnce({ ...view(), revision: 4 });
  await act(async () => root.render(createElement(SandboxSettings)));
  await act(async () => button('advanced').click());
  await act(async () => button('reset').click());
  expect(mocked.request).toHaveBeenLastCalledWith({
    revision: 3,
    reset: true,
  });
  expect(button('reset')).toBeUndefined();
  expect(button('refresh').title).toBe('sandbox.settings.deployment');
});
