import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const identity = vi.hoisted(() => ({
  learnerKey: 'user-a',
  turn: 0,
  /** What the next question for the key waits for. */
  answer: null as Promise<string> | null,
}));
vi.mock('@/lib/runtime/learner-key', async (original) => ({
  ...(await original<typeof import('@/lib/runtime/learner-key')>()),
  learnerTurn: () => identity.turn,
  getLearnerKey: () => {
    const answer = identity.answer ?? Promise.resolve(identity.learnerKey);
    identity.answer = null;
    return answer;
  },
}));

type Position = { sceneId: string; actionIndex: number; updatedAt: number };

const course = 'stage-1';
const url = `/api/v1/courses/${course}/progress`;
const cursorKey = `maic:device:playback-cursor:${course}`;
const pageKey = `maic:device:editor-current-scene:${course}`;

let storage: Map<string, string>;
let server: Position | null;
/** What a request answers with, instead of the position. */
let failure: (() => Promise<Response>) | null;
let sent: { sceneId: string; actionIndex: number }[];
let listeners: Record<string, () => void>;

const at = (sceneId: string, actionIndex = 0) => ({ sceneId, actionIndex });
const kept = (key: string) => JSON.parse(storage.get(key) ?? 'null') as object | null;
const leave = (key: string, value: object) => storage.set(key, JSON.stringify(value));
const settle = () => vi.advanceTimersByTimeAsync(0);

/** A page of its own, as another tab or a reload is. */
async function page() {
  vi.resetModules();
  return import('@/lib/playback/position');
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T10:00:00Z') });
  storage = new Map();
  server = null;
  failure = null;
  identity.learnerKey = 'user-a';
  sent = [];
  listeners = {};
  const target = { addEventListener: (type: string, fn: () => void) => (listeners[type] = fn) };
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
    key: (n: number) => [...storage.keys()][n] ?? null,
    get length() {
      return storage.size;
    },
  });
  vi.stubGlobal('window', { ...target, localStorage });
  vi.stubGlobal('document', { ...target, visibilityState: 'hidden' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      expect(input).toBe(url);
      if (init.method === 'PUT') {
        expect(init.keepalive).toBe(true);
        sent.push(JSON.parse(String(init.body)));
      }
      if (failure) return failure();
      if (init.method === 'PUT') server = { ...sent.at(-1)!, updatedAt: Date.now() };
      return Response.json({ position: server });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the position in a course', () => {
  it('opens where the learner was on another device, and keeps nothing here', async () => {
    server = { ...at('p3', 4), updatedAt: Date.now() };
    leave(cursorKey, { ...at('p1'), updatedAt: '2026-12-24T10:00:00Z' });
    const { currentPosition, loadPosition } = await page();
    expect(await loadPosition(course)).toMatchObject(at('p3', 4));
    expect(currentPosition(course)).toMatchObject(at('p3', 4));
    await settle();
    expect(sent).toEqual([]);
    expect(storage.size).toBe(0);
  });

  it('is sent at once with a page, and at most every ten seconds while it plays', async () => {
    const { flushPositions, loadPosition, moveToPage, moveToStep } = await page();
    await loadPosition(course);
    await moveToPage(course, 'p2');
    await settle();
    expect(sent).toEqual([at('p2')]);
    expect(storage.size).toBe(0);
    moveToStep(course, at('p2', 1));
    await vi.advanceTimersByTimeAsync(9_000);
    moveToStep(course, at('p2', 2));
    expect(kept(cursorKey)).toMatchObject(at('p2', 2));
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent.slice(1)).toEqual([at('p2', 2)]);
    moveToStep(course, at('p2', 3));
    await settle();
    flushPositions();
    await settle();
    expect(sent.slice(2)).toEqual([at('p2', 3)]);
    // The same page, a page being made, and nothing new to send.
    await moveToPage(course, 'p2');
    await moveToPage(course, '__pending__');
    await moveToPage(course, null);
    listeners.pagehide();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toHaveLength(3);
  });

  it.each([
    ['the network is gone', () => Promise.reject(new TypeError('fetch failed'))],
    ['the server fails', async () => new Response(null, { status: 503 })],
  ])('goes on from this device after %s, and is sent on the next visit', async (_, answer) => {
    server = { ...at('p1'), updatedAt: Date.now() - 1_000 };
    const before = await page();
    await before.loadPosition(course);
    failure = answer;
    await before.moveToPage(course, 'p2');
    before.moveToStep(course, at('p2', 5));
    before.flushPositions();
    await settle();
    expect(kept(cursorKey)).toMatchObject(at('p2', 5));
    const offline = await page();
    expect(await offline.loadPosition(course)).toEqual(at('p2', 5));
    failure = null;
    const after = await page();
    expect(await after.loadPosition(course)).toEqual(at('p2', 5));
    await settle();
    expect(server).toMatchObject(at('p2', 5));
    expect(storage.size).toBe(0);
  });

  it.each([
    ['user-b', null],
    ['user-a', { sceneId: 'p2', actionIndex: 0 }],
  ])('is not taken over by another account of the browser: %s', async (next, expected) => {
    const before = await page();
    await before.loadPosition(course);
    failure = () => Promise.reject(new TypeError('fetch failed'));
    await before.moveToPage(course, 'p2');
    await settle();
    failure = null;
    sent = [];
    identity.learnerKey = next;
    expect(await (await page()).loadPosition(course)).toEqual(expected);
    await settle();
    expect(sent).toEqual(expected ? [expected] : []);
  });

  it('leaves the last account behind when another one takes over the page', async () => {
    const { currentPosition, flushPositions, loadPosition, moveToPage, moveToStep } = await page();
    await loadPosition(course);
    failure = () => Promise.reject(new TypeError('fetch failed'));
    await moveToPage(course, 'p2');
    moveToStep(course, at('p2', 3));
    await settle();
    failure = null;
    sent = [];

    identity.learnerKey = 'user-b';
    identity.turn += 1;
    listeners['auth-change']!();
    expect(currentPosition(course)).toBeNull();
    flushPositions();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await loadPosition(course)).toBeNull();
    expect(sent).toEqual([]);
    await moveToPage(course, 'p1');
    await settle();
    expect(sent).toEqual([at('p1')]);
  });

  it('takes no late answer about the last account for the one that took over', async () => {
    leave(cursorKey, { ...at('p2', 3), updatedAt: '2026-12-25T09:00:00Z', learnerKey: 'user-a' });
    const { loadPosition } = await page();
    let late = (_key: string) => {};
    identity.answer = new Promise((resolve) => (late = resolve));
    const before = loadPosition(course);
    await settle();
    identity.learnerKey = 'user-b';
    identity.turn += 1;
    listeners['auth-change']!();
    let answered = (_response: Response) => {};
    failure = () => new Promise((resolve) => (answered = resolve));
    const after = loadPosition(course);
    await settle();
    late('user-a');
    await settle();
    failure = null;
    answered(Response.json({ position: null }));
    expect(await before).toBeNull();
    expect(await after).toBeNull();
    await settle();
    expect(sent).toEqual([]);
    // It waits for whoever left it.
    expect(kept(cursorKey)).toMatchObject(at('p2', 3));
  });

  it('sends what is left when the network is back', async () => {
    const { moveToPage } = await page();
    failure = () => Promise.reject(new TypeError('fetch failed'));
    await moveToPage(course, 'p2');
    await settle();
    failure = null;
    listeners.online();
    await settle();
    expect(server).toMatchObject(at('p2'));
  });

  it('takes over what an earlier version kept: the later of its page and its step', async () => {
    leave(cursorKey, { ...at('p2', 6), updatedAt: '2026-12-20T10:00:00.000Z' });
    leave(pageKey, { sceneId: 'p2', updatedAt: '2026-12-20T10:05:00.000Z' });
    expect(await (await page()).loadPosition(course)).toEqual(at('p2', 6));
    await settle();
    expect(server).toMatchObject(at('p2', 6));
    expect(storage.size).toBe(0);
    server = null;
    leave(cursorKey, { ...at('p2', 6), updatedAt: '2026-12-20T10:00:00.000Z' });
    leave(pageKey, { sceneId: 'p4', updatedAt: '2026-12-20T10:05:00.000Z' });
    expect(await (await page()).loadPosition(course)).toEqual(at('p4'));
  });

  it('has one request on its way, and leaves the position of another tab', async () => {
    const { moveToPage } = await page();
    const answers: (() => void)[] = [];
    failure = () =>
      new Promise((resolve) => answers.push(() => resolve(Response.json({ position: null }))));
    for (const id of ['p1', 'p2', 'p3']) await moveToPage(course, id);
    await settle();
    expect(sent).toEqual([at('p1')]);
    answers[0]();
    await settle();
    expect(sent).toEqual([at('p1'), at('p3')]);
    leave(cursorKey, { ...at('other-tab'), updatedAt: new Date().toISOString() });
    answers[1]();
    await settle();
    expect(kept(cursorKey)).toMatchObject(at('other-tab'));
    expect(sent).toHaveLength(2);
  });

  it('forgets a deleted course and sends nothing more', async () => {
    const { currentPosition, flushPositions, forgetPosition, moveToStep } = await page();
    moveToStep(course, at('p1', 1));
    await settle();
    moveToStep(course, at('p1', 2));
    await settle();
    await forgetPosition(course);
    flushPositions();
    await vi.advanceTimersByTimeAsync(20_000);
    expect([sent.length, storage.size, currentPosition(course)]).toEqual([1, 0, null]);
  });
});
