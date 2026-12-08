// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Whiteboard } from '@openmaic/dsl';
import { expect, it, vi } from 'vitest';
import { ExplainBoard } from '@/components/scene-renderers/pbl/v3/explain-board';

vi.mock('@/components/whiteboard/whiteboard-window', () => ({
  WhiteboardWindow: ({
    whiteboard,
    actions,
  }: {
    whiteboard: Whiteboard | null;
    actions?: ReactNode;
  }) =>
    createElement(
      'section',
      null,
      actions,
      createElement(
        'output',
        { 'data-elements': JSON.stringify(whiteboard?.elements ?? []) },
        whiteboard?.elements.map((element) => element.id).join(','),
      ),
    ),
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

type Props = ComponentProps<typeof ExplainBoard>;
type Board = Props['board'];
const oldTitle = {
  id: 'title',
  type: 'text' as const,
  left: 32,
  top: 32,
  width: 520,
  height: 48,
  rotate: 0,
  defaultFontName: 'Arial',
  defaultColor: '#333',
  content: '<p>First version</p>',
};
const sheet = (...elements: Whiteboard['elements']): Whiteboard => ({
  id: 'sheet',
  viewportSize: 1000,
  viewportRatio: 0.5625,
  elements,
});
const stableBoard: Board = {
  whiteboard: sheet(oldTitle),
  lastSeq: 0,
  timeline: { sessionId: 'current', fromSeq: null, changes: [{ seq: 0, added: oldTitle.id }] },
};
const temporary = { ...oldTitle, id: 'temporary', content: '<p>Example</p>' };
const editedTitle = { ...oldTitle, content: '<p>Second version</p>' };
const coalesced: Board = {
  whiteboard: sheet(editedTitle),
  lastSeq: 3,
  timeline: {
    sessionId: 'current',
    fromSeq: 0,
    changes: [
      { seq: 1, added: temporary.id },
      { seq: 2, previous: oldTitle, index: 0 },
      { seq: 3, previous: temporary, index: 1 },
    ],
  },
};

function mountBoard() {
  const host = document.createElement('div');
  const root = createRoot(host);
  return {
    host,
    contents: () => JSON.parse(host.querySelector('output')!.dataset.elements!),
    render: (board: Board, boardCursor?: Props['boardCursor'], open = true) =>
      act(() =>
        root.render(
          createElement(ExplainBoard, {
            board,
            boardCursor,
            open,
            playing: !!boardCursor,
            onClose() {},
          }),
        ),
      ),
    unmount: () => act(() => root.unmount()),
  };
}

it('releases a coalesced draw, edit and delete only at their presented versions, including after minimize', async () => {
  const ui = mountBoard();
  try {
    await ui.render(stableBoard);
    await ui.render(coalesced, { turn: 'reply' });
    expect(ui.contents()).toEqual([oldTitle]);
    await ui.render(coalesced, { turn: 'reply' }, false);
    expect(ui.host.querySelector('output')).toBeNull();
    await ui.render(coalesced, { turn: 'reply', seq: 0 });
    expect(ui.contents()).toEqual([oldTitle]);
    await ui.render(coalesced, { turn: 'reply', seq: 1 });
    expect(ui.contents()).toEqual([oldTitle, temporary]);
    await ui.render(coalesced, { turn: 'reply', seq: 2 });
    expect(ui.contents()).toEqual([editedTitle, temporary]);
    await ui.render(coalesced, { turn: 'reply', seq: 3 });
    expect(ui.contents()).toEqual([editedTitle]);
  } finally {
    await ui.unmount();
  }
});

it('pins a history page and its count until the telling reaches the next write or wipe', async () => {
  const ui = mountBoard();
  const history = {
    id: 'previous',
    step: 'planImplementation',
    milestoneIndex: 0,
    stageIndex: 0,
    whiteboard: sheet(temporary),
  };
  const preClear = { ...history, id: 'before-clear', whiteboard: sheet(editedTitle) };
  const erased: Board = {
    lastSeq: 2,
    whiteboard: sheet(),
    pages: [history, preClear],
    timeline: {
      sessionId: 'current',
      fromSeq: 0,
      changes: [
        { seq: 1, previous: oldTitle, index: 0 },
        { seq: 2, clearedPage: preClear.id },
      ],
    },
  };
  try {
    await ui.render({ ...stableBoard, pages: [history] });
    const previousPage = () =>
      ui.host.querySelector<HTMLButtonElement>('[aria-label="pblV3.board.previous"]')!;
    await act(() => previousPage().click());
    const pager = () => ui.host.querySelector('[data-testid="pbl-board-pager"]')!.textContent;
    expect(pager()).toBe('1/2');
    await ui.render(erased, { turn: 'reply' });
    expect(pager()).toBe('1/2');
    expect(ui.contents()).toEqual([temporary]);
    await ui.render(erased, { turn: 'reply' }, false);
    expect(ui.host.querySelector('output')).toBeNull();
    await ui.render(erased, { turn: 'reply' });
    expect(pager()).toBe('1/2');
    expect(ui.contents()).toEqual([temporary]);
    await ui.render(erased, { turn: 'reply' }, false);
    await ui.render(erased, { turn: 'reply', seq: 1 });
    expect(pager()).toBe('2/2');
    expect(ui.contents()).toEqual([editedTitle]);
    await ui.render(erased, { turn: 'reply', seq: 2 });
    expect(pager()).toBe('3/3');
    await act(() => previousPage().click());
    expect(ui.contents()).toEqual([editedTitle]);
    await ui.render(erased, { turn: 'reply', seq: 2 }, false);
    const nextSession = { ...erased, timeline: { ...erased.timeline!, sessionId: 'next' } };
    await ui.render(nextSession, { turn: 'next reply', seq: 2 });
    expect(pager()).toBe('3/3');
  } finally {
    await ui.unmount();
  }
});

it('keeps an already displayed version when a past reply is retried in the same board session', async () => {
  const ui = mountBoard();
  try {
    await ui.render(coalesced);
    expect(ui.contents()).toEqual([editedTitle]);
    await ui.render(coalesced, { turn: 'retry', seq: 0 });
    expect(ui.contents()).toEqual([editedTitle]);
    await ui.render(coalesced, { turn: 'retry', seq: 2 });
    expect(ui.contents()).toEqual([editedTitle]);
    const next = { ...coalesced, timeline: { ...coalesced.timeline!, sessionId: 'another' } };
    await ui.render(next, { turn: 'retry', seq: 0 });
    expect(ui.contents()).toEqual([oldTitle]);
  } finally {
    await ui.unmount();
  }
});

it('uses its last trusted window during a gap and never carries that picture to another session', async () => {
  const ui = mountBoard();
  const later: Board = {
    whiteboard: sheet({ ...temporary, id: 'later' }),
    lastSeq: 99,
    timeline: { sessionId: 'current', fromSeq: 98, changes: [{ seq: 99, added: 'later' }] },
  };
  try {
    await ui.render(stableBoard);
    await ui.render(coalesced, { turn: 'reply', seq: 0 });
    await ui.render(later, { turn: 'reply', seq: 1 });
    expect(ui.contents()).toEqual([oldTitle, temporary]);
    await ui.render(later, { turn: 'reply', seq: 25 });
    expect(ui.contents()).toEqual([oldTitle, temporary]);
    // An authoritative empty board (e.g. a removed session) revokes any retained window.
    await ui.render(
      {
        whiteboard: null,
        lastSeq: null,
        timeline: { sessionId: 'current', fromSeq: null, changes: [] },
      },
      { turn: 'reply', seq: 1 },
    );
    expect(ui.contents()).toEqual([]);
    await ui.render(coalesced, { turn: 'reply', seq: 2 });
    expect(ui.contents()).toEqual([editedTitle, temporary]);
    await ui.render(
      { ...later, timeline: { ...later.timeline!, sessionId: 'next' } },
      { turn: 'new' },
    );
    expect(ui.contents()).toEqual([]);
    await ui.render(later);
    expect(ui.contents()).toEqual(later.whiteboard!.elements);
  } finally {
    await ui.unmount();
  }
});
