// @vitest-environment jsdom
/**
 * The "Manage storage" link that ends every quota message (#2634): where it
 * goes from inside the workspace, where it goes from anywhere else, and when
 * it is not shown at all.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ workbench: true }));
vi.mock('@/lib/config/feature-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/config/feature-flags')>()),
  isWorkbenchEnabled: () => flags.workbench,
}));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import { ManageStorageLink } from '@/components/workbench/ManageStorageLink';
import {
  KNOWLEDGE_BASE_REQUEST_EVENT,
  knowledgeBaseHref,
} from '@/lib/workbench/knowledge-base-request';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  flags.workbench = true;
  document.body.replaceChildren();
});

/** The link, rendered inside the workspace shell or outside any shell. */
async function render(inWorkspace: boolean): Promise<HTMLElement | null> {
  const container = document.createElement('div');
  if (inWorkspace) container.className = 'ws-root';
  document.body.append(container);
  const host = createRoot(container);
  root = host;
  await act(async () => host.render(createElement(ManageStorageLink, {})));
  return container.querySelector<HTMLElement>('a');
}

describe('the manage storage link', () => {
  it('points at the knowledge base and is labelled as the way to manage storage', async () => {
    const link = (await render(false))!;
    expect(knowledgeBaseHref()).toBe('/workspace?view=library');
    expect(link.getAttribute('href')).toBe('/workspace?view=library');
    expect(link.textContent).toBe('workspace.knowledgeBase.usage.manageStorage');
  });

  it('asks the workspace to open its knowledge base instead of leaving the page', async () => {
    const link = (await render(true))!;
    const asked = vi.fn();
    window.addEventListener(KNOWLEDGE_BASE_REQUEST_EVENT, asked);
    try {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      await act(async () => {
        link.dispatchEvent(event);
      });
      expect(asked).toHaveBeenCalledTimes(1);
      // A plain navigation would reload the editor the message sits in.
      expect(event.defaultPrevented).toBe(true);
    } finally {
      window.removeEventListener(KNOWLEDGE_BASE_REQUEST_EVENT, asked);
    }
  });

  it('stays a plain link outside the workspace', async () => {
    const link = (await render(false))!;
    const asked = vi.fn();
    window.addEventListener(KNOWLEDGE_BASE_REQUEST_EVENT, asked);
    try {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      await act(async () => {
        link.dispatchEvent(event);
      });
      expect(asked).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    } finally {
      window.removeEventListener(KNOWLEDGE_BASE_REQUEST_EVENT, asked);
    }
  });

  it('is not shown without the workbench, which has no knowledge base to manage storage from', async () => {
    flags.workbench = false;
    expect(await render(true)).toBeNull();
  });
});
