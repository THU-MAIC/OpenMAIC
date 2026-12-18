// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AnchoredBar } from '@/components/edit/surfaces/slide/AnchoredBar';
import { useCanvasStore } from '@/lib/store/canvas';

vi.mock('@/components/edit/surfaces/slide/use-tracked-rect', () => ({
  useTrackedRect: () => ({ left: 100, top: 100, width: 200, height: 50 }),
}));

it('dismisses the text toolbar on Escape without deselecting the element', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const canvas = useCanvasStore.getState();
  canvas.setActiveElementIdList(['text-1']);
  canvas.setEditingElementId('text-1');

  function Toolbar() {
    const elementId = useCanvasStore.use.editingElementId();
    const props = { elementId, children: 'Format' };
    return elementId ? createElement(AnchoredBar, props) : null;
  }

  try {
    await act(async () => root.render(createElement(Toolbar)));
    const dialog = '[role="dialog"][data-state="open"]';
    expect(document.querySelector(dialog)).not.toBeNull();
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      document.body.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(useCanvasStore.getState().editingElementId).toBe('');
    expect(useCanvasStore.getState().activeElementIdList).toEqual(['text-1']);
    expect(document.querySelector(dialog)).toBeNull();
  } finally {
    await act(async () => root.unmount());
    canvas.clearSelection();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});
