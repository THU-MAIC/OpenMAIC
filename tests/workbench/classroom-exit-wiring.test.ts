// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandBar } from '@/components/edit/EditShell/CommandBar';
import { TextBlock } from '@/components/workbench/chat/text-block';
import { WorkbenchCourseNavigationProvider } from '@/lib/workbench/panel-context';
import { Header } from '@/components/header';
import {
  useClassroomHref,
  WorkbenchShellExtensionsProvider,
  type WorkbenchShellExtensions,
} from '@/lib/workbench/shell-extensions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const push = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => push,
  useSearchParams: () => [new URLSearchParams(window.location.search), vi.fn()],
}));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/edit/use-course-history', () => ({ useCourseHistory: () => ({}) }));
vi.mock('@/lib/store', () => ({ useStageStore: () => 'Plants' }));
vi.mock('@/components/stage/header-controls', () => ({ HeaderControls: () => null }));

function mount(child: ReactNode, value: WorkbenchShellExtensions = {}) {
  const container = document.createElement('div');
  const root = createRoot(container);
  act(() => root.render(createElement(WorkbenchShellExtensionsProvider, { value }, child)));
  return {
    container,
    unmount: () => act(() => root.unmount()),
  };
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
  push.mockClear();
});

describe('standalone classroom navigation', () => {
  it.each([
    [undefined, '/classroom/abc'],
    [(id: string) => `/studio/lesson/${id}?from=library`, '/studio/lesson/abc?from=library'],
  ] as const)('keeps native link actions on the classroom route %s', (classroomHref, expected) => {
    const openCourse = vi.fn();
    const providerProps = {
      navigation: {
        activeCourseId: null,
        courseOptions: [],
        lookupCourse: () => null,
        openCourse,
      },
      children: createElement(TextBlock, {
        text: `[Plants](${window.location.origin}/classroom/abc)`,
        excludeCourseCards: new Set(['abc']),
      }),
    };
    const { container, unmount } = mount(
      createElement(WorkbenchCourseNavigationProvider, providerProps),
      { classroomHref },
    );
    const link = container.querySelector<HTMLAnchorElement>('a[data-variant="inline"]')!;
    expect(link.href).toBe(window.location.origin + expected);
    // Observe the browser default before cancelling it to keep jsdom on this page.
    const intercepted: boolean[] = [];
    container.addEventListener('click', (event) => {
      intercepted.push(event.defaultPrevented);
      event.preventDefault();
    });
    for (const init of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { button: 1 },
      {},
    ]) {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    }
    expect(intercepted).toEqual([false, false, false, false, true]);
    expect(openCourse).toHaveBeenCalledExactlyOnceWith('abc');
    unmount();
  });

  it.each([
    ['classic', createElement(Header, { currentSceneTitle: 'Leaves' })],
    ['workbench', createElement(Header, { currentSceneTitle: 'Leaves', workbenchControls: true })],
    ['editor', createElement(CommandBar, { title: 'Leaves' })],
  ] as const)('returns to the host after a fresh mount in %s', (_, child) => {
    window.history.replaceState(null, '', '/studio/lesson/1?returnTo=home');
    const { container, unmount } = mount(child, { classroomExitHref: '/studio?view=library' });
    const button = container.querySelector<HTMLButtonElement>(
      '[aria-label="workbench.common.backToWorkspace"]',
    );
    expect(button).not.toBeNull();
    act(() => button!.click());
    expect(push).toHaveBeenCalledExactlyOnceWith('/studio?view=library');
    unmount();
  });

  it.each([
    'https://example.org',
    '//example.org',
    '/a/..//example.org',
    '/\\example.org',
    'javascript:void(0)',
  ])('ignores a non-local host route %s on entry and exit', (href) => {
    function Link() {
      const build = useClassroomHref();
      return createElement('a', { href: build('id/1') });
    }
    const value = { classroomHref: () => href, classroomExitHref: href };
    const entry = mount(createElement(Link), value);
    expect(entry.container.querySelector('a')?.getAttribute('href')).toBe('/classroom/id%2F1');
    entry.unmount();

    window.history.replaceState(null, '', '/classroom/1?from=workspace');
    const exit = mount(createElement(Header, { currentSceneTitle: 'Leaves' }), value);
    act(() => exit.container.querySelector('button')!.click());
    expect(push).toHaveBeenCalledExactlyOnceWith('/workspace');
    exit.unmount();
  });

  it('never treats a query parameter as a return URL', () => {
    window.history.replaceState(null, '', '/classroom/1?returnTo=/studio');
    const { container, unmount } = mount(createElement(Header, { currentSceneTitle: 'Leaves' }));
    const button = container.querySelector<HTMLButtonElement>(
      '[aria-label="generation.backToHome"]',
    );
    act(() => button!.click());
    expect(push).toHaveBeenCalledExactlyOnceWith('/');
    unmount();
  });
});
