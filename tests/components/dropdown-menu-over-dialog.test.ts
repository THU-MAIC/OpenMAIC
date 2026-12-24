// @vitest-environment jsdom
/**
 * Menus and dialogs share one z-index, so the one later in the document is on
 * top. The settings dialog opened over the workspace is portalled to the body,
 * after the workspace: a menu inside that dialog must be placed after it, not
 * in the workspace, where it would open hidden underneath.
 */
import { act, createElement as h, createRef, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const menu = (ref?: Ref<HTMLButtonElement>) =>
  h(
    DropdownMenu,
    null,
    h(DropdownMenuTrigger, { ref }, 'More'),
    h(DropdownMenuContent, null, h(DropdownMenuItem, null, 'Disconnect')),
  );
const dialog = (children: ReactNode) =>
  h(
    Dialog,
    { open: true },
    h(
      DialogContent,
      null,
      h(DialogTitle, null, 'Settings'),
      h(DialogDescription, null, 'Plans'),
      children,
    ),
  );

async function openMenu(content: ReactNode) {
  await act(async () => root.render(content));
  const trigger = document.querySelector('[data-slot="dropdown-menu-trigger"]')!;
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  return document.querySelector('[role="menu"]')!;
}

it('opens above a dialog that lies over the workspace', async () => {
  const opened = await openMenu(h('div', { className: 'ws-root' }, dialog(menu())));
  const over = document.querySelector('[data-slot="dialog-content"]')!;
  expect(over.closest('.ws-root')).toBeNull();
  expect(over.compareDocumentPosition(opened) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('stays in the workspace, with its styles, when opened from there', async () => {
  const opened = await openMenu(h('div', { className: 'ws-root' }, menu()));
  expect(opened.closest('.ws-root')).not.toBeNull();
});

it('goes to the body on a page without a workspace', async () => {
  const opened = await openMenu(h('div', null, menu()));
  expect(host.contains(opened)).toBe(false);
});

it('still hands the button to the ref of the caller', async () => {
  const object = createRef<HTMLButtonElement>();
  await act(async () => root.render(menu(object)));
  const button = document.querySelector('[data-slot="dropdown-menu-trigger"]');
  expect(object.current).toBe(button);

  const calls: Array<Element | null> = [];
  const callback = (node: Element | null) => void calls.push(node);
  await act(async () => root.render(menu(callback)));
  expect(object.current).toBeNull();
  expect(calls).toEqual([button]);
  await act(async () => root.render(null));
  expect(calls).toEqual([button, null]);

  // Radix may attach a ref again when it renders; every time must be cleaned up.
  let attached = 0;
  let cleaned = 0;
  const withCleanup = () => {
    attached += 1;
    return () => void (cleaned += 1);
  };
  await act(async () => root.render(menu(withCleanup)));
  expect(attached - cleaned).toBe(1);
  await act(async () => root.render(null));
  expect(cleaned).toBe(attached);
});
