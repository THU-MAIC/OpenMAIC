// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Whiteboard } from '@openmaic/dsl';
import { expect, it, vi } from 'vitest';
import { ExplainBoard } from '@/components/scene-renderers/pbl/v3/explain-board';

vi.mock('@/components/whiteboard/whiteboard-window', () => ({
  WhiteboardWindow: ({ whiteboard }: { whiteboard: Whiteboard }) =>
    whiteboard.elements.map((element) => element.id).join(','),
}));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('shows a projected title at its draw and removes it at its delete after the window opens', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const title = {
    id: 'title',
    type: 'text' as const,
    left: 32,
    top: 32,
    width: 650,
    height: 48,
    rotate: 0,
    defaultFontName: 'Arial',
    defaultColor: '#333',
    content: '<p>First title</p>',
  };
  const replacement = { ...title, id: 'replacement', content: '<p>New title</p>' };
  const render = async (
    elements: Whiteboard['elements'],
    open: boolean,
    hidden: string[],
    kept: string[],
    stage = 'first',
  ) => {
    await act(() =>
      root.render(
        createElement(ExplainBoard, {
          key: stage,
          open,
          playing: true,
          board: {
            lastSeq: elements.length,
            whiteboard: { id: 'page', viewportSize: 1000, viewportRatio: 0.5625, elements },
          },
          hidden: new Set(hidden),
          kept: new Set(kept),
          onClose() {},
        }),
      ),
    );
  };
  try {
    await render([title], false, ['title'], []);
    // The server has replaced the title while the learner still hears the introduction.
    await render([replacement], false, ['title', 'replacement'], ['title']);
    expect(host.textContent).toBe('');
    await render([replacement], true, ['title', 'replacement'], ['title']);
    expect(host.textContent).toBe('');
    await render([replacement], true, ['replacement'], ['title']);
    expect(host.textContent).toBe('title');
    await render([replacement], true, ['replacement'], []);
    expect(host.textContent).toBe('');
    await render([replacement], true, [], []);
    expect(host.textContent).toBe('replacement');
    // A different stage has never received the old title, even with the same cue IDs.
    await render([replacement], true, ['replacement'], ['title'], 'next');
    expect(host.textContent).toBe('');
  } finally {
    await act(() => root.unmount());
  }
});
