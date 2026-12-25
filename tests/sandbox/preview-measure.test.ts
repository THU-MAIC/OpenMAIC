import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installPreviewActivity } from '../../scripts/sandbox-preview-activity.mjs';
import { PREVIEW_GRANT_TTL_MS } from '../../scripts/sandbox-preview-policy.mjs';

/**
 * The owning workbench may ask the preview shell where one element of the application is, so
 * it can point at it from outside. Nothing else may ask, and nothing but geometry is answered.
 */
const APP_ORIGIN = 'https://app.example.com';
const getter = (key: string) => ({
  get(this: Record<string, unknown>) {
    return this[key];
  },
});
const notify = vi.fn();
const owner = { postMessage: notify };
const element = { rect: { x: 40, y: 120, width: 200, height: 48, top: 120 }, revealed: 0 };
type Item = typeof element & {
  attrs?: Record<string, string>;
  caption?: string;
  hidden?: boolean;
  tag?: string;
  parent?: Item;
  pointerEvents?: string;
};
const application = {
  controls: [] as Item[],
  root: {},
  found: element as Item | null,
  asked: [] as string[],
};
const atPoint = vi.fn<() => Item | null>();
let message: (event: Record<string, unknown>) => void;
const ask = (data: unknown, from: Partial<{ source: unknown; origin: string; trusted: boolean }>) =>
  message({
    isTrusted: from.trusted ?? true,
    source: from.source ?? owner,
    origin: from.origin ?? APP_ORIGIN,
    data,
  });

beforeEach(() => {
  vi.useFakeTimers();
  notify.mockReset();
  element.revealed = 0;
  application.found = element;
  atPoint.mockReset().mockReturnValue(element);
  vi.stubGlobal('getComputedStyle', (item: Item) => ({
    pointerEvents: item.pointerEvents ?? 'auto',
  }));
  application.asked = [];
  application.controls = [];
  vi.stubGlobal('parent', owner);
  vi.stubGlobal('location', { href: 'http://preview.localhost/__openmaic_preview' });
  vi.stubGlobal('innerWidth', 800);
  vi.stubGlobal('innerHeight', 600);
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('Document', {
    prototype: Object.create(null, {
      visibilityState: getter('visibilityState'),
      documentElement: getter('root'),
      elementFromPoint: { value: atPoint },
      querySelectorAll: {
        value() {
          return application.controls;
        },
      },
      getElementById: {
        value(_id: string) {
          return application.controls.find((el) => el.attrs?.id === _id) ?? null;
        },
      },
      querySelector: {
        value(this: typeof application, selector: string) {
          this.asked.push(selector);
          return this.found;
        },
      },
    }),
  });
  vi.stubGlobal('HTMLElement', {
    prototype: Object.create(null, {
      innerText: getter('caption'),
      inert: {
        get(this: { off?: boolean }) {
          return !!this.off;
        },
        set(this: { off?: boolean }, value: boolean) {
          this.off = value;
        },
      },
    }),
  });
  vi.stubGlobal('MessageEvent', {
    prototype: Object.create(null, {
      source: getter('source'),
      origin: getter('origin'),
      data: getter('data'),
    }),
  });
  vi.stubGlobal('HTMLIFrameElement', {
    prototype: Object.create(null, { contentDocument: getter('application') }),
  });
  vi.stubGlobal('Element', {
    prototype: {
      getAttribute(this: Item, attr: string) {
        return this.attrs?.[attr] ?? null;
      },
      contains(this: Item, child: Item) {
        return this === child || this === child.parent;
      },
      matches(this: Item, selectors: string) {
        return selectors.split(',').includes(this.tag ?? 'button');
      },
      closest(this: Item) {
        return this.hidden ? this : null;
      },
      getBoundingClientRect(this: typeof element) {
        return this.rect;
      },
      scrollIntoView(this: typeof element) {
        this.revealed++;
      },
    },
  });
  // The shell registers through the native method it captured; keep what it listens for.
  vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function (
    this: EventTarget,
    name,
    listener,
  ) {
    if (name === 'message') message = listener as unknown as typeof message;
  });
  installPreviewActivity(
    { application },
    'test-only-activity-capability',
    APP_ORIGIN,
    true,
    PREVIEW_GRANT_TTL_MS,
  );
  notify.mockClear();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('answers its owner with where the element is, and brings it into view when asked to', () => {
  ask({ type: 'openmaic-preview-measure', selector: '#send', requestId: 7, reveal: true }, {});
  expect(application.asked).toEqual(['#send']);
  expect(element.revealed).toBe(1);
  expect(notify).toHaveBeenCalledWith(
    {
      type: 'openmaic-preview-rect',
      requestId: 7,
      rect: { x: 40, y: 120, width: 200, height: 48 },
      viewport: { width: 800, height: 600 },
    },
    APP_ORIGIN,
  );
  // Asking again without `reveal` only measures.
  ask({ type: 'openmaic-preview-measure', selector: '#send', requestId: 8 }, {});
  expect(element.revealed).toBe(1);
});

it('says so when nothing matches, and never throws at its owner', () => {
  application.found = null;
  ask({ type: 'openmaic-preview-measure', selector: '.missing', requestId: 1 }, {});
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ requestId: 1, rect: null }),
    APP_ORIGIN,
  );
});

it('withholds a covered control until it or its child can receive the pointer', () => {
  const askForControl = () =>
    ask({ type: 'openmaic-preview-measure', selector: '#send', requestId: 3 }, {});
  atPoint.mockReturnValue({ ...element, tag: 'dialog' });
  askForControl();
  expect(notify.mock.lastCall?.[0].rect).toBeNull();
  atPoint.mockReturnValue({ ...element, tag: 'span', parent: element });
  askForControl();
  expect(notify.mock.lastCall?.[0].rect).toBeTruthy();

  // A visual-only caption can pass pointer events through to its own parent.
  application.found = { ...element, parent: element, pointerEvents: 'none' };
  atPoint.mockReturnValue(element);
  askForControl();
  expect(notify.mock.lastCall?.[0].rect).toBeTruthy();
});

it('keeps a hidden selector from taking a visible board handoff', () => {
  const hidden = { ...element, hidden: true };
  application.found = hidden;
  ask({ type: 'openmaic-preview-measure', selector: '#details', requestId: 1, reveal: true }, {});
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ rect: null }), APP_ORIGIN);
  expect(hidden.revealed).toBe(0);
});

it('answers no one but its owner, from its owner origin, through a real event', () => {
  const request = { type: 'openmaic-preview-measure', selector: '#send', requestId: 2 };
  ask(request, { source: {} });
  ask(request, { origin: 'https://elsewhere.example.com' });
  ask(request, { trusted: false });
  expect(application.asked).toEqual([]);
  expect(notify).not.toHaveBeenCalled();
});

it('ignores a request that is not a short selector with a numbered id', () => {
  ask({ type: 'openmaic-preview-measure', selector: 'a'.repeat(201), requestId: 3 }, {});
  ask(
    { type: 'openmaic-preview-measure', selector: { toString: () => '#send' }, requestId: 4 },
    {},
  );
  ask({ type: 'openmaic-preview-measure', selector: '#send', requestId: 'five' }, {});
  expect(application.asked).toEqual([]);
  expect(notify).not.toHaveBeenCalled();
});

it('points by exact visible wording and resolves a label and its input to one control', () => {
  const caption = {
    ...element,
    tag: 'label',
    caption: 'Greeting name',
    attrs: { for: 'greeting-name' },
  };
  const field = {
    ...element,
    tag: 'input',
    attrs: { id: 'greeting-name', 'aria-label': 'Greeting name' },
  };
  application.controls = [caption, field];
  atPoint.mockReturnValue(field);
  ask(
    { type: 'openmaic-preview-measure', label: 'Greeting name', requestId: 10, reveal: true },
    {},
  );
  expect(field.revealed).toBe(1);
  expect(caption.revealed).toBe(0);
  expect(notify.mock.calls[0][0]).toEqual({
    type: 'openmaic-preview-rect',
    requestId: 10,
    rect: { x: 40, y: 120, width: 200, height: 48 },
    viewport: { width: 800, height: 600 },
  });
});

it('ignores hidden and ambiguous names, never treats a label as CSS or an input value', () => {
  const item = { ...element, caption: '＋ Add' };
  atPoint.mockReturnValue(item);
  application.controls = [item, { ...item, hidden: true }, { ...item, caption: 'Remove' }];
  const request = (label: string) =>
    ask({ type: 'openmaic-preview-measure', label, requestId: 4 }, {});
  request('Add');
  expect(notify.mock.lastCall?.[0].rect).toBeTruthy();
  application.controls.push({ ...item });
  request('Add');
  expect(notify.mock.lastCall?.[0].rect).toBeNull();
  request('#send');
  expect(notify.mock.lastCall?.[0].rect).toBeNull();
  application.controls = [{ ...element, tag: 'input', attrs: { value: 'private draft' } }];
  request('private draft');
  expect(notify.mock.lastCall?.[0].rect).toBeNull();
  expect(application.asked).toEqual([]);
  notify.mockClear();
  ask(
    { type: 'openmaic-preview-measure', label: 'Add', requestId: 5 },
    { origin: 'https://elsewhere.example.com' },
  );
  ask({ type: 'openmaic-preview-measure', label: 'x'.repeat(121), requestId: 6 }, {});
  expect(notify).not.toHaveBeenCalled();
});
