import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fullSave, incrementalSave } = vi.hoisted(() => ({
  fullSave: vi.fn().mockResolvedValue(undefined),
  incrementalSave: vi.fn().mockResolvedValue(undefined),
}));

const { preparePBL } = vi.hoisted(() => ({
  preparePBL: vi.fn(async (_stageId: string, scenes: unknown[]) => scenes),
}));
vi.mock('@/lib/pbl/v2/runtime/document-persistence', () => ({
  preparePBLScenesForDocumentPersistence: preparePBL,
}));

vi.mock('@/lib/utils/stage-storage', () => ({
  saveStageData: (...args: unknown[]) => fullSave(...args),
  saveStageDataIncremental: (...args: unknown[]) => incrementalSave(...args),
  loadStageData: vi.fn().mockResolvedValue(null),
}));

import {
  flushStageSave,
  hasLearnerSceneChange,
  restorePendingStageChanges,
  setServerGeneratingStage,
  useStageStore,
} from '@/lib/store/stage';
import { getAssetPool } from '@/lib/media/asset-pool';
import type { ChatSession } from '@/lib/types/chat';
import type { Scene, Stage } from '@/lib/types/stage';
import { useInMemoryAssetPool } from '@/tests/helpers/in-memory-document-store';

const stage = (id = 'stage-1'): Stage => ({
  id,
  name: id,
  createdAt: 1,
  updatedAt: 1,
});

const scene = (id: string, stageId = 'stage-1'): Scene => ({
  id,
  stageId,
  type: 'slide',
  title: id,
  order: 1,
  content: {
    type: 'slide',
    canvas: {
      id: `canvas-${id}`,
      viewportSize: 1000,
      viewportRatio: 0.5625,
      theme: {
        backgroundColor: '#fff',
        themeColors: ['#000'],
        fontColor: '#000',
        fontName: 'Inter',
      },
      elements: [],
    },
  },
});

beforeEach(() => {
  preparePBL.mockClear();
  vi.useFakeTimers();
  fullSave.mockReset().mockResolvedValue(undefined);
  incrementalSave.mockReset().mockResolvedValue(undefined);
  useStageStore.getState().clearStore();
  useStageStore.setState({
    stage: stage(),
    scenes: [scene('scene-1'), scene('scene-2')],
    currentSceneId: 'scene-1',
    chats: [],
  });
});

afterEach(() => {
  setServerGeneratingStage(null);
  useStageStore.getState().clearStore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a course its generation run is producing', () => {
  it('drops content changes queued before the fence, sending a scene change to its runtime store', async () => {
    useStageStore.setState({
      scenes: [
        ...useStageStore.getState().scenes,
        { ...scene('scene-pbl'), content: { type: 'pbl', projectV2: {} } } as unknown as Scene,
      ],
    });
    // A PBL scene normalizes its project on mount, before the classroom fenced the course.
    useStageStore.getState().updateScene('scene-pbl', { title: 'mounted' });
    setServerGeneratingStage('stage-1');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(incrementalSave).not.toHaveBeenCalled();
    expect(preparePBL).toHaveBeenCalledWith('stage-1', [
      expect.objectContaining({ id: 'scene-pbl' }),
    ]);
    expect(hasLearnerSceneChange('stage-1', 'scene-pbl')).toBe(true);
  });

  it('writes no content while fenced, only the reading position; PBL progress goes to its runtime store', async () => {
    setServerGeneratingStage('stage-1');
    useStageStore.getState().updateScene('scene-2', { title: 'changed' });
    useStageStore.getState().setCurrentSceneId('scene-2');
    await flushStageSave();
    expect(incrementalSave).toHaveBeenCalledOnce();
    expect(incrementalSave.mock.calls[0]![1]).toEqual([{ kind: 'currentScene' }]);
    expect(await useStageStore.getState().saveToStorage()).toBe(false);
    expect(fullSave).not.toHaveBeenCalled();
    expect(hasLearnerSceneChange('stage-1', 'scene-2')).toBe(true);

    // A PBL scene's learner progress is synced to the runtime store on its own.
    useStageStore.setState({
      scenes: [
        ...useStageStore.getState().scenes,
        { ...scene('scene-pbl'), content: { type: 'pbl', projectV2: {} } } as unknown as Scene,
      ],
    });
    useStageStore.getState().updateScene('scene-pbl', { title: 'progress' });
    await vi.advanceTimersByTimeAsync(600);
    expect(preparePBL).toHaveBeenCalledWith('stage-1', [
      expect.objectContaining({ id: 'scene-pbl' }),
    ]);
    expect(incrementalSave).toHaveBeenCalledOnce();

    // Unfenced: nothing held is written; edits save again.
    setServerGeneratingStage(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(incrementalSave).toHaveBeenCalledOnce();
    expect(hasLearnerSceneChange('stage-1', 'scene-2')).toBe(false);
    useStageStore.getState().updateScene('scene-2', { title: 'edited' });
    await flushStageSave();
    expect(incrementalSave.mock.calls[1]![1]).toEqual([{ kind: 'scene', sceneId: 'scene-2' }]);
  });
});

describe('incremental stage flush', () => {
  it('marks only the updated scene and drains the pending debounce', async () => {
    useStageStore.getState().updateScene('scene-2', { title: 'changed' });

    await flushStageSave();
    expect(incrementalSave).toHaveBeenCalledOnce();
    expect(incrementalSave.mock.calls[0]![0]).toBe('stage-1');
    expect(incrementalSave.mock.calls[0]![1]).toEqual([{ kind: 'scene', sceneId: 'scene-2' }]);

    await vi.advanceTimersByTimeAsync(500);
    expect(incrementalSave).toHaveBeenCalledOnce();
  });

  it('marks scene membership/order changes as structural', async () => {
    useStageStore.getState().addScene(scene('scene-3'));
    await flushStageSave();
    expect(incrementalSave.mock.calls[0]![1]).toEqual([{ kind: 'structure' }]);
  });

  it('marks cursor dirt when a structural mutation changes the selection', async () => {
    useStageStore.setState({ currentSceneId: null });
    useStageStore.getState().setScenes([scene('scene-1'), scene('scene-2')]);
    await flushStageSave();
    expect(incrementalSave.mock.calls[0]![1]).toEqual([
      { kind: 'structure' },
      { kind: 'currentScene' },
    ]);

    useStageStore.getState().deleteScene('scene-1');
    await flushStageSave();
    expect(incrementalSave.mock.calls[1]![1]).toEqual([
      { kind: 'structure' },
      { kind: 'currentScene' },
    ]);
  });

  it('keeps allocated bytes intact across scene deletion and undo', async () => {
    vi.useRealTimers();
    const { teardown } = await useInMemoryAssetPool();
    const ref = await getAssetPool().put(new Blob(['undo-safe-media'], { type: 'image/png' }));
    const deleted = scene('scene-media');
    if (deleted.content.type !== 'slide') throw new Error('Expected a slide scene');
    deleted.content.canvas.elements = [
      {
        id: 'image-media',
        type: 'image',
        src: ref,
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        rotate: 0,
        fixedRatio: true,
      },
    ];
    useStageStore.setState({
      scenes: [deleted, scene('scene-survivor')],
      currentSceneId: deleted.id,
    });

    useStageStore.getState().deleteScene(deleted.id);
    expect(useStageStore.getState().scenes.map((entry) => entry.id)).toEqual(['scene-survivor']);

    useStageStore.getState().setScenes([deleted, ...useStageStore.getState().scenes]);
    const restored = useStageStore.getState().scenes[0];
    expect(restored.content.type).toBe('slide');
    if (restored.content.type !== 'slide') throw new Error('Expected a restored slide scene');
    expect(restored.content.canvas.elements[0]).toMatchObject({ src: ref });
    const url = await getAssetPool().resolve(ref);
    expect(url).not.toBeNull();
    await expect(fetch(url!).then((response) => response.text())).resolves.toBe('undo-safe-media');
    await getAssetPool().release(ref);
    await teardown();
  });

  it('persists current-scene state without marking document data', async () => {
    useStageStore.getState().setCurrentSceneId('scene-2');
    await flushStageSave();
    expect(incrementalSave.mock.calls[0]![1]).toEqual([{ kind: 'currentScene' }]);
  });

  it('retains failed dirt for an explicit retry', async () => {
    incrementalSave.mockRejectedValueOnce(new Error('disk full'));
    useStageStore.getState().updateScene('scene-1', { title: 'retry me' });

    await expect(flushStageSave()).rejects.toThrow('disk full');
    incrementalSave.mockResolvedValueOnce(undefined);
    await flushStageSave();

    expect(incrementalSave).toHaveBeenCalledTimes(2);
    expect(incrementalSave.mock.calls[1]![1]).toEqual([{ kind: 'scene', sceneId: 'scene-1' }]);
  });

  it('drains a mutation that lands between concurrent flush calls', async () => {
    let releaseFirst!: () => void;
    incrementalSave.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    useStageStore.getState().updateScene('scene-1', { title: 'pending' });

    const first = flushStageSave();
    await vi.waitFor(() => expect(incrementalSave).toHaveBeenCalledOnce());
    useStageStore.getState().updateScene('scene-2', { title: 'landed during write' });
    const second = flushStageSave();
    releaseFirst();
    await Promise.all([first, second]);
    expect(incrementalSave).toHaveBeenCalledTimes(2);
    expect(incrementalSave.mock.calls[1]![1]).toEqual([{ kind: 'scene', sceneId: 'scene-2' }]);
  });

  it('starts a covering round when an older in-flight round reports a failure', async () => {
    let releaseFirst!: (result: { failedChanges: [{ kind: 'chats' }] }) => void;
    incrementalSave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        }),
    );
    useStageStore.getState().setChats([
      {
        id: 'chat-1',
        type: 'qa',
        title: 'Chat',
        status: 'idle',
        messages: [],
        config: { agentIds: [] },
        toolCalls: [],
        pendingToolCalls: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    const staleFlush = flushStageSave();
    await vi.waitFor(() => expect(incrementalSave).toHaveBeenCalledOnce());
    useStageStore.getState().updateScene('scene-2', { title: 'must become durable' });
    const coveringFlush = flushStageSave();

    releaseFirst({ failedChanges: [{ kind: 'chats' }] });
    await coveringFlush;
    expect(incrementalSave).toHaveBeenCalledTimes(2);
    expect(incrementalSave.mock.calls[1]![1]).toEqual([
      { kind: 'chats' },
      { kind: 'scene', sceneId: 'scene-2' },
    ]);
    await staleFlush;
  });

  it('does not retry or rebind a stale learner write', async () => {
    incrementalSave.mockResolvedValueOnce('chats-dropped');
    const snapshot = useStageStore.getState().chatSnapshot;
    useStageStore.getState().setChats([]);
    await flushStageSave();
    await vi.advanceTimersByTimeAsync(30000);
    expect(incrementalSave).toHaveBeenCalledOnce();
    expect(useStageStore.getState().chatSnapshot).toBe(snapshot);
  });

  const qa: ChatSession = {
    id: 'qa',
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
  it.each(['aggregate', 'incremental'])(
    'binds only the managed chats saved by an in-flight %s write',
    async (kind) => {
      const lecture = { ...qa, id: 'old', type: 'lecture' as const };
      useStageStore.setState({
        chats: [lecture],
        chatSnapshot: {
          sessions: [lecture],
          restoreMarker: null,
          managedTypes: ['qa'],
          stageId: 'stage-1',
          learnerKey: 'a',
        },
      });
      const save = incrementalSave;
      let release!: () => void;
      save.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      useStageStore.getState().setChats([lecture, qa]);
      const saving =
        kind === 'aggregate' ? useStageStore.getState().saveToStorage() : flushStageSave();
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
      useStageStore.getState().setChats([{ ...lecture, updatedAt: 2 }, qa]);
      release();
      await saving;
      await vi.advanceTimersByTimeAsync(5000);
      expect(incrementalSave).toHaveBeenCalledTimes(1);
      expect(useStageStore.getState().chatSnapshot.sessions).toEqual([lecture, qa]);
      useStageStore.getState().setChats([]);
      await flushStageSave();
      expect(incrementalSave.mock.calls.at(-1)![2].chatSnapshot.sessions).toEqual([lecture, qa]);
      expect(useStageStore.getState().chatSnapshot.sessions).toEqual([lecture]);
    },
  );

  it('uses one scoped chat writer when a document save overlaps a flush', async () => {
    useStageStore.setState({
      chatSnapshot: {
        sessions: [],
        restoreMarker: null,
        managedTypes: ['qa'],
        stageId: 'stage-1',
        learnerKey: 'a',
      },
    });
    const second = { ...qa, id: 'second' };
    let release!: () => void;
    incrementalSave.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    useStageStore.getState().setChats([qa]);
    const first = flushStageSave();
    await vi.waitFor(() => expect(incrementalSave).toHaveBeenCalledOnce());
    useStageStore.getState().setChats([second]);
    const saving = useStageStore.getState().saveToStorage();
    await vi.waitFor(() => expect(fullSave).toHaveBeenCalledOnce());
    release();
    await Promise.all([first, saving]);
    expect(fullSave.mock.calls[0]![1].chats).toBeNull();
    expect(incrementalSave).toHaveBeenCalledTimes(2);
    expect(incrementalSave.mock.calls[1]![2].chatSnapshot.sessions).toEqual([qa]);
    expect(useStageStore.getState().chatSnapshot.sessions).toEqual([second]);
  });

  it('skips the chatSnapshot rebind when an in-flight round is fenced, so restored chats still reach storage', async () => {
    // A deletion fences a debounced flush round mid-flight ('stale-dropped').
    // Treating that as success would rebind chatSnapshot to chats that never
    // landed; after a failed deletion restores the chat descriptor, the retry
    // would then see its own unsaved chats as the persisted baseline and
    // storage-level no-op skips could silently swallow them. The rebind must
    // be skipped so the retry carries the honest pre-fence baseline.
    const chat: ChatSession = {
      id: 'chat-1',
      type: 'qa',
      title: 'Fenced chat',
      status: 'idle',
      messages: [],
      config: { agentIds: [] },
      toolCalls: [],
      pendingToolCalls: [],
      createdAt: 1,
      updatedAt: 1,
    };
    let releaseFirst!: (result: 'stale-dropped') => void;
    incrementalSave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        }),
    );
    useStageStore.getState().setChats([chat]);
    const snapshotBefore = useStageStore.getState().chatSnapshot;

    const fencedFlush = flushStageSave();
    await vi.waitFor(() => expect(incrementalSave).toHaveBeenCalledOnce());
    releaseFirst('stale-dropped');
    await fencedFlush;

    // No success bookkeeping: the baseline still records the chats as unsaved.
    expect(useStageStore.getState().chatSnapshot).toBe(snapshotBefore);

    // The deletion fails before removing the document; its failure path
    // re-queues the discarded chat descriptor (deleteStageData's restore).
    restorePendingStageChanges('stage-1', [{ kind: 'chats' }]);
    incrementalSave.mockResolvedValueOnce({ failedChanges: [] });
    await flushStageSave();

    expect(incrementalSave).toHaveBeenCalledTimes(2);
    // The restore carries the chat descriptor plus the full-aggregate re-mark
    // (untracked aggregate-save content has no descriptor of its own).
    expect(incrementalSave.mock.calls[1]![1]).toEqual(
      expect.arrayContaining([{ kind: 'chats' }, { kind: 'structure' }]),
    );
    // The retry carried the honest baseline (the pre-fence snapshot), not the
    // never-persisted chats…
    expect(incrementalSave.mock.calls[1]![2]).toEqual(
      expect.objectContaining({ chats: [chat], chatSnapshot: snapshotBefore }),
    );
    // …and only the verified write rebinds the snapshot.
    expect(useStageStore.getState().chatSnapshot.sessions).toEqual([chat]);
    expect(useStageStore.getState().chatSnapshot).not.toBe(snapshotBefore);
  });

  it('flushes old-document dirt when setStage switches documents', async () => {
    useStageStore.getState().updateScene('scene-1', { title: 'stale' });
    useStageStore.getState().setStage(stage('stage-2'));

    await flushStageSave();
    await vi.waitFor(() => expect(incrementalSave).toHaveBeenCalledTimes(2));
    expect(incrementalSave.mock.calls[0]![0]).toBe('stage-1');
    expect(incrementalSave.mock.calls[0]![1]).toEqual([{ kind: 'scene', sceneId: 'scene-1' }]);
    expect(incrementalSave.mock.calls[1]![0]).toBe('stage-2');
    expect(incrementalSave.mock.calls[1]![1]).toEqual([{ kind: 'structure' }, { kind: 'stage' }]);
  });

  it('retries a failed departing-stage snapshot once without blocking navigation', async () => {
    incrementalSave
      .mockResolvedValueOnce({ failedChanges: [{ kind: 'scene', sceneId: 'scene-1' }] })
      .mockResolvedValueOnce({ failedChanges: [] });
    useStageStore.getState().updateScene('scene-1', { title: 'departing' });

    useStageStore.getState().setStage(stage('stage-2'));
    expect(useStageStore.getState().stage?.id).toBe('stage-2');
    await vi.waitFor(() => expect(incrementalSave).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(100);

    expect(incrementalSave).toHaveBeenCalledTimes(2);
    expect(incrementalSave.mock.calls[0]![0]).toBe('stage-1');
    expect(incrementalSave.mock.calls[1]![0]).toBe('stage-1');
    expect(incrementalSave.mock.calls[1]![1]).toEqual([{ kind: 'scene', sceneId: 'scene-1' }]);
  });

  it('retains chat dirt when chat persistence reports an isolated failure', async () => {
    incrementalSave
      .mockResolvedValueOnce({ failedChanges: [{ kind: 'chats' }] })
      .mockResolvedValueOnce({ failedChanges: [] });
    useStageStore.getState().setChats([
      {
        id: 'chat-1',
        type: 'qa',
        title: 'Chat',
        status: 'idle',
        messages: [],
        config: { agentIds: [] },
        toolCalls: [],
        pendingToolCalls: [],
        createdAt: 1,
        updatedAt: 1,
      } satisfies ChatSession,
    ]);

    await flushStageSave();
    await vi.advanceTimersByTimeAsync(500);
    expect(incrementalSave).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect(incrementalSave).toHaveBeenCalledTimes(2);
    expect(incrementalSave.mock.calls[1]![1]).toEqual([{ kind: 'chats' }]);
  });

  it('coalesces streaming chat deltas behind the reference implementation retry cadence', async () => {
    incrementalSave
      .mockResolvedValueOnce({ failedChanges: [{ kind: 'chats' }] })
      .mockResolvedValueOnce({ failedChanges: [] });
    const base: ChatSession = {
      id: 'chat-stream',
      type: 'qa',
      title: 'Streaming',
      status: 'active',
      messages: [],
      config: { agentIds: [] },
      toolCalls: [],
      pendingToolCalls: [],
      createdAt: 1,
      updatedAt: 1,
    };
    useStageStore.getState().setChats([base]);
    await flushStageSave();

    for (let delta = 1; delta <= 64; delta += 1) {
      useStageStore.getState().setChats([{ ...base, updatedAt: delta + 1 }]);
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(incrementalSave).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);

    // Sixty-four deltas produce one retry, not one runtime/session/KV cycle per delta.
    expect(incrementalSave).toHaveBeenCalledTimes(2);
  });

  it('clears document dirt but retains and retries chat dirt after a split full save', async () => {
    fullSave.mockResolvedValueOnce({ failedChanges: [{ kind: 'chats' }] });
    useStageStore.getState().updateScene('scene-1', { title: 'document succeeds' });
    useStageStore.getState().setChats([
      {
        id: 'chat-1',
        type: 'qa',
        title: 'Retry chat',
        status: 'idle',
        messages: [],
        config: { agentIds: [] },
        toolCalls: [],
        pendingToolCalls: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    await expect(useStageStore.getState().saveToStorage()).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(500);

    expect(fullSave).toHaveBeenCalledOnce();
    expect(incrementalSave).toHaveBeenCalledOnce();
    expect(incrementalSave.mock.calls[0]![1]).toEqual([{ kind: 'chats' }]);
  });
});

it('drains independent edits after a mixed sizing refusal without resending blocked changes', async () => {
  const { hasUnsavedSceneEdit, writePendingChangesForUnload } = await import('@/lib/store/stage');
  const refusal = { status: 409, code: 'SLIDE_SIZING_UPGRADE_REQUIRED' };
  const chat: ChatSession = {
    id: 'chat',
    type: 'qa',
    title: 'before',
    status: 'idle',
    messages: [],
    config: { agentIds: [] },
    toolCalls: [],
    pendingToolCalls: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const state = useStageStore.getState();
  state.updateScene('scene-1', { title: 'blocked' });
  state.setChats([chat]);
  state.setCurrentSceneId('scene-2');
  incrementalSave.mockRejectedValueOnce(refusal);
  await expect(flushStageSave()).rejects.toMatchObject(refusal);
  expect(incrementalSave.mock.calls[1]?.[1]).toEqual([{ kind: 'chats' }, { kind: 'currentScene' }]);
  state.setChats([{ ...chat, title: 'after' }]);
  state.setCurrentSceneId('scene-1');
  incrementalSave.mockResolvedValueOnce({ failedChanges: [{ kind: 'chats' }] });
  await expect(flushStageSave()).rejects.toMatchObject(refusal);
  expect(incrementalSave.mock.calls[2]?.[1]).toEqual([{ kind: 'chats' }, { kind: 'currentScene' }]);
  await vi.advanceTimersByTimeAsync(3000);
  expect(incrementalSave.mock.calls[3]?.[1]).toEqual([{ kind: 'chats' }]);
  expect(useStageStore.getState().chatSnapshot.sessions[0]?.title).toBe('after');
  expect(hasUnsavedSceneEdit('stage-1', 'scene-1')).toBe(true);
  expect(writePendingChangesForUnload()).toBe(true);
  await vi.advanceTimersByTimeAsync(3000);
  expect(incrementalSave).toHaveBeenCalledTimes(4);
});

it('retries the device position alone after a sizing refusal and device failure', async () => {
  const refusal = { status: 409, code: 'SLIDE_SIZING_UPGRADE_REQUIRED' };
  const state = useStageStore.getState();
  state.updateScene('scene-1', { title: 'blocked' });
  incrementalSave.mockRejectedValueOnce(refusal);
  await expect(flushStageSave()).rejects.toMatchObject(refusal);
  state.setCurrentSceneId('scene-2');
  incrementalSave.mockRejectedValueOnce(new Error('device busy'));
  await expect(flushStageSave()).rejects.toThrow('device busy');
  await vi.advanceTimersByTimeAsync(6000);
  expect(incrementalSave.mock.calls.slice(1).map((args) => args[1])).toEqual([
    [{ kind: 'currentScene' }],
    [{ kind: 'currentScene' }],
  ]);
  await expect(flushStageSave()).rejects.toMatchObject(refusal);
  expect(incrementalSave).toHaveBeenCalledTimes(3);
});
