import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/server/materials/upload-limits', () => ({ MATERIAL_DOCUMENT_UPLOAD_LIMIT: 524288 }));

const state = vi.hoisted(() => ({ enabled: false }));
const navigation = vi.hoisted(() => ({
  redirect: vi.fn((href: string) => {
    throw new Error(`redirect:${href}`);
  }),
  notFound: vi.fn(() => {
    throw new Error('not-found');
  }),
}));

vi.mock('next/navigation', () => navigation);
vi.mock('@/lib/workbench/entry-gate', () => ({
  isWorkbenchEntryEnabled: () => state.enabled,
}));
vi.mock('@/components/workbench/WorkspaceEntry', () => ({
  WorkspaceEntry: () => null,
}));
vi.mock('@/app/workbench/new/client', () => ({
  WorkbenchLaunchBridge: () => null,
}));
vi.mock('@/app/classic-home', () => ({
  ClassicHomePage: () => null,
}));

import { NextRequest } from 'next/server';
import type { ReactElement } from 'react';
import HomePage from '@/app/page';
import { ClassicHomePage } from '@/app/classic-home';
import { WorkspaceEntry } from '@/components/workbench/WorkspaceEntry';
import WorkbenchNewCompatibilityPage from '@/app/workbench/new/page';
import WorkspacePage from '@/app/workspace/page';
import { proxy } from '@/proxy';

describe('workbench entry routes', () => {
  beforeEach(() => {
    state.enabled = false;
    navigation.redirect.mockClear();
    navigation.notFound.mockClear();
  });

  it('redirects the workspace home instead of rendering a broken shell when disabled', () => {
    expect(() => WorkspacePage()).toThrow('redirect:/');
    expect(navigation.redirect).toHaveBeenCalledWith('/');
  });

  it('blocks legacy workbench links at the gateway but leaves the workspace redirect to the page', async () => {
    for (const path of ['/workbench', '/workbench/new']) {
      const response = await proxy(new NextRequest(`http://localhost${path}`));
      expect(response.status).toBe(404);
    }
    const workspace = await proxy(new NextRequest('http://localhost/workspace'));
    expect(workspace.headers.get('x-middleware-next')).toBe('1');
  });

  it('forwards legacy launch links when the shared entry gate is open', async () => {
    state.enabled = true;
    const response = await proxy(new NextRequest('http://localhost/workbench/new'));
    expect(response.headers.get('x-middleware-next')).toBe('1');
  });

  it('does not expose the legacy launch bridge when disabled', () => {
    expect(() => WorkbenchNewCompatibilityPage()).toThrow('not-found');
    expect(navigation.notFound).toHaveBeenCalledOnce();
  });

  it('renders both entry routes when the shared gate is enabled', () => {
    state.enabled = true;
    expect(WorkspacePage()).toBeTruthy();
    expect(WorkbenchNewCompatibilityPage()).toBeTruthy();
    expect(navigation.redirect).not.toHaveBeenCalled();
    expect(navigation.notFound).not.toHaveBeenCalled();
  });

  it('keeps the classic home at / when disabled, so the workspace redirect cannot loop', () => {
    const home = HomePage() as ReactElement;
    expect(home.type).toBe(ClassicHomePage);
    expect(home.props).toMatchObject({ maxDocumentBytes: 524288 });
    expect(navigation.redirect).not.toHaveBeenCalled();
  });

  it('renders the workspace itself at / when enabled', () => {
    state.enabled = true;
    const home = HomePage() as ReactElement;
    expect(home.type).toBe(WorkspaceEntry);
    expect(navigation.redirect).not.toHaveBeenCalled();
  });
});
