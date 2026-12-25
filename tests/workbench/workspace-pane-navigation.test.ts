// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useWorkspacePaneNavigation,
  type WorkspacePaneNavigation,
} from '@/lib/workbench/use-workspace-pane-navigation';
import { WorkbenchShellExtensionsProvider } from '@/lib/workbench/shell-extensions';
import type { WorkspacePanes } from '@/lib/workbench/workspace-panes';

let root: Root | null = null;
let container: HTMLDivElement | null = null;
/** The navigation as the FIRST render saw it: what a late callback holds. */
let firstRender: WorkspacePaneNavigation | null = null;

function Probe({ initial }: { readonly initial: WorkspacePanes }) {
  const navigation = useWorkspacePaneNavigation(initial);
  firstRender ??= navigation;
  return createElement(
    'div',
    null,
    createElement('output', { 'data-testid': 'state' }, JSON.stringify(navigation.panes)),
    createElement(
      'button',
      {
        'data-testid': 'push-course',
        onClick: () => navigation.push({ ...navigation.panes, courseId: 'course-2' }),
      },
      'course',
    ),
    createElement(
      'button',
      {
        'data-testid': 'replace-session',
        onClick: () => navigation.replace({ ...navigation.panes, sessionId: 'session-2' }),
      },
      'session',
    ),
    createElement(
      'button',
      {
        'data-testid': 'open-library',
        onClick: () => navigation.push({ ...navigation.panes, view: 'library' }),
      },
      'library',
    ),
    createElement(
      'button',
      {
        'data-testid': 'push-current',
        onClick: () => navigation.push(navigation.panes),
      },
      'current',
    ),
  );
}

const state = () => container?.querySelector('[data-testid="state"]')?.textContent;
const click = async (testId: string) => {
  const button = container?.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement;
  await act(async () => button.click());
};

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.history.replaceState(null, '', '/workspace?session=session-1&course=course-1');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      createElement(Probe, {
        initial: { sessionId: 'session-1', courseId: 'course-1' },
      }),
    ),
  );
});

afterEach(async () => {
  firstRender = null;
  if (root) await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe('workspace pane navigation', () => {
  it('retains the embedding route on push and replace without copying unrelated parameters', async () => {
    window.history.replaceState(null, '', '/embed/studio?source=demo');
    await act(async () => {
      root!.render(
        createElement(
          WorkbenchShellExtensionsProvider,
          { value: { preservePathname: true } },
          createElement(Probe, { initial: { sessionId: 's', courseId: null } }),
        ),
      );
    });
    await click('push-course');
    expect(window.location.pathname + window.location.search).toBe(
      '/embed/studio?session=s&course=course-2',
    );
    await click('replace-session');
    expect(window.location.pathname + window.location.search).toBe(
      '/embed/studio?session=session-2&course=course-2',
    );
    await click('open-library');
    expect(window.location.pathname).toBe('/embed/studio');
    expect(new URLSearchParams(window.location.search).get('view')).toBe('library');

    window.history.replaceState(null, '', '/embed/studio?session=restored');
    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(JSON.parse(state()!)).toEqual({ sessionId: 'restored', courseId: null });
    await click('push-course');
    expect(window.location.pathname + window.location.search).toBe(
      '/embed/studio?session=restored&course=course-2',
    );
  });

  it('still canonicalizes navigation from the home page by default', async () => {
    window.history.replaceState(null, '', '/');
    await click('push-course');
    expect(window.location.pathname).toBe('/workspace');
  });

  it('updates pane state and the address bar through native history', async () => {
    const push = vi.spyOn(window.history, 'pushState');
    const replace = vi.spyOn(window.history, 'replaceState');

    await click('push-course');
    expect(state()).toBe('{"sessionId":"session-1","courseId":"course-2"}');
    expect(window.location.pathname + window.location.search).toBe(
      '/workspace?session=session-1&course=course-2',
    );
    expect(push).toHaveBeenCalledWith(null, '', '/workspace?session=session-1&course=course-2');

    await click('replace-session');
    expect(state()).toBe('{"sessionId":"session-2","courseId":"course-2"}');
    expect(replace).toHaveBeenCalledWith(null, '', '/workspace?session=session-2&course=course-2');
  });

  it('restores the exact URL snapshot on browser back/forward', async () => {
    window.history.replaceState(null, '', '/workspace?course=course-history');
    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));

    expect(state()).toBe('{"sessionId":null,"courseId":"course-history"}');
  });

  it('does not create duplicate history entries for the current pane state', async () => {
    const push = vi.spyOn(window.history, 'pushState');
    await click('push-current');
    expect(push).not.toHaveBeenCalled();
  });

  it('opens the knowledge base as its own history entry, and Back leaves it', async () => {
    const push = vi.spyOn(window.history, 'pushState');
    await click('open-library');
    expect(push).toHaveBeenCalledWith(
      null,
      '',
      '/workspace?session=session-1&course=course-1&view=library',
    );
    window.history.replaceState(null, '', '/workspace?session=session-1&course=course-1');
    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(state()).toBe('{"sessionId":"session-1","courseId":"course-1"}');
  });

  it('decides a late update from the panes as they are when it runs', async () => {
    const push = vi.spyOn(window.history, 'pushState');
    const replace = vi.spyOn(window.history, 'replaceState');
    await click('open-library');
    push.mockClear();
    // A callback created before the page opened, finishing after.
    await act(async () =>
      firstRender!.update((current) => ({
        next: { ...current, sessionId: 'session-late' },
        mode: current.view ? 'replace' : 'push',
      })),
    );
    expect(state()).toBe('{"sessionId":"session-late","courseId":"course-1","view":"library"}');
    expect(push).not.toHaveBeenCalled();
    expect(replace).toHaveBeenLastCalledWith(
      null,
      '',
      '/workspace?session=session-late&course=course-1&view=library',
    );
    await act(async () => firstRender!.update(() => null));
    expect(state()).toBe('{"sessionId":"session-late","courseId":"course-1","view":"library"}');
  });
});
