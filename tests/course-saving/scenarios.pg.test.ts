/**
 * Autosave of the editor end to end: the stage store and its save queue in
 * one or two tabs, the web routes, the Runtime and PostgreSQL. What the user
 * was told is saved must be on the server, and nobody else's change may be
 * gone. Only chats and the device's reading position are left out.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));
vi.mock('@/lib/utils/chat-storage-lock', () => ({
  withRuntimeStorageSharedLock: (callback: () => unknown) => callback(),
  withRuntimeStorageExclusiveLock: (callback: () => unknown) => callback(),
}));
vi.mock('@/lib/utils/chat-storage', () => ({
  ChatStorageLockUnavailableError: class extends Error {},
  saveChatSessions: vi.fn().mockResolvedValue(undefined),
  loadChatSessions: vi.fn().mockResolvedValue([]),
  deleteChatSessions: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/playback/position', () => ({
  loadPosition: vi.fn().mockResolvedValue(null),
  moveToPage: vi.fn().mockResolvedValue(undefined),
}));

import type { EditCourseBody } from '@/runtime/contract';
import { createDefaultSlide, createDefaultTextElement } from '@/lib/edit/slide-edit-elements';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { configureOwnerAuthentication } from '@/lib/server/identity';
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';

import { bootKernel, SERVICE_KEY, type Kernel } from '../kernel/server/_kernel';
import { installTabFetch, openTab, page, storedCourse } from './_tabs';

describe.skipIf(!process.env.PG_CONTRACT_URL)('saving a course from the editor', () => {
  let kernel: Kernel;
  let ownerId: string;
  let cookie: string;
  let id: string;
  let serial = 0;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_course_saving_test');
  });
  afterAll(() => kernel?.close());

  beforeEach(async () => {
    vi.stubEnv('OWNER_SINGLE_USER', undefined);
    vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installTabFetch();
    toastError.mockClear();
    const visitor = crypto.randomUUID();
    cookie = `anonymous_id=${visitor}`;
    ownerId = `anon:${visitor}`;
    id = `course-${process.pid}-${(serial += 1)}`;
    await (
      await getOwnerScopedDocumentStore(ownerId)
    ).saveDocument({
      stage: { id, name: 'Plants', createdAt: 1, updatedAt: 1 },
      scenes: [page(id, 'a', 1), page(id, 'b', 2), page(id, 'c', 3)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    } as never);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetOwnerAuthenticationForTests();
  });

  const tab = async () => {
    const opened = await openTab(() => cookie);
    await opened.open(id);
    return opened;
  };
  const stored = (owner = ownerId) => storedCourse(owner, id);
  /** The agent, or anything else that writes the course on the server. */
  const agentWrites = async (sceneId: string, order: number, title: string) =>
    (await getOwnerScopedDocumentStore(ownerId)).putScene(id, page(id, sceneId, order, title));

  it('saves an edit, a new page, a removal and a new order', async () => {
    const one = await tab();
    one.retitle('a', 'Edited');
    await one.settle();
    one.add('new', 'a');
    one.remove('b');
    await one.settle();
    expect(await stored()).toMatchObject({
      ids: ['a', 'new', 'c'],
      titles: { a: 'Edited', new: 'Page new', c: 'Page c' },
    });
    one.reorder(['c', 'new', 'a']);
    await one.settle();
    expect((await stored()).ids).toEqual(['c', 'new', 'a']);
  });

  it('takes a removal back', async () => {
    const one = await tab();
    const before = one.pages();
    one.remove('b');
    await one.settle();
    expect((await stored()).ids).toEqual(['a', 'c']);
    one.run(() => one.stage.useStageStore.getState().setScenes(before));
    await one.settle();
    expect(await stored()).toMatchObject({ ids: ['a', 'b', 'c'], titles: { b: 'Page b' } });
    one.retitle('b', 'Back and edited');
    await one.settle();
    expect((await stored()).titles.b).toBe('Back and edited');
  });

  it('sends no save while someone else watches the course', async () => {
    const watch = async (as: string, isOwner: boolean) => {
      const watching = await openTab(() => as);
      await watching.open(id);
      expect(watching.pages()).toHaveLength(3);
      const store = watching.stage.useStageStore;
      await watching.run(async () => {
        const { ActionEngine } = await import('@/lib/action/engine');
        store.getState().setViewerAccess({ isOwner });
        const engine = new ActionEngine(store);
        await engine.execute({ id: 'open', type: 'wb_open' }, { silent: true });
        await engine.execute(
          { id: 'draw', type: 'wb_draw_text', elementId: 'note', content: 'Hi', x: 1, y: 2 },
          { silent: true },
        );
        store.getState().setCurrentSceneId('b');
        engine.dispose();
      });
      expect(store.getState().stage?.whiteboard?.[0].elements).toHaveLength(1);
      await watching.settle();
      const saved = await watching.run(() => store.getState().saveToStorage());
      const { asked } = watching.close();
      const writes = watching.network.sent.filter(({ method }) => method !== 'GET').length;
      return { saved, asked, writes };
    };
    const reader = `anonymous_id=${crypto.randomUUID()}`;
    expect(await watch(reader, false)).toEqual({ saved: false, asked: false, writes: 0 });
    expect((await stored()).stage?.whiteboard).toBeUndefined();
    // The same lecture in the owner's tab is saved.
    expect((await watch(cookie, true)).writes).toBeGreaterThan(0);
    expect((await stored()).stage?.whiteboard).toHaveLength(1);
  });

  it('keeps edits of different pages from two tabs', async () => {
    const [one, two] = [await tab(), await tab()];
    one.retitle('a', 'By one');
    two.retitle('b', 'By two');
    await Promise.all([one.settle(), two.settle()]);
    two.retitle('b', 'By two again');
    one.add('new', 'c');
    await Promise.all([one.settle(), two.settle()]);
    expect(await stored()).toMatchObject({
      ids: ['a', 'b', 'c', 'new'],
      titles: { a: 'By one', b: 'By two again' },
    });
  });

  it('keeps the edit of one tab when the other changes the order or removes another page', async () => {
    const [one, two] = [await tab(), await tab()];
    one.retitle('a', 'By one');
    await one.settle();
    two.reorder(['c', 'b', 'a']);
    two.remove('b');
    await two.settle();
    expect(await stored()).toMatchObject({ ids: ['c', 'a'], titles: { a: 'By one' } });
  });

  it('keeps the pages the agent adds and rewrites while the user edits', async () => {
    const one = await tab();
    await agentWrites('d', 4, 'By the agent');
    one.retitle('a', 'By the user');
    await one.settle();
    await agentWrites('c', 3, 'Rewritten by the agent');
    one.remove('b');
    await one.settle();
    const { ids, titles } = await stored();
    expect(ids).toEqual(['a', 'c', 'd']);
    expect(titles).toMatchObject({
      a: 'By the user',
      c: 'Rewritten by the agent',
      d: 'By the agent',
    });
  });

  it('saves what was done offline once the network is back', async () => {
    const one = await tab();
    one.network.offline = true;
    one.retitle('a', 'Offline');
    await expect(one.run(() => one.stage.flushStageSave())).rejects.toThrow();
    one.add('new', 'a');
    one.remove('c');
    await expect(one.run(() => one.stage.flushStageSave())).rejects.toThrow();
    expect((await stored()).titles.a).toBe('Page a');
    one.network.offline = false;
    await one.settle();
    expect(await stored()).toMatchObject({ ids: ['a', 'new', 'b'], titles: { a: 'Offline' } });
  });

  it('applies a save whose answer was lost once, and the edit made meanwhile', async () => {
    const one = await tab();
    one.network.loseAnswers = 3;
    one.add('new', 'a');
    await one.run(() => one.stage.flushStageSave()).catch(() => undefined);
    one.retitle('new', 'Edited since');
    one.retitle('b', 'Edited too');
    await one.settle();
    const { ids, titles } = await stored();
    expect(ids).toEqual(['a', 'new', 'b', 'c']);
    expect(titles).toMatchObject({ new: 'Edited since', b: 'Edited too' });
  });

  const editText = (one: Awaited<ReturnType<typeof tab>>) => (text: string) =>
    one.run(() =>
      one.stage.useStageStore.getState().updateScene('a', {
        content: {
          type: 'slide',
          canvas: {
            ...createDefaultSlide('s'),
            elements: [{ ...createDefaultTextElement('t'), content: text }],
          },
        },
      }),
    );

  it.each([500, 429, 200])(
    'restates the current text after a lost unload response and a %i retry',
    async (status) => {
      const one = await tab();
      const edit = editText(one);
      const original = globalThis.fetch;
      const sent: EditCourseBody[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let delivered = false;
      vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url) !== `/api/v1/courses/${id}/edit`) return original(url, init);
        const turn = sent.push(JSON.parse(String(init?.body)));
        if (turn === 1) await gate;
        if (turn === 3 && status !== 200)
          return Response.json(
            { error: { code: 'INTERNAL_ERROR', message: 'retry failed' } },
            { status },
          );
        const response = await original(url, init);
        if (turn === 2) {
          delivered = response.ok;
          throw new TypeError('Failed to fetch');
        }
        return response;
      });
      edit('Start');
      const first = one.run(() => one.stage.flushStageSave()).catch(() => undefined);
      try {
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        edit('StartLAST');
        const preventDefault = vi.fn();
        one.run(() => one.stage.handleBeforeUnload({ preventDefault }));
        expect(preventDefault).toHaveBeenCalled();
        await vi.waitFor(() => expect(delivered).toBe(true), { timeout: 5000 });
        expect((await stored()).scenes[0].content).toMatchObject({
          canvas: { elements: [{ content: 'StartLAST' }] },
        });
        // Stay on the page and return to the same value as the delayed request.
        edit('Start');
      } finally {
        release();
      }
      await first;
      await one.settle();
      expect(await one.run(() => one.stage.useStageStore.getState().saveToStorage())).toBe(true);
      const expected = { canvas: { elements: [{ content: 'Start' }] } };
      expect(one.pages()[0].content).toMatchObject(expected);
      expect((await stored()).scenes[0].content).toMatchObject(expected);
      expect(sent.map((body) => body.saveOrder?.sequence)).toEqual([1, 2, 2, 3]);
    },
  );
  it.each(['request', 'retry'] as const)(
    'keeps the final text when an older %s reaches the Runtime after unload',
    async (late) => {
      const one = await tab();
      const sent: EditCourseBody[] = [];
      const original = globalThis.fetch;
      // Capture actual editor requests. A departed tab cannot issue a corrective save.
      vi.stubGlobal('fetch', (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).endsWith('/edit') && String(url).startsWith('/api/')) {
          sent.push(JSON.parse(String(init?.body)));
          return new Promise<Response>(() => {});
        }
        return original(url, init);
      });
      const edit = editText(one);
      edit('Start');
      void one.run(() => one.stage.flushStageSave());
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      edit('StartLAST');
      one.close();
      expect(sent).toHaveLength(2);
      vi.stubGlobal('fetch', original);

      const apply = (body: EditCourseBody) => kernel.as(ownerId).editCourse({ id, body });
      if (late === 'retry') await apply(sent[0]!);
      const latest = await apply(sent[1]!);
      const stale = await apply(sent[0]!);
      expect((await stored()).scenes[0].content).toMatchObject({
        canvas: { elements: [{ content: 'StartLAST' }] },
      });
      expect(stale.seq).toBe(latest.seq);
    },
  );

  it('writes the last edit while the tab closes', async () => {
    const one = await tab();
    one.retitle('a', 'First');
    await one.settle();
    one.retitle('a', 'Last words');
    expect(one.close()).toEqual({ asked: false });
    await vi.waitFor(async () => expect((await stored()).titles.a).toBe('Last words'));
  });

  it('asks before a tab closes while an edit that was undone since is still on its way', async () => {
    const one = await tab();
    one.network.before = ({ path }) =>
      path.endsWith('/edit') ? new Promise<void>(() => {}) : undefined;
    one.retitle('a', 'Undone');
    void one.run(() => one.stage.flushStageSave());
    await vi.waitFor(() =>
      expect(one.network.sent.some(({ path }) => path.endsWith('/edit'))).toBe(true),
    );
    one.retitle('a', 'Page a');
    expect(one.close()).toEqual({ asked: true });
  });

  it('asks before a tab closes whose last save could not be sent', async () => {
    const one = await tab();
    one.network.offline = true;
    one.retitle('a', 'Offline');
    await expect(one.run(() => one.stage.flushStageSave())).rejects.toThrow();
    expect(one.close()).toEqual({ asked: true });
  });

  it('asks before a tab closes with an edit too large to send on the way out', async () => {
    const one = await tab();
    one.retitle('a', 'First');
    await one.settle();
    one.retitle('a', 'x'.repeat(70_000));
    expect(one.close()).toEqual({ asked: true });
  });

  it('saves pages of several megabytes', async () => {
    const one = await tab();
    const title = 'long '.repeat(2_000_000);
    one.retitle('a', title);
    await one.settle();
    expect((await stored()).titles.a).toBe(title);
  });

  it('goes on saving after a visitor logged in', async () => {
    const user = `user-${serial}`;
    let signedIn = false;
    configureOwnerAuthentication({
      methods: [
        {
          name: 'host',
          authenticate: async () =>
            signedIn
              ? {
                  status: 'authenticated',
                  principal: {
                    ownerId: user,
                    kind: 'user',
                    roles: new Set<string>(),
                    assurance: 'verified',
                  },
                }
              : { status: 'not-applicable' },
          describeStoredOwner: () => undefined,
        },
      ],
    });
    const one = await tab();
    one.retitle('a', 'As a visitor');
    await one.settle();
    await claimOwner(ownerId, user, { toKind: 'user' });
    signedIn = true;
    one.retitle('b', 'As a user');
    await one.settle();
    expect((await stored(user)).titles).toMatchObject({ a: 'As a visitor', b: 'As a user' });
  });

  it.each([
    ['at once', false],
    ['after a save', true],
  ])('says so when the course is not this visitor’s any more, %s', async (_when, saved) => {
    const one = await tab();
    if (saved) {
      one.retitle('a', 'Mine');
      await one.settle();
    }
    cookie = `anonymous_id=${crypto.randomUUID()}`;
    one.retitle('a', 'As someone else');
    await expect(one.settle()).rejects.toMatchObject({ status: 404 });
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledOnce());
    expect((await stored()).titles.a).toBe(saved ? 'Mine' : 'Page a');
    expect(one.close()).toEqual({ asked: true });
  });

  it('saves a course stored in an older format', async () => {
    await kernel.pool.query(`UPDATE document_stages SET data = data - 'dslVersion' WHERE id = $1`, [
      id,
    ]);
    const one = await tab();
    one.retitle('a', 'Edited');
    await one.settle();
    one.add('new', 'c');
    await one.settle();
    expect(await stored()).toMatchObject({ ids: ['a', 'b', 'c', 'new'], titles: { a: 'Edited' } });
  });

  it('keeps the order of an old course whose pages share a place', async () => {
    await (
      await getOwnerScopedDocumentStore(ownerId)
    ).saveDocument({
      stage: { id, name: 'Plants', createdAt: 1, updatedAt: 1 },
      scenes: [page(id, 'a', 0), page(id, 'b', 0), page(id, 'c', 0), page(id, 'd', 1)],
    } as never);
    const one = await tab();
    expect(one.pages().map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd']);
    one.retitle('a', 'First');
    await one.settle();
    expect(await stored()).toMatchObject({ ids: ['a', 'b', 'c', 'd'], titles: { a: 'First' } });
    one.retitle('b', 'Second');
    one.retitle('c', 'Third');
    await one.settle();
    expect(await stored()).toMatchObject({
      ids: ['a', 'b', 'c', 'd'],
      titles: { a: 'First', b: 'Second', c: 'Third' },
    });
  });

  it('saves across a restart of the Runtime', async () => {
    const one = await tab();
    one.retitle('a', 'Before');
    await one.settle();
    // Nothing listens there, as while the Runtime starts again.
    vi.stubEnv('OPENMAIC_RUNTIME_URL', 'http://127.0.0.1:9');
    one.retitle('a', 'During');
    await one.run(() => one.stage.flushStageSave()).catch(() => undefined);
    vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
    one.retitle('b', 'After');
    await one.settle();
    expect((await stored()).titles).toMatchObject({ a: 'During', b: 'After' });
  });
});
