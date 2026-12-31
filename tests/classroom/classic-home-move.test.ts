// @vitest-environment jsdom
/** The classic home asks the host before it moves a course (`beforeMoveCourse`). */
import 'fake-indexeddb/auto';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listFolders, listStages } from '@/lib/utils/stage-storage';
import { ClassicHomePage } from '@/web/pages/classic-home';
import { I18nProvider } from '@/lib/hooks/use-i18n';
import { ThemeProvider } from '@/lib/hooks/use-theme';
import {
  WorkbenchShellExtensionsProvider,
  type WorkbenchShellExtensions,
} from '@/lib/workbench/shell-extensions';

const setStageFolder = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/lib/utils/stage-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/stage-storage')>()),
  listStages: vi.fn(async () => [
    { id: 'c1', name: 'Fractions', sceneCount: 3, createdAt: 1, updatedAt: 2 },
  ]),
  listFolders: vi.fn(async () => [{ id: 'f1', name: 'Math', createdAt: 1, updatedAt: 1 }]),
  setStageFolder,
}));
vi.mock('react-router-dom', async (importOriginal) => {
  const navigate = vi.fn();
  return {
    ...(await importOriginal<typeof import('react-router-dom')>()),
    useNavigate: () => navigate,
  };
});

type BeforeMove = NonNullable<WorkbenchShellExtensions['beforeMoveCourse']>;

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (!globalThis.PointerEvent) vi.stubGlobal('PointerEvent', MouseEvent);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  setStageFolder.mockClear();
  vi.mocked(listFolders).mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function renderHome(beforeMoveCourse?: BeforeMove) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const page = createElement(ClassicHomePage, { maxDocumentBytes: 1024 });
  const value = beforeMoveCourse ? { beforeMoveCourse } : {};
  await act(async () =>
    root.render(
      createElement(
        ThemeProvider,
        null,
        createElement(
          I18nProvider,
          null,
          createElement(WorkbenchShellExtensionsProvider, { value }, page),
        ),
      ),
    ),
  );
  await vi.waitFor(() => expect(card()).toBeDefined());
}

const card = () =>
  [...document.querySelectorAll<HTMLElement>('[draggable="true"]')].find((element) =>
    element.textContent?.includes('Fractions'),
  );

/** Drop the course on the folder's tile. */
async function dropOnFolder() {
  const target = [...document.querySelectorAll<HTMLElement>('p, span')].find(
    (element) => element.textContent === 'Math',
  )!;
  const drop = new Event('drop', { bubbles: true, cancelable: true });
  Object.assign(drop, { dataTransfer: { getData: () => 'c1' } });
  await act(async () => target.dispatchEvent(drop));
}

/** Choose the folder in the course's "move to folder" menu. */
async function chooseFolder() {
  const trigger = card()!.querySelector<HTMLElement>('[aria-haspopup="menu"]')!;
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
  });
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent === 'Math',
  )!;
  await act(async () => item.click());
}

it.each(['focus', 'visibilitychange', 'both'])(
  'refreshes both lists once on %s and keeps the open course menu',
  async (event) => {
    await renderHome();
    const before = card();
    const trigger = before!.querySelector<HTMLElement>('[aria-haspopup="menu"]')!;
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    });
    const menu = document.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    vi.mocked(listStages).mockClear();
    vi.mocked(listFolders)
      .mockClear()
      .mockResolvedValueOnce([
        { id: 'f2', name: 'Geometry', order: 0, createdAt: 2, updatedAt: 2 },
      ]);
    vi.useFakeTimers();
    await act(async () => {
      if (event !== 'focus') document.dispatchEvent(new Event('visibilitychange'));
      if (event !== 'visibilitychange') window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(listStages).toHaveBeenCalledTimes(1);
    expect(listFolders).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Geometry');
    expect(card()).toBe(before);
    expect(document.querySelector('[role="menu"]')).toBe(menu);
  },
);

describe.each([
  ['dropping a course on a folder', dropOnFolder],
  ['choosing a folder in the menu', chooseFolder],
])('%s on the classic home', (_, move) => {
  it('asks the host, and leaves the course in place on a refusal', async () => {
    const beforeMoveCourse = vi.fn<BeforeMove>(async () => false);
    await renderHome(beforeMoveCourse);
    const before = card();
    await move();
    expect(beforeMoveCourse).toHaveBeenCalledExactlyOnceWith(
      { id: 'c1', name: 'Fractions' },
      { id: 'f1', name: 'Math' },
    );
    expect(setStageFolder).not.toHaveBeenCalled();
    expect(card()).toBe(before);
  });

  it.each([
    ['the host agrees', async () => true],
    ['there is no host', undefined],
  ])('moves it when %s', async (_name, beforeMoveCourse) => {
    await renderHome(beforeMoveCourse);
    await move();
    expect(setStageFolder).toHaveBeenCalledExactlyOnceWith('c1', 'f1');
  });
});
