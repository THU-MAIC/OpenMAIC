// @vitest-environment jsdom
/** The pages by address, in a real router; what the pages themselves are is mocked. */
import { act, createElement, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createBrowserRouter,
  Outlet,
  RouterProvider,
  useNavigate,
  type RouteObject,
} from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BootstrapProvider } from '@/lib/bootstrap/context';
import type { Bootstrap } from '@/lib/bootstrap/types';
import type { HostWeb } from '@/lib/host/web-types';
import { createRoutes, isWorkspaceHome } from '@/web/routes';

const text = (name: string) => () => createElement('p', null, name);
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/web/layout', () => ({ Layout: () => createElement(Outlet) }));
let mounts = 0;
vi.mock('@/components/workbench/WorkspaceEntry', () => ({
  WorkspaceEntry: function Workspace() {
    const [mount] = useState(() => ++mounts);
    const navigate = useNavigate();
    return createElement(
      'button',
      { onClick: () => navigate('/workspace?course=b') },
      `workspace ${mount}`,
    );
  },
}));
vi.mock('@/web/pages/classic-home', () => ({
  ClassicHomePage: ({ maxDocumentBytes }: { maxDocumentBytes: number }) =>
    createElement('p', null, `classic ${maxDocumentBytes}`),
}));
vi.mock('@/web/pages/workbench-launch', () => ({ WorkbenchLaunchBridge: text('launch') }));
vi.mock('@/web/pages/pbl-examples', () => ({ default: text('examples') }));
vi.mock('@/web/pages/generation-preview', () => ({ default: text('preview') }));
vi.mock('@/web/pages/eval-whiteboard', () => ({ default: text('whiteboard') }));
vi.mock('@/components/classroom/ClassroomSurface', () => ({
  ClassroomSurface: ({ classroomId, variant }: { classroomId: string; variant: string }) =>
    createElement('p', null, `classroom ${classroomId} ${variant}`),
}));

const OFF: Bootstrap = {
  locale: 'en-US',
  initialMobileLayout: false,
  workbenchEnabled: false,
  sandboxWorkspaceEnabled: false,
  nativeChatEnabled: false,
  maxDocumentBytes: 524288,
  homeMode: 'classic',
};
const ON: Bootstrap = {
  ...OFF,
  workbenchEnabled: true,
  sandboxWorkspaceEnabled: true,
  homeMode: 'workspace',
};
const CORE: HostWeb = { HostProviders: ({ children }) => children };

let root: Root;
let page: HTMLElement;
const shown = (expected: string) => vi.waitFor(() => expect(page.textContent).toBe(expected));

async function visit(address: string, bootstrap: Bootstrap, host: HostWeb = CORE) {
  window.history.replaceState(null, '', address);
  const router = createBrowserRouter(createRoutes(host, bootstrap));
  await act(async () => {
    root.render(
      createElement(
        BootstrapProvider,
        { value: bootstrap },
        createElement(RouterProvider, { router }),
      ),
    );
  });
  return router;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mounts = 0;
  page = document.createElement('div');
  root = createRoot(page);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('the pages', () => {
  it.each([
    ['/', OFF, 'classic 524288'],
    ['/', ON, 'workspace 1'],
    ['/workspace', ON, 'workspace 1'],
    ['/classroom/a%20b', OFF, 'classroom a b page'],
    ['/workbench/new', ON, 'launch'],
    ['/pbl-v3', ON, 'examples'],
    ['/generation-preview', OFF, 'preview'],
    ['/eval/whiteboard', OFF, 'whiteboard'],
  ])('%s is there', async (address, bootstrap, expected) => {
    await visit(address, bootstrap);
    await shown(expected);
  });

  it.each(['/workbench/new', '/pbl-v3', '/nothing', '/classroom'])(
    '%s is not found while its feature is off, or without one',
    async (address) => {
      await visit(address, OFF);
      await vi.waitFor(() =>
        expect(page.querySelector('[data-testid="page-not-found"]')).not.toBeNull(),
      );
    },
  );

  it('sends the workspace’s address home while the workbench is off', async () => {
    await visit('/workspace?course=a', OFF);
    await shown('classic 524288');
    expect(window.location.pathname + window.location.search).toBe('/');
  });
});

describe('the workspace', () => {
  it('stays as it is over Back between its two addresses, and starts anew with a link', async () => {
    await visit('/', ON);
    await shown('workspace 1');
    // As the workspace itself writes what is open in it.
    window.history.pushState(null, '', '/workspace?course=a');
    await act(async () => {
      window.history.back();
      await new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
    });
    expect(window.location.pathname).toBe('/');
    await shown('workspace 1');

    await act(async () => page.querySelector('button')!.click());
    await shown('workspace 2');
    expect(window.location.search).toBe('?course=b');
  });
});

describe('what the host adds', () => {
  const school: RouteObject = { path: '/schools/:id', Component: text('school') };

  it('has pages of its own, but takes none of core’s', async () => {
    const host = { ...CORE, extraRoutes: [school, { path: '/', Component: text('taken') }] };
    await visit('/schools/7', OFF, host);
    await shown('school');
    await act(async () => root.render(null));
    await visit('/', OFF, host);
    await shown('classic 524288');
  });

  it('goes around the page of a course', async () => {
    const ClassroomWrapper = ({ children }: { children: ReactNode }) =>
      createElement('div', null, 'around ', children);
    await visit('/classroom/a', OFF, { ...CORE, ClassroomWrapper });
    await shown('around classroom a page');
  });

  it('decides what / is, but not that the workspace works', () => {
    expect(isWorkspaceHome(ON)).toBe(true);
    expect(isWorkspaceHome(ON, () => 'classic')).toBe(false);
    expect(isWorkspaceHome({ ...ON, homeMode: 'lobby' })).toBe(false);
    expect(isWorkspaceHome({ ...ON, homeMode: 'classic' }, () => 'workspace')).toBe(true);
    expect(isWorkspaceHome(OFF, () => 'workspace')).toBe(false);
  });
});
