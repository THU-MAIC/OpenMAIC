// @vitest-environment jsdom
import {
  act,
  StrictMode,
  createElement,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const layout = vi.hoisted(
  () =>
    new Map<
      string,
      (sizes: Record<string, number>, meta: { isUserInteraction: boolean }) => void
    >(),
);
const panelSizes = vi.hoisted(() => new Map<string, number>());
const resizePanel = vi.hoisted(() => vi.fn<(id: string, size: number | string) => void>());
// Drive the panel API and the committed-layout notifications separately.
vi.mock('react-resizable-panels', () => ({
  usePanelRef: () => useRef(null),
  Group: ({
    children,
    onLayoutChanged,
  }: {
    children: { props: { id: string } }[];
    onLayoutChanged: typeof layout extends Map<string, infer T> ? T : never;
  }) => {
    layout.set(children[0]!.props.id, onLayoutChanged);
    return createElement('div', null, children as unknown as ReactNode);
  },
  Panel: ({
    children,
    defaultSize,
    groupResizeBehavior,
    id,
    minSize,
    panelRef,
  }: {
    children: ReactNode;
    defaultSize: string;
    groupResizeBehavior?: string;
    id: string;
    minSize: string | number;
    panelRef: Ref<unknown>;
  }) => {
    useImperativeHandle(
      panelRef,
      () => ({
        getSize: () => ({ inPixels: panelSizes.get(id) ?? 768 }),
        isCollapsed: () => panelSizes.get(id) === 0,
        collapse: () => {
          panelSizes.set(id, 0);
        },
        // In the browser expand() restores a saved share; a share below the vertical
        // minimum can leave the panel at zero when its group switches axes.
        expand: () => {},
        resize: (size: number | string) => {
          resizePanel(id, size);
          if (typeof size === 'number') panelSizes.set(id, size);
        },
      }),
      [id],
    );
    return createElement(
      'div',
      {
        'data-panel': id,
        'data-min-size': minSize,
        'data-default-size': defaultSize,
        'data-resize-behavior': groupResizeBehavior,
      },
      children,
    );
  },
  Separator: () => createElement('div'),
}));
import { FloatingWindow } from '@/components/ui/floating-window';
import { WorkbenchSplit } from '@/components/scene-renderers/pbl/v3/workbench-split';
import {
  placeCompanionWindow,
  companionRestAnchor,
  placeOpeningLetter,
  readCompanionAnchor,
  restoreCompanionWindow,
  restoreCompactAnchor,
  resizeCompanionWindow,
} from '@/components/scene-renderers/pbl/v3/companion-placement';
import { useStudyDraft } from '@/components/scene-renderers/pbl/v3/use-project-drafts';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let sequence = 0;
afterEach(() => {
  layout.clear();
  panelSizes.clear();
  resizePanel.mockClear();
  vi.unstubAllGlobals();
});

function Harness({ id, preferLargerPreview }: { id: string; preferLargerPreview?: boolean }) {
  const { text, setText, showWorkspace, setShowWorkspace, showAssistant, setShowAssistant } =
    useStudyDraft(id, () => {});
  const [app, setApp] = useState(true);
  return createElement(
    'main',
    null,
    createElement('input', { value: text, onChange: () => {}, 'aria-label': 'draft' }),
    createElement('button', { onClick: () => setText('learner draft'), 'data-seed': true }, 'seed'),
    createElement('button', {
      'aria-label': 'workspace',
      'aria-pressed': showWorkspace,
      onClick: () => setShowWorkspace(!showWorkspace),
    }),
    createElement('button', {
      'aria-label': 'assistant',
      'aria-pressed': showAssistant,
      onClick: () => setShowAssistant(!showAssistant),
    }),
    createElement('output', null, String(app)),
    createElement('button', { 'aria-label': 'application', onClick: () => setApp(!app) }),
    createElement(WorkbenchSplit, {
      preferLargerPreview,
      workspace: createElement('div', null, 'editor'),
      assistant: createElement('div', null, 'chat'),
      application: createElement('iframe', { title: 'preview' }),
      showApplication: app,
      onCollapseApplication: () => setApp(false),
      showWorkspace,
      showAssistant,
      onCollapseWorkspace: () => setShowWorkspace(false),
      onCollapseAssistant: () => setShowAssistant(false),
    }),
  );
}

async function fixture(preferLargerPreview?: boolean) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(createElement(Harness, { id: `split-${++sequence}`, preferLargerPreview })),
  );
  await act(async () => host.querySelector<HTMLButtonElement>('[data-seed]')!.click());
  return {
    host,
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
function commit(group: string, sizes: Record<string, number>, isUserInteraction = true) {
  layout.get(group)!(sizes, { isUserInteraction });
}

it.each(['workspace', 'application'])(
  'restores the two-pane proportion when %s returns after a full-width sibling',
  async (pane) => {
    const f = await fixture(true);
    const toggle = f.host.querySelector<HTMLButtonElement>(`[aria-label="${pane}"]`)!;
    const solo =
      pane === 'workspace'
        ? { workspace: 0, application: 100 }
        : { workspace: 100, application: 0 };
    try {
      for (const expected of [40, 50]) {
        if (expected === 50) commit('workspace', { workspace: 50, application: 50 }, true);
        await act(async () => toggle.click());
        commit('workspace', solo, false);
        commit('workspace', { workspace: 65, application: 35 }, false);
        resizePanel.mockClear();
        await act(async () => toggle.click());
        expect(resizePanel).toHaveBeenCalledWith('workspace', `${expected}%`);
      }
    } finally {
      await f.cleanup();
    }
  },
);

it.each([
  [true, '40%', '60%', 'preserve-relative-size'],
  [false, '58.6%', '41.4%', 'preserve-pixel-size'],
] as const)(
  'sets the initial horizontal work area for preferLargerPreview=%s',
  async (prefer, editor, preview, resizeBehavior) => {
    const f = await fixture(prefer);
    try {
      const workspace = f.host.querySelector('[data-panel="workspace"]')!;
      expect(workspace.getAttribute('data-default-size')).toBe(editor);
      expect(workspace.getAttribute('data-resize-behavior')).toBe(resizeBehavior);
      expect(
        f.host.querySelector('[data-panel="application"]')!.getAttribute('data-default-size'),
      ).toBe(preview);
    } finally {
      await f.cleanup();
    }
  },
);

it('synchronizes an outer drag collapse and reopens workspace with one click without dropping drafts or the preview document', async () => {
  const f = await fixture();
  try {
    const iframe = f.host.querySelector('iframe');
    const workspace = f.host.querySelector<HTMLButtonElement>('[aria-label="workspace"]')!;
    await act(async () => commit('work-area', { 'work-area': 0, assistant: 100 }));
    expect(workspace.getAttribute('aria-pressed')).toBe('false');
    expect(f.host.querySelector('output')!.textContent).toBe('false');
    await act(async () => workspace.click());
    expect(workspace.getAttribute('aria-pressed')).toBe('true');
    expect(f.host.querySelector('input')!.value).toBe('learner draft');
    expect(f.host.querySelector('iframe')).toBe(iframe);
  } finally {
    await f.cleanup();
  }
});

it('synchronizes assistant and inner workspace collapses while keeping a valid persisted draft', async () => {
  const f = await fixture();
  try {
    const assistant = f.host.querySelector<HTMLButtonElement>('[aria-label="assistant"]')!;
    const workspace = f.host.querySelector<HTMLButtonElement>('[aria-label="workspace"]')!;
    await act(async () => commit('work-area', { 'work-area': 100, assistant: 0 }));
    expect(assistant.getAttribute('aria-pressed')).toBe('false');
    await act(async () => commit('workspace', { workspace: 0, application: 100 }));
    expect(workspace.getAttribute('aria-pressed')).toBe('false');
    expect(assistant.getAttribute('aria-pressed')).toBe('true');
    expect(f.host.querySelector('output')!.textContent).toBe('true');
    expect(f.host.querySelector('input')!.value).toBe('learner draft');
    await act(async () => workspace.click());
    expect(workspace.getAttribute('aria-pressed')).toBe('true');
  } finally {
    await f.cleanup();
  }
});

it('ignores imperative/restoration layout changes and preserves the existing application collapse callback', async () => {
  const f = await fixture();
  try {
    await act(async () => {
      commit('work-area', { 'work-area': 0, assistant: 100 }, false);
      commit('workspace', { workspace: 0, application: 0 }, false);
    });
    expect(f.host.querySelector('[aria-label="workspace"]')!.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(f.host.querySelector('output')!.textContent).toBe('true');
    await act(async () => commit('workspace', { workspace: 100, application: 0 }));
    expect(f.host.querySelector('output')!.textContent).toBe('false');
    expect(f.host.querySelector('[aria-label="workspace"]')!.getAttribute('aria-pressed')).toBe(
      'true',
    );
  } finally {
    await f.cleanup();
  }
});

it('docks the assistant into a narrow preview with the IDE closed and retains both when the IDE reopens', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(
        private readonly onResize: (entries: { contentRect: { width: number } }[]) => void,
      ) {}
      observe() {
        this.onResize([{ contentRect: { width: 768 } }]);
      }
      disconnect() {}
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (showWorkspace: boolean, showAssistant: boolean) =>
    act(async () => {
      root.render(
        createElement(WorkbenchSplit, {
          workspace: 'Editor',
          application: createElement('iframe', { title: 'Preview' }),
          assistant: createElement('button', null, 'Start learning'),
          showApplication: true,
          showWorkspace,
          showAssistant,
        }),
      );
    });
  try {
    await render(false, false);
    const iframe = host.querySelector('iframe');
    expect(panelSizes.get('assistant')).toBe(0);
    await render(false, true);
    expect(panelSizes.get('assistant')).toBe(400);
    expect(host.querySelector('[data-panel="work-area"]')?.getAttribute('data-min-size')).toBe(
      '380px',
    );
    await render(true, true);
    expect(panelSizes.get('workspace')).toBe(350);
    // Both inner panels and their divider must fit before the outer assistant begins.
    expect(host.querySelector('[data-panel="work-area"]')?.getAttribute('data-min-size')).toBe(
      '734px',
    );
    expect(host.querySelector('iframe')).toBe(iframe);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('preserves a single assistant, the reading position and the preview while floating, docking and collapsing', async () => {
  let height = 430;
  let resized: (() => void) | undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        const notify = () =>
          this.callback(
            [{ target: element, contentRect: { width: 768, height } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
        if (element === page) resized = notify;
        notify();
      }
      disconnect() {}
    },
  );
  const page = document.createElement('div');
  document.body.append(page);
  Object.defineProperties(page, {
    clientWidth: { value: 1024 },
    clientHeight: { get: () => height },
  });
  const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(page);
  const root = createRoot(page);
  const render = (mode: 'window' | 'docked' | 'closed') =>
    act(async () => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(WorkbenchSplit, {
            workspace: 'IDE',
            application: createElement('iframe', { title: 'Preview' }),
            showApplication: true,
            assistant: createElement(
              'section',
              { 'aria-label': 'Conversation' },
              createElement('header', { 'data-window-drag': '' }, 'Assistant'),
              createElement('textarea'),
              createElement('div', { role: 'log' }),
            ),
            keepAssistantMounted: true,
            floatingFace: createElement('button', { 'data-window-drag-avatar': '' }, 'Companion'),
            assistantWindow: mode === 'window',
            showAssistant: mode !== 'closed',
          }),
        ),
      );
    });
  try {
    await render('window');
    const floating = page.querySelector<HTMLElement>('[data-testid="pbl-assistant-window"]')!;
    expect(floating.firstElementChild?.children).toHaveLength(1);
    const face = floating.querySelector('[data-window-drag-avatar]');
    const conversation = floating.querySelector('.pbl-floating-conversation')!;
    expect(face).not.toBeNull();
    expect(conversation.contains(face)).toBe(false);
    expect(floating.dataset.faceX).toBe('right');
    expect(floating.dataset.faceY).toBe('bottom');
    const initialHeight = parseFloat(floating.style.height);
    await act(async () => {
      height = 768;
      resized!();
    });
    expect(parseFloat(floating.style.height)).toBeGreaterThan(initialHeight + 200);
    const startX = parseFloat(floating.style.left);
    await act(async () => {
      const pointer = (type: string, clientX: number) =>
        new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY: 30 });
      page.querySelector('[data-window-drag]')!.dispatchEvent(pointer('pointerdown', 200));
      window.dispatchEvent(pointer('pointermove', 160));
      window.dispatchEvent(pointer('pointerup', 160));
    });
    expect(parseFloat(floating.style.left)).toBe(startX - 40);
    const preview = page.querySelector('iframe');
    const input = page.querySelector('textarea')!;
    const reader = page.querySelector<HTMLElement>('[role="log"]')!;
    input.value = 'unsent question';
    reader.scrollTop = 187;
    await render('docked');
    expect(page.querySelector('[data-panel="assistant"] textarea')).toBe(input);
    expect(page.querySelector('[data-panel="work-area"]')?.getAttribute('data-min-size')).toBe(
      '12%',
    );
    await render('closed');
    expect(input.closest('[inert]')).toBeTruthy();
    await render('window');
    expect(page.querySelectorAll('textarea')).toHaveLength(1);
    expect(page.querySelector('[data-testid="pbl-assistant-window"] textarea')).toBe(input);
    expect(input.closest('[inert]')).toBeNull();
    expect(parseFloat(floating.style.left)).toBe(startX - 40);
    expect(input.value).toBe('unsent question');
    expect(page.querySelector('[role="log"]')).toBe(reader);
    expect(reader.scrollTop).toBe(187);
    expect(page.querySelector('iframe')).toBe(preview);
  } finally {
    await act(async () => root.unmount());
    offsetParent.mockRestore();
    page.remove();
  }
});

function pointer(type: string, x: number, y: number) {
  return new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
}

it('drags the expanded avatar across both midlines, resizes its pane, and restores the same face after reopening', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const page = document.createElement('div');
  document.body.append(page);
  const area = { width: 1200, height: 850 };
  Object.defineProperties(page, {
    clientWidth: { get: () => area.width },
    clientHeight: { get: () => area.height },
  });
  const parent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(page);
  const root = createRoot(page);
  const saved = `geometry-${++sequence}`;
  const onFacePlaced = vi.fn();
  const render = (open: boolean, hasFaceFooter = true) =>
    act(async () =>
      root.render(
        createElement(WorkbenchSplit, {
          workspace: 'Editor',
          assistant: 'Chat',
          assistantWindow: open,
          hasFaceFooter,
          showAssistant: open,
          keepAssistantMounted: true,
          assistantWindowKey: saved,
          onFacePlaced,
          floatingFace: createElement('button', { 'data-window-drag-avatar': '' }, 'Face'),
        }),
      ),
    );
  try {
    await render(true, false);
    const frame = page.querySelector<HTMLElement>('[data-testid="pbl-assistant-window"]')!;
    const actual = () => ({
      x: parseFloat(frame.style.left) + parseFloat(frame.style.getPropertyValue('--pbl-face-x')),
      y: parseFloat(frame.style.top) + parseFloat(frame.style.getPropertyValue('--pbl-face-y')),
    });
    expect(frame.hasAttribute('data-companion-home')).toBe(true);
    expect(area.height - actual().y - 76).toBe(40);
    await render(false, false);
    await render(true, false);
    expect(area.height - actual().y - 76).toBe(40);
    const face = frame.querySelector('button')!;
    await render(true, true);
    expect(area.height - actual().y - 76).toBe(78);
    expect(frame.querySelector('button')).toBe(face);
    const at = actual();
    await act(async () => face.dispatchEvent(pointer('pointerdown', at.x + 16, at.y + 16)));
    for (const point of [
      { x: 950, y: 470 },
      { x: 720, y: 416 },
      { x: 320, y: 270 },
      { x: 45, y: 25 },
    ]) {
      await act(async () =>
        window.dispatchEvent(pointer('pointermove', point.x + 16, point.y + 16)),
      );
      expect(actual()).toEqual(point);
      expect(frame.querySelector('button')).toBe(face);
    }
    await act(async () => window.dispatchEvent(pointer('pointerup', 61, 41)));
    expect(frame.hasAttribute('data-companion-home')).toBe(false);
    await render(true, false);
    expect(actual()).toEqual({ x: 45, y: 25 });
    expect(frame.dataset.faceX).toBe('left');
    expect(frame.dataset.faceY).toBe('top');
    expect(onFacePlaced).toHaveBeenLastCalledWith({ right: 1079, bottom: 749 });
    const width = parseFloat(frame.style.width),
      height = parseFloat(frame.style.height);
    const left = frame.style.left,
      top = frame.style.top;
    const edge = frame.querySelector('[data-window-resize="se"]')!;
    await act(async () => {
      edge.dispatchEvent(pointer('pointerdown', 610, 710));
      window.dispatchEvent(pointer('pointermove', 557, 676));
      window.dispatchEvent(pointer('pointerup', 557, 676));
    });
    expect(parseFloat(frame.style.width)).toBe(width - 53);
    expect(parseFloat(frame.style.height)).toBe(height - 34);
    expect(frame.style.left).toBe(left);
    expect(frame.style.top).toBe(top);
    expect(JSON.parse(localStorage.getItem(saved)!)).toMatchObject({
      width: width - 53,
      height: height - 34,
    });
    await render(false);
    await render(true);
    expect(actual()).toEqual({ x: 45, y: 25 });
    expect(parseFloat(frame.style.height)).toBe(height - 34);
  } finally {
    await act(async () => root.unmount());
    parent.mockRestore();
    localStorage.removeItem(saved);
    page.remove();
  }
});

it('keeps the opposite edge of a standalone whiteboard window in place when resized beyond the work area', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const page = document.createElement('div');
  document.body.append(page);
  Object.defineProperties(page, { clientWidth: { value: 1024 }, clientHeight: { value: 768 } });
  const parent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(page);
  const root = createRoot(page);
  try {
    const whiteboard = {
      initial: () => ({ x: 180, y: 130, width: 580, height: 420 }),
      testId: 'whiteboard',
      minWidth: 420,
      minHeight: 300,
      children: 'Whiteboard',
    };
    await act(async () => root.render(createElement(FloatingWindow, whiteboard)));
    const frame = page.querySelector<HTMLElement>('[data-testid="whiteboard"]')!;
    await act(async () => {
      frame
        .querySelector('[data-window-resize="nw"]')!
        .dispatchEvent(pointer('pointerdown', 180, 130));
      window.dispatchEvent(pointer('pointermove', -200, -200));
      window.dispatchEvent(pointer('pointerup', -200, -200));
    });
    expect(frame.style.left).toBe('0px');
    expect(frame.style.top).toBe('0px');
    expect(frame.style.width).toBe('760px');
    expect(frame.style.height).toBe('550px');
  } finally {
    await act(async () => root.unmount());
    parent.mockRestore();
    page.remove();
  }
});

it.each([
  {
    area: { width: 1400, height: 900 },
    anchor: { right: 40, bottom: 24 },
    pane: { x: 100, y: 14, width: 440, height: 360 },
  },
  {
    area: { width: 500, height: 800 },
    anchor: { right: 24, bottom: 16 },
    pane: { x: 14, y: 80, width: 320, height: 400 },
  },
])(
  'attaches to the moved face and restores the saved conversation dimensions in $area.width px',
  ({ area, anchor, pane }) => {
    const layout = placeCompanionWindow(area, pane, anchor);
    const actual = layout;
    expect(actual.anchor.right).toBeCloseTo(anchor.right);
    expect(actual.anchor.bottom).toBeCloseTo(anchor.bottom);
    expect(actual.pane.width).toBe(pane.width);
    expect(actual.pane.height).toBe(pane.height);
  },
);

it('only trims one row of height from the default pane when the work area is tall', () => {
  const { pane } = placeCompanionWindow({ width: 1440, height: 1000 }, null, null);
  expect([pane.width, pane.height]).toEqual([492, 704]);
});

it.each([375, 1024])(
  'keeps the face under the pointer and the pane towards the interior in four corners at %i px',
  (width) => {
    const area = { width, height: 760 };
    const first = placeCompanionWindow(area, null, null);
    expect(first.anchor).toEqual(companionRestAnchor(width));
    expect(first.pane.y + first.pane.height + 8).toBe(first.face.y);
    expect(first.pane.height).toBeLessThanOrEqual(704);
    for (const right of [12, width - first.size - 12]) {
      let last = first.corner;
      for (let bottom = 12; bottom < area.height - first.size - 6; bottom += 8) {
        const layout = placeCompanionWindow(area, null, { right, bottom }, last);
        last = layout.corner;
        expect(layout.anchor).toEqual({ right, bottom });
        const { pane, face, size } = layout;
        expect(pane.x).toBeGreaterThanOrEqual(0);
        expect(pane.y).toBeGreaterThanOrEqual(0);
        expect(pane.x + pane.width).toBeLessThanOrEqual(width);
        expect(pane.y + pane.height).toBeLessThanOrEqual(area.height);
        expect(
          pane.x + pane.width <= face.x ||
            face.x + size <= pane.x ||
            pane.y + pane.height <= face.y ||
            face.y + size <= pane.y,
        ).toBe(true);
      }
      expect(last.vertical).toBe('top');
      expect(last.horizontal).toBe(right === 12 ? 'right' : 'left');
    }
  },
);

it('keeps a pre-avatar saved panel in place and restores it with its new face anchor', () => {
  const area = { width: 1250, height: 900 };
  const saved = { x: 121, y: 95, width: 440, height: 410 };
  const legacy = restoreCompanionWindow(area, saved, null);
  expect(legacy.pane).toEqual(saved);
  expect(restoreCompanionWindow(area, saved, legacy.anchor).pane).toEqual(saved);
});

it('replaces only the old unversioned compact home that was recorded by opening the assistant', () => {
  expect(restoreCompactAnchor({ right: 40, bottom: 160 })).toBeNull();
  const choices = [
    { right: 40, bottom: 159.99 },
    { right: 39.99, bottom: 160 },
    { right: 40, bottom: 120 },
    { right: 24, bottom: 56 },
    { right: 40, bottom: 160, version: 2 },
  ];
  for (const at of choices)
    expect(restoreCompactAnchor(at)).toEqual({ right: at.right, bottom: at.bottom });
  expect(restoreCompactAnchor({ right: 40, bottom: 160 }, true)).toEqual({
    right: 40,
    bottom: 160,
  });
  expect(restoreCompactAnchor({ right: NaN, bottom: 20 })).toBeNull();
});

it.each(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'])(
  'resizes just the grabbed %s edges at the limits of a 375px RTL workbench',
  async (edge) => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const page = document.createElement('div');
    page.dir = 'rtl';
    document.body.append(page);
    Object.defineProperties(page, { clientWidth: { value: 375 }, clientHeight: { value: 690 } });
    const parent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(page);
    const root = createRoot(page);
    const saved = `resize-${++sequence}`;
    localStorage.setItem(saved, JSON.stringify({ x: 46, y: 118, width: 282, height: 330 }));
    try {
      await act(async () =>
        root.render(
          createElement(WorkbenchSplit, {
            workspace: 'Editor',
            assistant: 'Chat',
            assistantWindow: true,
            keepAssistantMounted: true,
            assistantWindowKey: saved,
            floatingFace: createElement('button', { 'data-window-drag-avatar': '' }, 'Face'),
          }),
        ),
      );
      const frame = page.querySelector<HTMLElement>('[data-testid="pbl-assistant-window"]')!;
      const handle = frame.querySelector<HTMLElement>(`[data-window-resize="${edge}"]`)!;
      if (edge.includes('w')) expect(handle.classList.contains('left-0')).toBe(true);
      if (edge.includes('e')) expect(handle.classList.contains('right-0')).toBe(true);
      const dx = edge.includes('e') ? 1000 : edge.includes('w') ? -1000 : 0;
      const dy = edge.includes('s') ? 1000 : edge.includes('n') ? -1000 : 0;
      await act(async () => {
        handle.dispatchEvent(pointer('pointerdown', 190, 270));
        window.dispatchEvent(pointer('pointermove', 190 + dx, 270 + dy));
        window.dispatchEvent(pointer('pointerup', 190 + dx, 270 + dy));
      });
      const left = parseFloat(frame.style.left),
        top = parseFloat(frame.style.top);
      expect(left).toBe(edge.includes('w') ? 6 : 46);
      expect(top).toBe(edge.includes('n') ? 6 : 118);
      expect(left + parseFloat(frame.style.width)).toBe(edge.includes('e') ? 369 : 328);
      expect(top + parseFloat(frame.style.height)).toBe(edge.includes('s') ? 684 : 448);
    } finally {
      await act(async () => root.unmount());
      parent.mockRestore();
      localStorage.removeItem(saved);
      page.remove();
    }
  },
);

it('holds the opposite edge when a full-width resize reaches the only space left for the face', () => {
  const area = { width: 375, height: 690 };
  const pane = { x: 6, y: 12, width: 363, height: 480 };
  const layout = restoreCompanionWindow(area, pane, null);
  const resized = resizeCompanionWindow(area, { ...pane, height: 678 }, layout, 's');
  expect(resized.pane.y).toBe(12);
  expect(resized.pane.y + resized.pane.height + 8).toBe(resized.face.y);
  expect(resized.face.y + resized.size).toBe(684);
});

it('uses the screenshot home and upgrades only exact v2 defaults without a saved window', () => {
  expect(companionRestAnchor(1440)).toEqual({ right: 56, bottom: 78 });
  expect(companionRestAnchor(375)).toEqual({ right: 20, bottom: 78 });
  expect(companionRestAnchor(1440, false)).toEqual({ right: 56, bottom: 40 });
  expect(companionRestAnchor(375, false)).toEqual({ right: 20, bottom: 40 });
  for (const right of [24, 12]) {
    const old = { right, bottom: 56, version: 2 };
    expect(restoreCompactAnchor(old)).toBeNull();
    expect(restoreCompactAnchor(old, true)).toEqual({ right, bottom: 56 });
    expect(restoreCompactAnchor({ ...old, version: 3 })).toEqual({ right, bottom: 56 });
    expect(restoreCompactAnchor({ ...old, right: right + 1 })).toEqual({
      right: right + 1,
      bottom: 56,
    });
  }
});

it('places the sealed and open overview towards the room and clears the attached controls', () => {
  const area = { width: 376, height: 620 };
  const face = { x: 300, y: 524, width: 56, height: 56 };
  const tools = { x: 180, y: 511, width: 110, height: 64 };
  const placed = placeOpeningLetter(area, face, tools);
  expect(placed.side).toBe('above');
  expect(face.y + placed.edge).toBe(tools.y - 12);
  expect(placed.maxHeight).toBe(tools.y - 12 - 8);
  expect(face.x + placed.sealed.left + placed.sealed.width).toBe(face.x + face.width / 2);
  expect(face.x + placed.open.left).toBe(8);
  expect(placed.open.width).toBe(360);

  const moved = { ...face, x: 6, y: 9 };
  const placedBelow = placeOpeningLetter(area, moved, { ...tools, x: 70, y: 6, height: 73 });
  expect(placedBelow.side).toBe('below');
  expect(moved.y + placedBelow.edge).toBe(6 + 73 + 12);
  expect(moved.x + placedBelow.sealed.left).toBe(moved.x + moved.width / 2);
});

it('captures scaled manual coordinates while leaving an automatically placed face responsive', () => {
  const area = document.createElement('div');
  const companion = document.createElement('div');
  const face = document.createElement('button');
  face.dataset.testid = 'pbl-companion-avatar';
  companion.append(face);
  area.append(companion);
  Object.defineProperties(area, { clientWidth: { value: 800 }, clientHeight: { value: 500 } });
  area.getBoundingClientRect = () => new DOMRect(30, 80, 400, 250);
  face.getBoundingClientRect = () => new DOMRect(320, 230, 38, 38);
  companion.setAttribute('data-companion-home', '');
  expect(readCompanionAnchor(area)).toBeNull();
  companion.removeAttribute('data-companion-home');
  expect(readCompanionAnchor(area)).toEqual({ right: 144, bottom: 124 });
});

it('fits the open overview beside a dragged avatar and its tools on a short workbench', () => {
  const area = { width: 800, height: 200 };
  const face = { x: 690, y: 62, width: 76, height: 76 };
  const tools = { x: 548, y: 55, width: 130, height: 79 };
  const placed = placeOpeningLetter(area, face, tools);
  expect(placed.side).toBe('beside');
  expect(face.x + placed.open.left + placed.open.width).toBe(tools.x - 12);
  expect(face.y + placed.edge).toBe(8);
  expect(placed.maxHeight).toBe(area.height - 16);
});

it('limits the four-stage overlay to visible pane content under changing toolbars, stacked scrolling and scaling', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const page = document.createElement('div');
  document.body.append(page);
  const root = createRoot(page);
  let stacked = false,
    scroll = 0;
  const rect = (top: number, height: number) =>
    ({
      x: 0,
      y: top,
      top,
      bottom: top + height,
      left: 0,
      right: 1200,
      width: 1200,
      height,
    }) as DOMRect;
  const sizes = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'pbl-workbench-split') return rect(100, 1000);
      if (this.hasAttribute('data-companion-content'))
        return rect(1100 - this.clientHeight * 2, this.clientHeight * 2);
      const pane = this.closest<HTMLElement>('[data-companion-pane]');
      if (!pane) return rect(0, 0);
      const ide = pane.dataset.companionPane === 'workspace';
      const top = 100 + (!ide && stacked ? 564 : 0) - scroll;
      if (this === pane) return rect(top, 560);
      if (this.hasAttribute('data-companion-toolbar'))
        return ide ? rect(top + 38, 64) : rect(top, 76);
      return rect(top, 0);
    });
  const height = vi
    .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
    .mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-companion-content')) {
        const inset =
          parseFloat(this.parentElement!.style.getPropertyValue('--pbl-companion-content-top')) ||
          0;
        return 500 - inset;
      }
      return this.dataset.testid === 'pbl-workbench-split' ? 500 : 0;
    });
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  const parent = vi
    .spyOn(HTMLElement.prototype, 'offsetParent', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return this.parentElement;
    });
  const key = `content-rect-${++sequence}`;
  localStorage.setItem(key, JSON.stringify({ x: 50, y: 140, width: 300, height: 250 }));
  const pane = (name: string) =>
    createElement(
      'section',
      { 'data-companion-pane': name },
      createElement('header', { 'data-companion-toolbar': '' }),
    );
  const render = (ide: boolean, app: boolean, four = true, open = true) =>
    act(async () =>
      root.render(
        createElement(WorkbenchSplit, {
          workspace: pane('workspace'),
          application: pane('application'),
          assistant: createElement('header', { 'data-window-drag': '' }, 'Chat'),
          assistantWindowKey: key,
          showWorkspace: ide,
          showApplication: app,
          assistantWindow: open,
          showAssistant: open,
          keepAssistantMounted: four,
          floatingFace: four ? createElement('button', null, 'Face') : undefined,
          overlay: createElement('div', { 'data-board': '' }, 'Board'),
        }),
      ),
    );
  try {
    await render(true, true, true, false);
    await render(true, true);
    const overlay = page.querySelector<HTMLElement>('[data-companion-area]')!;
    const top = () => overlay.style.getPropertyValue('--pbl-companion-content-top');
    expect(top()).toBe('59px');
    expect(
      overlay.querySelector('[data-companion-content] [data-testid="pbl-assistant-window"]'),
    ).not.toBeNull();
    expect(overlay.querySelector('[data-board]')?.closest('[data-companion-content]')).toBeNull();
    const frame = overlay.querySelector<HTMLElement>('[data-testid="pbl-assistant-window"]')!;
    expect(parseFloat(frame.style.top)).toBe(140 - 59);
    await act(async () => {
      frame.querySelector('[data-window-drag]')!.dispatchEvent(pointer('pointerdown', 240, 220));
      window.dispatchEvent(pointer('pointermove', 250, 228));
      window.dispatchEvent(pointer('pointerup', 250, 228));
    });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ x: 55, y: 144 });
    await render(false, true);
    expect(top()).toBe('46px');
    await render(true, false);
    expect(top()).toBe('59px');
    stacked = true;
    await render(true, true);
    expect(top()).toBe('59px');
    scroll = 576;
    page
      .querySelector('[data-testid="pbl-workbench-split"]')!
      .firstElementChild!.dispatchEvent(new Event('scroll'));
    expect(top()).toBe('40px');
    await render(true, true, false);
    expect(top()).toBe('');
    expect(overlay.querySelector('[data-companion-content]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    sizes.mockRestore();
    height.mockRestore();
    width.mockRestore();
    parent.mockRestore();
    localStorage.removeItem(key);
    page.remove();
  }
});
