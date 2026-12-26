/**
 * Two writers at once, end to end (see `_tabs.ts`): changes of different parts
 * of a course all stay, the last save of the same part stands, and nobody is
 * asked anything. Then a random run that looks for a lost change.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { shown } = vi.hoisted(() => ({ shown: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: shown, warning: shown, info: shown, message: shown } }));
vi.mock('@/lib/utils/chat-storage-lock', () => ({
  withRuntimeStorageSharedLock: (callback: () => unknown) => callback(),
  withRuntimeStorageExclusiveLockUntilSettled: (callback: () => unknown) => callback(),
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

import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { Scene } from '@/lib/types/stage';

import { bootKernel, SERVICE_KEY, type Kernel } from '../kernel/server/_kernel';
import { installTabFetch, openTab, page, storedCourse, type Tab } from './_tabs';

describe.skipIf(!process.env.PG_CONTRACT_URL)('two writers of one course', () => {
  let kernel: Kernel;
  let ownerId: string;
  let cookie: string;
  let id: string;
  let serial = 0;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_course_conflicts_test');
  });
  afterAll(() => kernel?.close());

  beforeEach(async () => {
    shown.mockClear();
    vi.stubEnv('OWNER_SINGLE_USER', undefined);
    vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
    for (const level of ['info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    installTabFetch();
    const visitor = crypto.randomUUID();
    cookie = `anonymous_id=${visitor}`;
    ownerId = `anon:${visitor}`;
    id = `shared-${process.pid}-${(serial += 1)}`;
    await (
      await documents()
    ).saveDocument({
      stage: { id, name: 'Plants', createdAt: 1, updatedAt: 1 },
      scenes: [page(id, 'a', 1), page(id, 'b', 2), page(id, 'c', 3)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    } as never);
  });
  afterEach(() => {
    expect(shown).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const documents = () => getOwnerScopedDocumentStore(ownerId);
  const stored = () => storedCourse(ownerId, id);
  const tab = async (): Promise<Tab> => {
    const opened = await openTab(() => cookie);
    await opened.open(id);
    return opened;
  };

  it('keeps the last save of a title both tabs changed', async () => {
    const [one, two] = [await tab(), await tab()];
    one.retitle('a', 'By one');
    await one.settle();
    two.retitle('a', 'By two');
    two.retitle('b', 'Also by two');
    await two.settle();
    expect((await stored()).titles).toMatchObject({ a: 'By two', b: 'Also by two' });
    // The first tab still shows its own: another save of it leaves the page alone.
    one.remove('c');
    await one.settle();
    expect(await stored()).toMatchObject({ ids: ['a', 'b'], titles: { a: 'By two' } });
    expect(two.stage.hasUnsavedSceneEdit(id, 'a')).toBe(false);
    expect(two.close()).toEqual({ asked: false });
  });

  it('deletes a page that was changed elsewhere', async () => {
    const [one, two] = [await tab(), await tab()];
    one.retitle('b', 'By one');
    await one.settle();
    two.remove('b');
    await two.settle();
    expect((await stored()).ids).toEqual(['a', 'c']);
  });

  it('brings back a page that was deleted elsewhere while it was edited here', async () => {
    const [one, two] = [await tab(), await tab()];
    one.remove('b');
    await one.settle();
    two.retitle('b', 'By two');
    await two.settle();
    const { ids, titles, scenes } = await stored();
    expect(ids).toEqual(['a', 'b', 'c']);
    expect(titles.b).toBe('By two');
    expect(scenes[1]!.content).toEqual(page(id, 'b', 2).content);
  });

  it('keeps the place another tab gave a page while its text was edited here', async () => {
    const [one, two] = [await tab(), await tab()];
    one.reorder(['c', 'b', 'a']);
    await one.settle();
    two.retitle('a', 'By two');
    await two.settle();
    expect(await stored()).toMatchObject({ ids: ['c', 'b', 'a'], titles: { a: 'By two' } });
  });

  it('joins the narration the agent stored with the text the user edited', async () => {
    const one = await tab();
    const actions = [{ id: 's1', type: 'speech', text: 'Hello', audioId: 'asset-1' }];
    await (
      await documents()
    ).putScene(id, { ...page(id, 'a', 1), actions } as unknown as Scene as never);
    one.retitle('a', 'By the user');
    await one.settle();
    expect((await stored()).scenes[0]).toMatchObject({ title: 'By the user', actions });
  });

  it('goes on saving a course that was left while offline', async () => {
    const one = await tab();
    const other = `${id}-other`;
    await (
      await documents()
    ).saveDocument({
      stage: { id: other, name: 'Other', createdAt: 1, updatedAt: 1 },
      scenes: [page(other, 'x', 1)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    } as never);
    let cut = true;
    one.network.before = ({ method }) => {
      if (cut && method !== 'GET') throw new TypeError('Failed to fetch');
    };
    one.retitle('a', 'Left behind');
    await one.open(other);
    expect(one.run(() => one.stage.writePendingChangesForUnload())).toBe(true);
    cut = false;
    await vi.waitFor(async () => expect((await stored()).titles.a).toBe('Left behind'), 5_000);
    expect((await storedCourse(ownerId, other)).ids).toEqual(['x']);
  });

  it('saves what was left behind also when the course is opened again before', async () => {
    const one = await tab();
    const other = `${id}-other`;
    await (
      await documents()
    ).saveDocument({
      stage: { id: other, name: 'Other', createdAt: 1, updatedAt: 1 },
      scenes: [page(other, 'x', 1)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    } as never);
    let cut = true;
    one.network.before = ({ method }) => {
      if (cut && method !== 'GET') throw new TypeError('Failed to fetch');
    };
    one.retitle('a', 'Left behind');
    await one.open(other);
    await one.open(id);
    expect(one.title('a')).toBe('Page a');
    cut = false;
    await vi.waitFor(async () => expect((await stored()).titles.a).toBe('Left behind'), 5_000);
    one.retitle('b', 'After it was opened again');
    await one.settle();
    expect((await stored()).titles).toMatchObject({
      a: 'Left behind',
      b: 'After it was opened again',
    });
  });

  it('keeps what others wrote on a page left behind whose saves lose their answers', async () => {
    const one = await tab();
    const other = `${id}-other`;
    await (
      await documents()
    ).saveDocument({
      stage: { id: other, name: 'Other', createdAt: 1, updatedAt: 1 },
      scenes: [page(other, 'x', 1)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    } as never);
    one.retitle('a', 'First');
    await one.settle();
    const actions = [{ id: 's1', type: 'speech', text: 'Hello', audioId: 'asset-1' }];
    await (
      await documents()
    ).putScene(id, { ...page(id, 'a', 1, 'First'), actions } as unknown as Scene as never);
    one.network.loseAnswers = 2;
    one.retitle('a', 'Left behind');
    await one.open(other);
    await vi.waitFor(
      () => expect(one.run(() => one.stage.writePendingChangesForUnload())).toBe(false),
      5_000,
    );
    expect((await stored()).scenes[0]).toMatchObject({ title: 'Left behind', actions });
  }, 20_000);

  /**
   * Three tabs, each with its own pages to edit, and an agent, all adding,
   * editing, moving and removing at random over a network that loses answers.
   * Every page has one author, so whatever its author saved last must be there.
   */
  it('loses no saved change in a random run', async () => {
    let state = 7919;
    const random = (below: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * below);
    };
    const tabs = [await tab(), await tab(), await tab()];
    /** Page → its title, or null once its author removed it. */
    const expected = new Map<string, string | null>();
    const own = tabs.map((_, index) => [['a', 'b', 'c'][index]!]);
    for (const [index, pages] of own.entries()) expected.set(pages[0]!, `Page ${'abc'[index]}`);
    let step = 0;

    const act = async (index: number) => {
      const who = tabs[index]!;
      const mine = own[index]!.filter((sceneId) => expected.get(sceneId) !== null);
      const target = mine[random(mine.length)]!;
      const title = `t${index}-${(step += 1)}`;
      switch (random(6)) {
        case 0: {
          const added = `p${index}-${step}`;
          who.add(added, target);
          own[index]!.push(added);
          expected.set(added, `Page ${added}`);
          break;
        }
        case 1:
          if (mine.length < 2) break;
          who.remove(target);
          expected.set(target, null);
          break;
        case 2: {
          const ids = who.pages().map((scene) => scene.id);
          const [moved] = ids.splice(random(ids.length), 1);
          ids.splice(random(ids.length + 1), 0, moved!);
          who.reorder(ids);
          break;
        }
        default:
          who.retitle(target, title);
          expected.set(target, title);
      }
      if (random(4) === 0) who.network.loseAnswers = 1 + random(3);
      if (random(2) === 0) await who.settle();
    };
    const agent = async (round: number) => {
      const sceneId = `agent-${round}`;
      await (await documents()).putScene(id, page(id, sceneId, 1_000 + round, sceneId));
      expected.set(sceneId, sceneId);
    };

    for (let round = 0; round < 15; round += 1) {
      await Promise.all([act(0), act(1), act(2), ...(round % 5 === 0 ? [agent(round)] : [])]);
    }
    for (const who of tabs) {
      who.network.loseAnswers = 0;
      await who.settle();
    }

    const { titles, scenes } = await stored();
    expect(titles).toEqual(Object.fromEntries([...expected].filter(([, title]) => title !== null)));
    expect(new Set(scenes.map((scene) => scene.order)).size).toBe(scenes.length);
  }, 60_000);
});
