// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Whiteboard } from '@openmaic/dsl';
import { expect, it, onTestFinished, vi } from 'vitest';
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
  delivery: { sessionId: 'current', writes: [{ seq: 0, put: oldTitle }] },
};
const temporary = { ...oldTitle, id: 'temporary', content: '<p>Example</p>' };
const editedTitle = { ...oldTitle, content: '<p>Second version</p>' };
const coalesced: Board = {
  whiteboard: sheet(editedTitle),
  lastSeq: 3,
  delivery: {
    sessionId: 'current',
    writes: [
      { seq: 0, put: oldTitle },
      { seq: 1, put: temporary },
      { seq: 2, currentElement: editedTitle.id },
      { seq: 3, remove: temporary.id },
    ],
  },
};

function mountBoard() {
  const host = document.createElement('div');
  const root = createRoot(host);
  onTestFinished(() => act(() => root.unmount()));
  return {
    host,
    contents: () => JSON.parse(host.querySelector('output')!.dataset.elements!),
    render: (board: Board, boardCursor?: Props['boardCursor'], open = true) =>
      act(() =>
        root.render(
          createElement(ExplainBoard, {
            board,
            studyId: 'study',
            boardCursor,
            open,
            playing: !!boardCursor,
            onClose() {},
          }),
        ),
      ),
  };
}

it('releases a coalesced draw, edit and delete only at their presented versions, including after minimize', async () => {
  const ui = mountBoard();
  await ui.render(stableBoard);
  await ui.render(coalesced, {});
  expect(ui.contents()).toEqual([oldTitle]);
  await ui.render(coalesced, {}, false);
  expect(ui.host.querySelector('output')).toBeNull();
  await ui.render(coalesced, { seq: 0 });
  expect(ui.contents()).toEqual([oldTitle]);
  await ui.render(coalesced, { seq: 1 });
  expect(ui.contents()).toEqual([oldTitle, temporary]);
  await ui.render(coalesced, { seq: 2 });
  expect(ui.contents()).toEqual([editedTitle, temporary]);
  await ui.render(coalesced, { seq: 3 });
  expect(ui.contents()).toEqual([editedTitle]);
  // Only a different board session can start at an earlier frame.
  await ui.render(coalesced, { seq: 0 });
  expect(ui.contents()).toEqual([editedTitle]);
  await ui.render(
    { ...coalesced, delivery: { ...coalesced.delivery!, sessionId: 'next' } },
    { seq: 0 },
  );
  expect(ui.contents()).toEqual([oldTitle]);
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
    delivery: {
      sessionId: 'current',
      writes: [
        { seq: 1, put: editedTitle },
        {
          seq: 2,
          clear: { id: preClear.id, milestoneIndex: 0, stageIndex: 0, step: preClear.step },
        },
      ],
    },
  };
  await ui.render({ ...stableBoard, pages: [history] });
  const previousPage = () =>
    ui.host.querySelector<HTMLButtonElement>('[aria-label="pblV3.board.previous"]')!;
  await act(() => previousPage().click());
  const pager = () => ui.host.querySelector('[data-testid="pbl-board-pager"]')!.textContent;
  expect(pager()).toBe('1/2');
  await ui.render(erased, {});
  expect(pager()).toBe('1/2');
  expect(ui.contents()).toEqual([temporary]);
  await ui.render(erased, {}, false);
  expect(ui.host.querySelector('output')).toBeNull();
  await ui.render(erased, {});
  expect(pager()).toBe('1/2');
  expect(ui.contents()).toEqual([temporary]);
  await ui.render(erased, {}, false);
  await ui.render(erased, { seq: 1 });
  expect(pager()).toBe('2/2');
  expect(ui.contents()).toEqual([editedTitle]);
  await ui.render(erased, { seq: 2 });
  expect(pager()).toBe('3/3');
  await act(() => previousPage().click());
  expect(ui.contents()).toEqual([editedTitle]);
  await ui.render(erased, { seq: 2 }, false);
  const nextSession = { ...erased, delivery: { ...erased.delivery!, sessionId: 'next' } };
  await ui.render(nextSession, { seq: 2 });
  expect(pager()).toBe('3/3');
});

it('reads a missing version, ignores a late read after a stage change, and avoids reads for inlined patches', async () => {
  const reads: { url: string; resolve: (response: Response) => void }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => new Promise<Response>((resolve) => reads.push({ url, resolve }))),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const ui = mountBoard();
  await ui.render(stableBoard);
  await ui.render(coalesced, { seq: 1 });
  expect(ui.contents()).toEqual([oldTitle, temporary]);
  expect(reads).toHaveLength(0);
  const later: Board = {
    whiteboard: sheet(editedTitle),
    lastSeq: 99,
    delivery: { sessionId: 'current', writes: [] },
  };
  await ui.render(later, { seq: 25 });
  expect(ui.contents()).toEqual([oldTitle, temporary]);
  expect(reads[0].url).toContain('boardSession=current&seq=25');
  expect(fetch).toHaveBeenCalledWith(
    reads[0].url,
    expect.objectContaining({ headers: { 'x-openmaic-sandbox': '1' } }),
  );
  await act(async () =>
    reads[0].resolve(Response.json({ whiteboard: sheet(temporary), lastSeq: 25, pages: [] })),
  );
  expect(ui.contents()).toEqual([temporary]);
  await ui.render(later, { seq: 26 });
  await ui.render({ ...later, delivery: { sessionId: 'next', writes: [] } }, {});
  await act(async () =>
    reads[1].resolve(Response.json({ whiteboard: sheet(editedTitle), lastSeq: 26, pages: [] })),
  );
  expect(ui.contents()).toEqual([]);
  await ui.render(
    { whiteboard: null, lastSeq: null, delivery: { sessionId: 'next', writes: [] } },
    {},
  );
  expect(ui.contents()).toEqual([]);
  await ui.render(later);
  expect(ui.contents()).toEqual([editedTitle]);
});

it('keeps the visible frame through a temporary read failure and cancels retries when the reply settles', async () => {
  vi.useFakeTimers();
  const later: Board = {
    whiteboard: sheet(editedTitle),
    lastSeq: 99,
    delivery: { sessionId: 'current', writes: [] },
  };
  const read = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ whiteboard: sheet(temporary), lastSeq: 8, pages: [] }))
    .mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch', read);
  const ui = mountBoard();
  try {
    await ui.render(stableBoard);
    await ui.render(later, { seq: 8 });
    expect(ui.contents()).toEqual([oldTitle]);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(ui.contents()).toEqual([temporary]);
    await ui.render(later, { seq: 17 });
    await ui.render(later);
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(read).toHaveBeenCalledTimes(3);
    expect(ui.contents()).toEqual([editedTitle]);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
