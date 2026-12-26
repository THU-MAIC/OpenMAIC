/**
 * A page another writer added since this tab last read the course is not one
 * this tab removed: no save of the tab may delete it. The stage store, its save
 * queue, the web routes, the Runtime and PostgreSQL run here; only chats and the
 * device's reading position are left out.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';

import { bootKernel, SERVICE_KEY, type Kernel } from '../kernel/server/_kernel';
import { installTabFetch, openTab, page, storedCourse, type Exchange, type Tab } from './_tabs';

describe.skipIf(!process.env.PG_CONTRACT_URL)(
  'saving a course and pages this tab never saw',
  () => {
    let kernel: Kernel;
    let ownerId: string;
    let cookie: string;
    let id: string;
    let serial = 0;

    beforeAll(async () => {
      kernel = await bootKernel('openmaic_unseen_pages_test');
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

    /** This tab opens the course the way the classroom does. */
    async function openCourse(): Promise<Tab> {
      const tab = await openTab(() => cookie);
      await tab.open(id);
      return tab;
    }
    const documents = () => getOwnerScopedDocumentStore(ownerId);
    /** A writer other than this tab: an agent tool or another tab. */
    const remoteWrite = async (sceneId: string, order: number, title?: string) =>
      (await documents()).putScene(id, page(id, sceneId, order, title));
    const remoteRemove = async (sceneId: string) => (await documents()).deleteScene(id, sceneId);
    /** As the sync does with a page it read, or found gone. */
    const synced = (tab: Tab, sceneId: string, order: number) =>
      tab.run(async () => {
        const { courseSaver } = await import('@/lib/course-saving/savers');
        const scene = page(id, sceneId, order);
        tab.stage.useStageStore.setState((state) => ({ scenes: [...state.scenes, scene] }));
        courseSaver(id)!.recordServerPage(scene);
      });
    const syncedRemoval = (tab: Tab, sceneId: string) =>
      tab.run(async () => {
        const { courseSaver } = await import('@/lib/course-saving/savers');
        tab.stage.useStageStore.setState((state) => ({
          scenes: state.scenes.filter((scene) => scene.id !== sceneId),
        }));
        courseSaver(id)!.recordServerRemoval(sceneId);
      });
    const storedIds = async () => (await storedCourse(ownerId, id)).ids.sort();
    const isEdit = ({ path }: Exchange) => path.endsWith('/edit');

    it('keeps a page an agent added after this tab loaded, when the user deletes a page', async () => {
      const tab = await openCourse();
      await remoteWrite('agent-new', 4, 'written by the agent');
      tab.remove('b');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'agent-new', 'c']);
      expect((await storedCourse(ownerId, id)).titles['agent-new']).toBe('written by the agent');
    });

    it('deletes the page the user deleted, and it stays deleted after a reload', async () => {
      const tab = await openCourse();
      tab.remove('b');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'c']);

      const again = await openCourse();
      expect(again.pages().map((scene) => scene.id)).toEqual(['a', 'c']);
      again.retitle('a', 'edited');
      again.run(() => again.stage.useStageStore.getState().setOutlines([]));
      await again.settle();
      expect(await storedIds()).toEqual(['a', 'c']);
    });

    it('deletes a page added in this tab and removed again, when its add was saved', async () => {
      const tab = await openCourse();
      tab.add('local-new', 'c');
      await tab.settle();
      expect(await storedIds()).toContain('local-new');
      tab.remove('local-new');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'b', 'c']);
    });

    it('deletes a page that reached this tab through a sync', async () => {
      const tab = await openCourse();
      await remoteWrite('agent-new', 4);
      await synced(tab, 'agent-new', 4);
      tab.remove('agent-new');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'b', 'c']);
    });

    it('a reorder keeps the local order and puts the unseen page after it', async () => {
      const tab = await openCourse();
      await remoteWrite('agent-new', 2);
      tab.reorder(['c', 'a', 'b']);
      await tab.settle();
      expect((await storedCourse(ownerId, id)).ids).toEqual(['c', 'a', 'b', 'agent-new']);
    });

    it('leaves the order of an unseen page alone when nothing else holds it', async () => {
      const tab = await openCourse();
      await remoteWrite('agent-new', 6);
      tab.remove('c');
      await tab.settle();
      const { scenes } = await storedCourse(ownerId, id);
      expect(scenes.find((scene) => scene.id === 'agent-new')!.order).toBe(6);
    });

    it('keeps the name the course was given elsewhere since this tab loaded it', async () => {
      const tab = await openCourse();
      const store = await documents();
      const { stage } = (await store.loadDocument(id))!;
      await store.putStage(id, { ...stage, name: 'Renamed elsewhere' });

      // The settings of their own, then with a removal.
      tab.run(() => {
        tab.stage.useStageStore.setState((state) => ({
          stage: { ...state.stage!, style: 'plain' },
        }));
        tab.stage.markStagePersistenceDirty([{ kind: 'stage' }]);
      });
      await tab.settle();
      expect((await storedCourse(ownerId, id)).stage).toMatchObject({
        name: 'Renamed elsewhere',
        style: 'plain',
      });
      tab.remove('b');
      await tab.settle();
      expect((await storedCourse(ownerId, id)).stage!.name).toBe('Renamed elsewhere');
    });

    it('the save of the whole course keeps an unseen page too', async () => {
      const tab = await openCourse();
      await remoteWrite('agent-new', 4);
      await tab.run(() => tab.stage.useStageStore.getState().saveToStorage());
      expect(await storedIds()).toEqual(['a', 'agent-new', 'b', 'c']);
    });

    it('a page id used again after its removal counts as unseen', async () => {
      const tab = await openCourse();
      tab.remove('b');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'c']);

      // An agent writes that id again. This tab has not read it.
      await remoteWrite('b', 5, 'written again');
      tab.remove('c');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'b']);
      expect((await storedCourse(ownerId, id)).titles.b).toBe('written again');
    });

    it('a page the sync removed and an agent wrote again counts as unseen', async () => {
      const tab = await openCourse();
      await remoteRemove('b');
      await syncedRemoval(tab, 'b');
      await remoteWrite('b', 5, 'written again');
      tab.remove('c');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'b']);
    });

    it('a page deleted while the save of its add is on the wire is still deleted', async () => {
      const tab = await openCourse();
      tab.add('local-new', 'c');
      let removed = false;
      tab.network.before = (exchange) => {
        if (!isEdit(exchange) || removed) return;
        removed = true;
        tab.remove('local-new');
      };
      await tab.settle();
      await tab.settle();
      expect(removed).toBe(true);
      expect(await storedIds()).toEqual(['a', 'b', 'c']);
    });

    it('a page the sync brought in while a save was on the wire can be deleted', async () => {
      const tab = await openCourse();
      await remoteWrite('agent-new', 4);
      let brought: Promise<void> | undefined;
      tab.network.before = (exchange) => {
        if (isEdit(exchange)) brought ??= synced(tab, 'agent-new', 4);
        return brought;
      };
      tab.remove('b');
      await tab.settle();
      expect(brought).toBeDefined();
      expect(await storedIds()).toEqual(['a', 'agent-new', 'c']);

      tab.remove('agent-new');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'c']);
    });

    it('a page restored while its deletion was on the wire can be deleted again', async () => {
      const tab = await openCourse();
      const pageB = tab.pages().find((scene) => scene.id === 'b')!;
      let restored = false;
      tab.network.before = (exchange) => {
        if (!isEdit(exchange) || restored) return;
        restored = true;
        // The user undoes the deletion before the save settles.
        const { scenes, setScenes } = tab.stage.useStageStore.getState();
        tab.run(() => setScenes([...scenes, pageB]));
      };
      tab.remove('b');
      await tab.settle();
      await tab.settle();
      expect(restored).toBe(true);
      expect(await storedIds()).toEqual(['a', 'b', 'c']);

      tab.remove('b');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'c']);
    });

    it('a reload starts over: a page removed while away and written again is unseen', async () => {
      const tab = await openCourse();
      tab.run(() => tab.stage.useStageStore.getState().clearStore());
      await remoteRemove('b');
      await tab.open(id);
      await remoteWrite('b', 5, 'written again');
      tab.remove('c');
      await tab.settle();
      expect(await storedIds()).toEqual(['a', 'b']);
    });

    it('a page another tab deleted does not come back from a stale list', async () => {
      const tab = await openCourse();
      await remoteRemove('c');
      tab.remove('b');
      await tab.settle();
      expect(await storedIds()).toEqual(['a']);
    });
  },
);
