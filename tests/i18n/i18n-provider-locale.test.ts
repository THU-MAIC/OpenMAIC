// @vitest-environment jsdom
import {
  act,
  createElement,
  Fragment,
  useEffect,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { renderToString } from 'react-dom/server';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchShellExtensionsProvider } from '@/lib/workbench/shell-extensions';
import enUS from '@/lib/i18n/locales/en-US.json';
import i18n from '@/lib/i18n/config';
import {
  I18nOverridesProvider,
  I18nProvider,
  useI18n,
  useOptionalI18n,
} from '@/lib/hooks/use-i18n';
import { getClientTranslation, type Locale } from '@/lib/i18n';
import { errorText, HOST_ERRORS_NAMESPACE, type ErrorSentences } from '@/lib/i18n/error-text';

// Hold chosen locales' resource loads open, so a switch to a language that has
// not been loaded yet goes through the asynchronous path; fail others outright.
const gates = vi.hoisted(() => new Map<string, Promise<void>>());
const failing = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/i18n/load-resource', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/i18n/load-resource')>();
  return {
    ...actual,
    loadLocaleResource: async (language: string) => {
      await gates.get(language);
      if (failing.has(language)) throw new Error(`no ${language} bundle`);
      return actual.loadLocaleResource(language);
    },
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Node 25+ ships its own `localStorage` global, which shadows jsdom's.
const stored = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  clear: () => stored.clear(),
});

function gate(language: string): () => void {
  let release!: () => void;
  gates.set(language, new Promise<void>((resolve) => (release = resolve)));
  return release;
}

let switchTo: (locale: Locale) => void = () => {};

function Greeting() {
  const { t, locale, setLocale } = useI18n();
  useEffect(() => {
    switchTo = setLocale;
  });
  return createElement(
    'span',
    { 'data-locale': locale },
    t('home.greetingWithName', { name: 'Ada' }),
  );
}

function app(
  props: {
    initialLocale: Locale;
    initialResources: Record<string, unknown>;
    errorSentences?: ErrorSentences;
  },
  children: ReactNode = createElement(Greeting),
): ReactNode {
  return createElement(I18nProvider, props as ComponentProps<typeof I18nProvider>, children);
}

const enApp = () => app({ initialLocale: 'en-US', initialResources: enUS });

let container: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  document.documentElement.lang = 'en-US';
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
  gates.clear();
  failing.clear();
  document.cookie = 'locale=; Max-Age=0; Path=/';
  localStorage.clear();
  vi.restoreAllMocks();
});

async function waitFor(check: () => void) {
  for (let i = 0; i < 100; i++) {
    try {
      return check();
    } catch {
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    }
  }
  check();
}

describe('I18nProvider initial locale', () => {
  it('hydrates the server-chosen locale without re-detecting from the browser', async () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('ja-JP');
    localStorage.setItem('locale', 'en-US');

    const html = renderToString(enApp());
    expect(html).toContain('Hi, Ada');

    container.innerHTML = html;
    const recoverable: unknown[] = [];
    const consoleError = vi.spyOn(console, 'error');
    await act(async () => {
      root = hydrateRoot(container, enApp(), {
        onRecoverableError: (error) => recoverable.push(error),
      });
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(recoverable).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
    expect(container.textContent).toBe('Hi, Ada');
    // The stored choice matched, so it now lives in the cookie as well.
    expect(document.cookie).toContain('locale=en-US');
  });

  it('applies a language saved only in localStorage by an earlier version', async () => {
    document.cookie = 'locale=garbage; Path=/';
    localStorage.setItem('locale', 'zh-CN');
    await act(async () => {
      root = createRoot(container);
      root.render(enApp());
    });
    await waitFor(() => expect(container.textContent).toBe('嗨，Ada'));
    expect(document.cookie).toContain('locale=zh-CN');
  });

  it('lets a valid locale cookie win over a different localStorage value, and syncs it', async () => {
    // Lowercase, so the assertion below only holds if the cookie is written again.
    document.cookie = 'locale=en-us; Path=/';
    localStorage.setItem('locale', 'ko-KR');
    await act(async () => {
      root = createRoot(container);
      root.render(enApp());
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(container.querySelector('span')?.dataset.locale).toBe('en-US');
    expect(document.cookie).toBe('locale=en-US');
    expect(localStorage.getItem('locale')).toBe('en-US');
  });
});

describe('I18nProvider setLocale', () => {
  it('stays on the current locale when the new bundle fails to load, and can retry', async () => {
    failing.add('ru-RU');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      root = createRoot(container);
      root.render(enApp());
    });

    act(() => switchTo('ru-RU'));
    await waitFor(() => expect(document.cookie).toContain('locale=en-US'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(container.querySelector('span')?.dataset.locale).toBe('en-US');
    expect(container.textContent).toBe('Hi, Ada');
    expect(document.documentElement.lang).toBe('en-US');
    expect(localStorage.getItem('locale')).toBe('en-US');
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('ru-RU'), expect.any(Error));

    failing.clear();
    act(() => switchTo('ru-RU'));
    await waitFor(() => expect(container.querySelector('span')?.dataset.locale).toBe('ru-RU'));
    expect(document.documentElement.lang).toBe('ru-RU');
    expect(document.cookie).toContain('locale=ru-RU');
  });

  it('shows the new language once a cold resource load finishes', async () => {
    const release = gate('ja-JP');
    await act(async () => {
      root = createRoot(container);
      root.render(enApp());
    });
    expect(container.textContent).toBe('Hi, Ada');

    act(() => switchTo('ja-JP'));
    // The choice is persisted at once, so a reload during the load keeps it.
    expect(document.cookie).toContain('locale=ja-JP');
    expect(localStorage.getItem('locale')).toBe('ja-JP');

    await act(async () => release());
    await waitFor(() => expect(container.textContent).toBe('こんにちは、Adaさん'));
    expect(container.querySelector('span')?.dataset.locale).toBe('ja-JP');
    expect(document.documentElement.lang).toBe('ja-JP');
  });

  it('keeps the latest choice when an earlier switch finishes loading last', async () => {
    const releaseKo = gate('ko-KR');
    await act(async () => {
      root = createRoot(container);
      root.render(enApp());
    });

    act(() => switchTo('ko-KR'));
    act(() => switchTo('de-DE'));
    await waitFor(() => expect(container.querySelector('span')?.dataset.locale).toBe('de-DE'));

    await act(async () => releaseKo());
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(container.querySelector('span')?.dataset.locale).toBe('de-DE');
    expect(container.textContent).not.toContain('Ada님');
    expect(document.documentElement.lang).toBe('de-DE');
    expect(document.cookie).toContain('locale=de-DE');
  });
});

it('mentions Settings only when the host shows the entry', () => {
  function Notice() {
    const { t } = useI18n();
    return createElement(
      'span',
      null,
      errorText(t, 'PROVIDER_AUTH_FAILED', 'upload.generateFailed'),
      t('imageErrors.PROVIDER_UNREACHABLE'),
      errorText(t, 'RATE_LIMITED', 'upload.generateFailed'),
    );
  }
  const hidden = createElement(
    WorkbenchShellExtensionsProvider,
    { value: { hidden: ['settings'] } },
    createElement(Notice),
  );
  const html = renderToString(app({ initialLocale: 'en-US', initialResources: enUS }, hidden));
  expect(html).not.toContain('Settings');
  expect(html).toContain('administrator');
  expect(html).toContain(enUS.errors.RATE_LIMITED);
  expect(
    renderToString(app({ initialLocale: 'en-US', initialResources: enUS }, createElement(Notice))),
  ).toContain(enUS.errors.PROVIDER_AUTH_FAILED);
});

describe('the sentences of a host', () => {
  function Failure() {
    const { t, setLocale } = useI18n();
    useEffect(() => {
      switchTo = setLocale;
    });
    return createElement('span', null, errorText(t, 'NO_BALANCE', 'upload.generateFailed'));
  }
  const failure = (errorSentences?: ErrorSentences) =>
    app({ initialLocale: 'en-US', initialResources: enUS, errorSentences }, createElement(Failure));

  afterEach(() => {
    for (const locale of ['en-US', 'zh-CN']) {
      i18n.removeResourceBundle(locale, HOST_ERRORS_NAMESPACE);
    }
  });

  it('are said in the language of the page, on the server and after a switch', async () => {
    expect(renderToString(failure())).toContain(enUS.upload.generateFailed);
    const page = failure({
      'en-US': { NO_BALANCE: 'Top up to continue.' },
      'zh-CN': { NO_BALANCE: 'zh: Your balance is too low.' },
    });
    expect(renderToString(page)).toContain('Top up to continue.');

    root = createRoot(container);
    await act(async () => root!.render(page));
    expect(container.textContent).toBe('Top up to continue.');
    expect(errorText(getClientTranslation, 'NO_BALANCE', 'x')).toBe('Top up to continue.');
    await act(async () => switchTo('zh-CN'));
    await waitFor(() => expect(container.textContent).toBe('zh: Your balance is too low.'));
    // Not given in this language: the general sentence, not one in another language.
    await act(async () => switchTo('de-DE'));
    await waitFor(() =>
      expect(container.textContent).toBe(i18n.getFixedT('de-DE')('upload.generateFailed')),
    );
    expect(container.textContent).not.toBe(enUS.upload.generateFailed);
  });
});

describe('useOptionalI18n', () => {
  // A scene's thumbnail: the app draws it inside the provider, a test on its own.
  function Thumbnail() {
    const i18n = useOptionalI18n();
    return createElement('span', {}, i18n?.t('generation.sceneTypeQuiz') ?? '');
  }
  const thumbnail = () =>
    app({ initialLocale: 'en-US', initialResources: enUS }, createElement(Thumbnail));

  it('translates inside the provider, as useI18n does', () => {
    expect(renderToString(thumbnail())).toBe('<span>Quiz</span>');
  });

  it('gives undefined outside it, where useI18n throws', () => {
    expect(renderToString(createElement(Thumbnail))).toBe('<span></span>');
    function Asking() {
      useI18n();
      return null;
    }
    expect(() => renderToString(createElement(Asking))).toThrow(
      'useI18n must be used within I18nProvider',
    );
  });
});

describe('I18nOverridesProvider', () => {
  const aliases: Readonly<Record<string, string>> = {
    'workspace.sections.sessions': 'example:history',
    'workspace.sessionsEmpty': 'example:empty',
    'workspace.search.empty': 'example:noMatch',
    'workspace.newSession': 'example:create',
  };

  function Labels() {
    const { t, setLocale } = useI18n();
    useEffect(() => {
      switchTo = setLocale;
    });
    return createElement(
      'span',
      null,
      [
        t('workspace.sections.sessions'),
        t('workspace.sessionsEmpty'),
        t('workspace.search.empty', { query: 'art' }),
        t('workspace.newSession'),
      ].join(' / '),
    );
  }

  function example() {
    const scoped = createElement(
      I18nOverridesProvider,
      { aliases } as ComponentProps<typeof I18nOverridesProvider>,
      createElement(Labels),
    );
    return app(
      { initialLocale: 'en-US', initialResources: enUS },
      createElement(Fragment, null, scoped, createElement(Labels)),
    );
  }

  beforeEach(() => {
    i18n.addResourceBundle('en-US', 'example', {
      history: 'Task history',
      empty: 'No tasks yet',
      noMatch: 'No tasks for {{query}}',
    });
    i18n.addResourceBundle('zh-CN', 'example', {
      history: '历史任务',
      empty: '暂无历史任务',
      create: '新建任务',
    });
  });

  afterEach(() => {
    i18n.removeResourceBundle('en-US', 'example');
    i18n.removeResourceBundle('zh-CN', 'example');
  });

  it('scopes aliases during server rendering and keeps the source if only the fallback locale has the target', () => {
    const html = renderToString(example());
    expect(html).toContain('Task history / No tasks yet / No tasks for art / New chat');
    expect(html).toContain('Chats / No chats yet / Nothing matches “art” / New chat');
  });

  it('re-evaluates aliases after switching languages without changing sibling translations', async () => {
    root = createRoot(container);
    await act(async () => root!.render(example()));
    expect(container.firstElementChild?.textContent).toContain('Task history / No tasks yet');
    await act(async () => switchTo('zh-CN'));
    await waitFor(() =>
      expect(container.firstElementChild?.textContent).toContain('历史任务 / 暂无历史任务'),
    );
    const original = i18n.getFixedT('zh-CN');
    expect(container.firstElementChild?.textContent).toContain('新建任务');
    expect(container.lastElementChild?.textContent).toContain(
      original('workspace.sections.sessions') + ' / ' + original('workspace.sessionsEmpty'),
    );
    expect(container.firstElementChild?.textContent).toContain(
      original('workspace.search.empty', { query: 'art' }),
    );
  });
});
