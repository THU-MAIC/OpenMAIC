// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UsageDashboard } from '@/components/settings/usage-dashboard';

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/hooks/use-theme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();
const result = (admin: boolean) =>
  new Response(
    JSON.stringify({
      access: { admin },
      storage: 'local',
      totals: { requests: 0, llmTokens: 0 },
      byDay: [],
      byModel: [],
      byKind: [],
    }),
  );
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
it('shows personal reporting and the local limitation without administrator filters', async () => {
  fetchMock.mockResolvedValueOnce(result(false));
  await act(async () => root.render(createElement(UsageDashboard)));
  expect(fetchMock.mock.calls[0][0]).toBe('/api/usage?scope=self');
  expect(host.querySelector('input')).toBeNull();
  expect(host.textContent).toContain('settings.usage.localScope');
});
it('retains administrator filters after a failed refresh and clears old totals', async () => {
  fetchMock.mockResolvedValueOnce(result(true));
  await act(async () => root.render(createElement(UsageDashboard)));
  const checkbox = host.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  await act(async () => checkbox.click());
  fetchMock.mockRejectedValueOnce(new Error('offline'));
  await act(async () => host.querySelector('button')!.click());
  expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/usage?scope=all');
  expect(host.querySelector('[role=alert]')?.textContent).toBe('settings.usage.loadFailed');
  expect(host.querySelector('input[type=checkbox]')).not.toBeNull();
  fetchMock.mockResolvedValueOnce(result(true));
  await act(async () => host.querySelector('button')!.click());
  expect(host.querySelector('[role=alert]')).toBeNull();
});
