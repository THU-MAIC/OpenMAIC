// @vitest-environment jsdom
import { RendererTextEditor, type TextEditorController } from '@openmaic/editor/react';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { handleBeforeUnload } from '@/lib/store/stage';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('hands over text typed into a slide just before the page goes', () => {
  const onContentChange = vi.fn();
  let controller: TextEditorController | null = null;
  act(() =>
    root.render(
      createElement(RendererTextEditor, {
        elementId: 'text-1',
        value: '<p>before</p>',
        defaultColor: '#000',
        defaultFontName: 'Inter',
        autoFocus: true,
        onContentChange,
        onControllerChange: (next) => {
          controller = next;
        },
      }),
    ),
  );
  act(() => controller!.execute({ command: 'replace', value: 'just typed' }));
  expect(host.contains(document.activeElement)).toBe(true);
  expect(onContentChange).not.toHaveBeenCalled();

  handleBeforeUnload({ preventDefault: vi.fn() });

  expect(onContentChange).toHaveBeenCalledOnce();
  expect(onContentChange.mock.calls[0]![0].intent.content).toContain('just typed');
});
