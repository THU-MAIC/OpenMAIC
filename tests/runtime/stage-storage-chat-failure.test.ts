import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { BrowserRuntimeStore } from '@openmaic/storage';
import { configureRuntimeStorage, resetRuntimeStorageForTests } from '@/lib/runtime/config';
import { useStageStore, flushStageSave } from '@/lib/store/stage';
import type { ChatSession } from '@/lib/types/chat';
import { loadChatSessions, saveChatSessions } from '@/lib/utils/chat-storage';
import { loadStageData } from '@/lib/utils/stage-storage';

vi.mock('@/lib/document-store', async (importOriginal) => ({
  ...(await importOriginal()),
  accessDocument: vi.fn().mockResolvedValue({
    document: {
      stage: { id: 'stage-1', name: 'Persisted stage', createdAt: 1_000, updatedAt: 2_000 },
      outline: { outlines: [], generationComplete: true },
      scenes: [
        {
          id: 'scene-1',
          stageId: 'stage-1',
          type: 'slide',
          title: 'Persisted scene',
          order: 0,
          content: { type: 'slide', canvas: {} },
        },
      ],
    },
    readOnlyLegacy: false,
  }),
}));
vi.mock('@/lib/playback/position', () => ({
  loadPosition: vi.fn().mockResolvedValue({ sceneId: 'deleted-scene', actionIndex: 0 }),
  moveToPage: vi.fn().mockResolvedValue(undefined),
}));

const stageId = 'stage-1';
const qa: ChatSession = {
  id: 'q',
  type: 'qa',
  title: 'Question',
  status: 'idle',
  messages: [],
  config: { agentIds: [] },
  toolCalls: [],
  pendingToolCalls: [],
  createdAt: 1,
  updatedAt: 1,
};

function setup() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const store = new BrowserRuntimeStore({ indexedDB: new IDBFactory() });
  const learnerKey = vi.fn(async () => 'alice');
  configureRuntimeStorage({ store, learnerKey });
  return { store, learnerKey };
}

afterEach(() => {
  useStageStore.getState().clearStore();
  resetRuntimeStorageForTests();
  vi.unstubAllGlobals();
});

describe('loadStageData chat failure isolation', () => {
  it('keeps the document and cursor fallback without retrying a history failure', async () => {
    const { store, learnerKey } = setup();
    const list = vi
      .spyOn(store, 'listSessions')
      .mockRejectedValueOnce(new Error('runtime unavailable'));
    await expect(loadStageData(stageId)).resolves.toMatchObject({
      stage: { id: stageId, name: 'Persisted stage' },
      scenes: [{ id: 'scene-1', type: 'slide', title: 'Persisted scene' }],
      currentSceneId: 'scene-1',
      chats: [],
      chatSnapshot: { learnerKey: 'alice', sessions: [], restoreMarker: undefined },
    });
    expect(list).toHaveBeenCalledOnce();
    expect(learnerKey).toHaveBeenCalledOnce();
  });

  it('recovers the original history and saves new questions after a transient identity failure', async () => {
    const { store, learnerKey } = setup();
    const options = { store, learnerKey: 'alice' };
    const lecture = { ...qa, id: 'l', type: 'lecture' as const };
    await saveChatSessions(stageId, [lecture], options);
    learnerKey.mockRejectedValueOnce(new Error('503'));
    await useStageStore.getState().loadFromStorage(stageId);
    const { chats, setChats, chatSnapshot } = useStageStore.getState();
    expect(learnerKey).toHaveBeenCalledTimes(2);
    expect(chats).toMatchObject([{ id: 'l' }]);
    expect(chatSnapshot).toMatchObject({ learnerKey: 'alice', sessions: chats });
    setChats([...chats, qa]);
    await flushStageSave();
    await expect(loadChatSessions(stageId, options)).resolves.toMatchObject([
      { id: 'l' },
      { id: 'q' },
    ]);
  });

  it('keeps the course usable without assigning unbound chat to a later account', async () => {
    const { store, learnerKey } = setup();
    learnerKey.mockRejectedValue(new Error('503'));
    await useStageStore.getState().loadFromStorage(stageId);
    expect(learnerKey).toHaveBeenCalledTimes(2);
    expect(useStageStore.getState().stage?.id).toBe(stageId);
    useStageStore.getState().setChats([qa]);
    await flushStageSave();
    learnerKey.mockResolvedValue('bob');
    const edit = { ...qa, title: 'Follow-up', updatedAt: 2 };
    useStageStore.getState().setChats([edit]);
    await flushStageSave();
    expect(useStageStore.getState().chats).toEqual([edit]);
    expect(learnerKey).toHaveBeenCalledTimes(2);
    expect(await store.listSessions(stageId, 'bob')).toEqual([]);

    useStageStore.getState().clearStore();
    await useStageStore.getState().loadFromStorage(stageId);
    expect(learnerKey).toHaveBeenCalledTimes(3);
    expect(useStageStore.getState().chats).toEqual([]);
    expect(useStageStore.getState().chatSnapshot.learnerKey).toBe('bob');
  });

  it.each([false, true])(
    'persists a new lecture only in Legacy (Native enabled = %s)',
    async (native) => {
      const { store } = setup();
      await useStageStore.getState().loadFromStorage(stageId, undefined, native);
      const list = vi.spyOn(store, 'listSessions');
      const lecture = { ...qa, id: 'l', type: 'lecture' as const };
      useStageStore.getState().setChats([lecture]);
      await flushStageSave();
      expect(useStageStore.getState().chats).toEqual([lecture]);
      if (native) expect(list).not.toHaveBeenCalled();
      const saved = await loadChatSessions(stageId, { store, learnerKey: 'alice' });
      expect(saved.map((s) => s.id)).toEqual(native ? [] : ['l']);
    },
  );

  it.each(['listSessions', 'listRecords'] as const)(
    'restores both the Native list and baseline after a failed %s',
    async (method) => {
      const { store } = setup();
      const options = { store, learnerKey: 'alice' };
      const lecture = { ...qa, id: 'l', type: 'lecture' as const };
      const old = { ...qa, id: 'old' };
      await saveChatSessions(stageId, [lecture, old], options);
      vi.spyOn(store, method).mockRejectedValueOnce(new Error('503'));
      await useStageStore.getState().loadFromStorage(stageId, undefined, true);
      const { chats, chatSnapshot, setChats } = useStageStore.getState();
      expect(chats).toHaveLength(2);
      expect(chatSnapshot).toMatchObject({
        sessions: chats,
        managedTypes: ['qa', 'discussion'],
        restoreMarker: null,
      });
      const list = vi.spyOn(store, 'listSessions').mockClear();
      const records = vi.spyOn(store, 'listRecords').mockClear();
      const playing = chats.map((s) => (s.type === 'lecture' ? { ...s, lastActionIndex: 4 } : s));
      setChats(playing);
      await flushStageSave();
      expect(list).not.toHaveBeenCalled();
      expect(useStageStore.getState().chats).toEqual(playing);
      const discussion = { ...qa, id: 'd', type: 'discussion' as const };
      setChats([...playing, qa, discussion]);
      await flushStageSave();
      expect(records.mock.calls.some(([id]) => id.endsWith(':l'))).toBe(false);
      const saved = await loadChatSessions(stageId, options);
      expect(saved.map((s) => s.id).sort()).toEqual(['d', 'l', 'old', 'q']);
      expect(saved.find((s) => s.id === 'l')?.lastActionIndex).toBeUndefined();
    },
  );

  it('keeps Native chats in memory after two failed history reads until a fresh load', async () => {
    const { store, learnerKey } = setup();
    const old = { ...qa, id: 'old' };
    await saveChatSessions(stageId, [old], { store, learnerKey: 'alice' });
    const list = vi
      .spyOn(store, 'listSessions')
      .mockRejectedValueOnce(new Error('503'))
      .mockRejectedValueOnce(new Error('503'));
    await useStageStore.getState().loadFromStorage(stageId, undefined, true);
    expect(list).toHaveBeenCalledTimes(2);
    const { chatSnapshot, setChats } = useStageStore.getState();
    expect(chatSnapshot).toMatchObject({
      learnerKey: 'alice',
      restoreMarker: undefined,
      managedTypes: ['qa', 'discussion'],
    });
    setChats([qa]);
    await flushStageSave();
    await useStageStore.getState().loadFromStorage(stageId, undefined, true);
    expect(useStageStore.getState().chats).toEqual([qa]);
    expect(learnerKey).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(2);
    useStageStore.getState().clearStore();
    await useStageStore.getState().loadFromStorage(stageId, undefined, true);
    expect(useStageStore.getState().chats.map((chat) => chat.id)).toEqual(['old']);
    expect(useStageStore.getState().chatSnapshot.restoreMarker).toBeNull();
  });

  it('shares the Native retry between identity and history failures', async () => {
    const { store, learnerKey } = setup();
    learnerKey.mockRejectedValueOnce(new Error('503'));
    const list = vi.spyOn(store, 'listSessions').mockRejectedValueOnce(new Error('503'));
    await useStageStore.getState().loadFromStorage(stageId, undefined, true);
    useStageStore.getState().setChats([qa]);
    await flushStageSave();
    expect(list).toHaveBeenCalledOnce();
    expect(learnerKey).toHaveBeenCalledTimes(2);
  });

  it('does not adopt a different learner on the Native history retry', async () => {
    const { store, learnerKey } = setup();
    await saveChatSessions(stageId, [qa], { store, learnerKey: 'bob' });
    learnerKey.mockResolvedValueOnce('alice').mockResolvedValue('bob');
    vi.spyOn(store, 'listSessions').mockRejectedValueOnce(new Error('503'));
    await useStageStore.getState().loadFromStorage(stageId, undefined, true);
    expect(learnerKey).toHaveBeenCalledTimes(2);
    expect(useStageStore.getState().chats).toEqual([]);
    expect(useStageStore.getState().chatSnapshot).toMatchObject({
      learnerKey: 'alice',
      restoreMarker: undefined,
    });

    useStageStore.getState().setChats([{ ...qa, id: 'new' }]);
    await flushStageSave();
    const alice = await loadChatSessions(stageId, { store, learnerKey: 'alice' });
    const bob = await loadChatSessions(stageId, { store, learnerKey: 'bob' });
    expect(alice).toEqual([]);
    expect(bob.map((chat) => chat.id)).toEqual([qa.id]);
  });
});
