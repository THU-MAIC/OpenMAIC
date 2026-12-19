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
  loadCurrentScene: vi.fn().mockResolvedValue({ sceneId: 'deleted-scene' }),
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
});
