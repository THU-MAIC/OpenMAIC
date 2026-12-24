// @vitest-environment jsdom
/**
 * The preview's ordinary progress screen, when a run pauses because the asset
 * pool had no room (#2634): it says so in the sentence of a full pool, and it
 * ends with the way to the storage panel. The outline-review screen has its own
 * error card; this is the one a run at material analysis or a scene step shows.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import i18next, { type i18n as I18n } from 'i18next';

import enUS from '@/lib/i18n/locales/en-US.json';
import type { RunView } from '@/lib/generation-run-client/types';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let i18n: I18n;
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) => i18n.t(key, options ?? {}),
    locale: 'en-US',
  }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams('run=run-AAAAAAAAAAAAAAAA'),
}));
// The link exists only where there is a knowledge base to manage storage from.
vi.mock('@/lib/config/feature-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/config/feature-flags')>()),
  isWorkbenchEnabled: () => true,
}));
const followed = vi.hoisted(() => ({ view: null as RunView | null }));
vi.mock('@/lib/generation-run-client/use-generation-run', () => ({
  useGenerationRun: () => ({
    view: followed.view,
    status: 'live',
    caughtUp: true,
    refresh: async () => {},
  }),
}));
vi.mock('@/lib/model-settings/use-model-settings', () => ({
  useModelCapabilities: () => ({ webSearch: false }),
}));
vi.mock('@/lib/generation-run-client/commands', () => ({
  confirmOutline: vi.fn(),
  holdOutline: vi.fn(),
  retryPausedRun: vi.fn(),
}));

import GenerationPreviewPage from '@/app/generation-preview/page';
import { viewFromSnapshot } from '@/lib/generation-run-client/reducer';
import { outline, snapshot } from '../generation-run-client/fixtures';

beforeAll(async () => {
  i18n = i18next.createInstance();
  await i18n.init({
    lng: 'en-US',
    resources: { 'en-US': { translation: enUS } },
    interpolation: { escapeValue: false },
  });
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= function () {};
});

let root: Root | null = null;
let host: HTMLElement;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  document.body.replaceChildren();
});

function renderPaused(error: NonNullable<RunView['error']>) {
  followed.view = viewFromSnapshot(
    snapshot({
      state: 'paused',
      step: error.step,
      seq: 8,
      outline: {
        outlines: [outline(0, 'Light')],
        languageDirective: 'English',
        taskEngineMode: false,
        revision: 1,
      },
      error,
    }),
  );
  if (!root) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(createElement(GenerationPreviewPage)));
}

const link = () => host.querySelector<HTMLElement>('[data-testid="manage-storage-link"]');

describe('the preview when the asset pool is full', () => {
  it.each(['material-analysis', 'scene:0:content'])(
    'says so at %s, and ends with the way to the storage panel',
    (step) => {
      renderPaused({
        step,
        message: 'Asset storage is full; the material images could not be stored',
        errorCode: 'ASSET_QUOTA_EXCEEDED',
        statusCode: 507,
      });
      expect(host.querySelector('h2')?.textContent).toBe(enUS.generation.generationFailed);
      expect(host.querySelector('p')?.textContent).toBe(enUS.generation.storageFull);
      expect(link()?.textContent).toBe(enUS.workspace.knowledgeBase.usage.manageStorage);
      expect(link()?.getAttribute('href')).toBe('/workspace?view=library');
    },
  );

  it('adds no link to a failure of another kind', () => {
    renderPaused({
      step: 'material-analysis',
      message: 'parse failed',
      errorCode: 'INTERNAL_ERROR',
    });
    expect(host.querySelector('p')?.textContent).toBe(enUS.generation.courseMaterialParseFailed);
    expect(link()).toBeNull();
  });
});
