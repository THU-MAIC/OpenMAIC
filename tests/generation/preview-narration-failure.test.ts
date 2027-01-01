// @vitest-environment jsdom
/**
 * The preview heading and description when a run pauses at a narration step:
 * actionable errors keep `Speech generation failed` in the heading and show
 * the specific guidance in the description; generic narration failures avoid
 * repeating the same text in both places.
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
vi.mock('react-router-dom', async (importOriginal) => {
  const navigate = vi.fn();
  return {
    ...(await importOriginal<typeof import('react-router-dom')>()),
    useNavigate: () => navigate,
    useSearchParams: () => [new URLSearchParams('run=run-AAAAAAAAAAAAAAAA'), vi.fn()],
  };
});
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

import GenerationPreviewPage from '@/web/pages/generation-preview';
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

function render(error: NonNullable<RunView['error']>) {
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

describe('the preview when a run pauses at narration', () => {
  it.each([
    [
      're-clone guidance',
      { errorCode: 'QWEN_VC_RECLONE_REQUIRED', message: 'QWEN_VC_RECLONE_REQUIRED' },
      enUS.generation.qwenCloneNewGenerationHint,
    ],
    [
      'provider quota guidance',
      { errorCode: 'PROVIDER_QUOTA_EXHAUSTED', message: 'insufficient balance', statusCode: 429 },
      enUS.errors.PROVIDER_QUOTA_EXHAUSTED,
    ],
    [
      'provider action message',
      {
        errorCode: 'PROVIDER_ACTION_REQUIRED',
        message: 'Review your account usage.',
        statusCode: 429,
      },
      'Review your account usage.',
    ],
  ])('uses the speech heading when showing %s', (_label, patch, description) => {
    render({ step: 'scene:0:narration', ...patch });
    expect(host.querySelector('h2')?.textContent).toBe(enUS.generation.speechFailed);
    expect(host.querySelector('p')?.textContent).toBe(description);
  });

  it('explains a refused key, with the code and original text one click away', () => {
    render({ step: 'outline', message: 'Incorrect API key', errorCode: 'PROVIDER_AUTH_FAILED' });
    expect(host.querySelector('p')?.textContent).toBe(enUS.errors.PROVIDER_AUTH_FAILED);
    expect(host.textContent).not.toContain('Incorrect API key');
    act(() => host.querySelector<HTMLElement>('[aria-expanded="false"]')!.click());
    expect(host.querySelector('[data-testid="technical-details"]')?.textContent).toBe(
      'PROVIDER_AUTH_FAILED\nIncorrect API key',
    );
  });

  it('avoids repeating Speech generation failed for generic narration errors', () => {
    render({
      step: 'scene:0:narration',
      message: 'tts failed',
      errorCode: 'INTERNAL_ERROR',
    });
    expect(host.querySelector('h2')?.textContent).toBe(enUS.generation.generationFailed);
    expect(host.querySelector('p')?.textContent).toBe(enUS.generation.speechFailed);
  });

  it('keeps Generation failed for non-narration steps', () => {
    render({
      step: 'scene:0:content',
      message: 'content failed',
      errorCode: 'INTERNAL_ERROR',
    });
    expect(host.querySelector('h2')?.textContent).toBe(enUS.generation.generationFailed);
  });
});
