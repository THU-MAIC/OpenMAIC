import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpRuntimeStoreError } from '@openmaic/storage/runtime/http';
import { InvalidChatSaveScopeError } from '@/lib/utils/chat-storage-core';
import { DocumentVersionError, HttpDocumentStoreError } from '@openmaic/storage';

const {
  loadDocument,
  mutateDocument,
  prepareScenes,
  putScene,
  putStage,
  saveCurrentScene,
  saveChatSessions,
  saveDocument,
} = vi.hoisted(() => {
  const store = {
    putScene: vi.fn().mockResolvedValue(undefined),
    putStage: vi.fn().mockResolvedValue(undefined),
    saveDocument: vi.fn().mockResolvedValue(undefined),
  };
  return {
    loadDocument: vi.fn(),
    mutateDocument: vi.fn(
      async (
        _stageId: string,
        callback: (document: unknown, documentStore: typeof store) => Promise<void>,
      ) => callback(loadDocument(), store),
    ),
    prepareScenes: vi.fn(async (_stageId: string, scenes: unknown[]) => scenes),
    putScene: store.putScene,
    putStage: store.putStage,
    saveCurrentScene: vi.fn().mockResolvedValue(undefined),
    saveChatSessions: vi.fn().mockResolvedValue(undefined),
    saveDocument: store.saveDocument,
  };
});

vi.mock('@/lib/document-store', () => ({
  mutateDocument,
  saveCurrentScene,
}));
vi.mock('@/lib/pbl/v2/runtime/document-persistence', () => ({
  preparePBLScenesForDocumentPersistence: prepareScenes,
}));
vi.mock('@/lib/utils/chat-storage-lock', () => ({
  withRuntimeStorageSharedLock: (callback: () => unknown) => callback(),
  withRuntimeStorageExclusiveLockUntilSettled: (callback: () => unknown) => callback(),
}));
vi.mock('@/lib/utils/chat-storage', () => ({
  ChatStorageLockUnavailableError: class extends Error {},
  saveChatSessions,
  loadChatSessions: vi.fn().mockResolvedValue([]),
  deleteChatSessions: vi.fn().mockResolvedValue(undefined),
}));

import {
  saveStageData,
  saveStageDataIncremental,
  type StageStoreData,
} from '@/lib/utils/stage-storage';
import type { Scene, Stage } from '@/lib/types/stage';

const stage: Stage = { id: 'stage-1', name: 'Stage', createdAt: 1, updatedAt: 1 };
const scenes: Scene[] = [
  {
    id: 'scene-1',
    stageId: 'stage-1',
    type: 'slide',
    title: 'One',
    order: 1,
    content: {
      type: 'slide',
      canvas: {
        id: 'canvas-1',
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
  },
  {
    id: 'scene-2',
    stageId: 'stage-1',
    type: 'slide',
    title: 'Two',
    order: 2,
    content: {
      type: 'slide',
      canvas: {
        id: 'canvas-2',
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
  },
];

const data: StageStoreData = {
  stage,
  scenes,
  currentSceneId: 'scene-1',
  chats: [],
  outline: { outlines: [], createdAt: 1, updatedAt: 1 },
};

beforeEach(() => {
  loadDocument.mockReset().mockReturnValue({
    stage,
    scenes,
    outline: data.outline,
    dslVersion: 'current',
  });
  mutateDocument.mockClear();
  prepareScenes.mockClear();
  putScene.mockReset().mockResolvedValue(undefined);
  putStage.mockReset().mockResolvedValue(undefined);
  saveDocument.mockReset().mockResolvedValue(undefined);
  saveCurrentScene.mockReset().mockResolvedValue(undefined);
  saveChatSessions.mockReset().mockResolvedValue(undefined);
});

describe('saveStageDataIncremental', () => {
  it('prepares and writes exactly one dirty scene', async () => {
    await saveStageDataIncremental('stage-1', [{ kind: 'scene', sceneId: 'scene-2' }], data, 0);

    expect(prepareScenes).toHaveBeenCalledWith('stage-1', [scenes[1]]);
    expect(putScene).toHaveBeenCalledOnce();
    expect(putScene.mock.calls[0]![1]).toEqual(expect.objectContaining({ id: 'scene-2' }));
    expect(saveDocument).not.toHaveBeenCalled();
    expect(putStage).not.toHaveBeenCalled();
  });

  it('normalizes an undefined scene order to its document index', async () => {
    const unorderedScenes = [scenes[0], { ...scenes[1], order: undefined }] as Scene[];
    await saveStageDataIncremental(
      'stage-1',
      [{ kind: 'scene', sceneId: 'scene-2' }],
      {
        ...data,
        scenes: unorderedScenes,
      },
      0,
    );

    expect(putScene.mock.calls[0]![1]).toEqual(expect.objectContaining({ order: 1 }));
  });

  it('uses the aggregate save for structural changes', async () => {
    await saveStageDataIncremental('stage-1', [{ kind: 'structure' }], data, 0);
    expect(prepareScenes).toHaveBeenCalledWith('stage-1', scenes);
    expect(saveDocument).toHaveBeenCalledOnce();
    expect(putScene).not.toHaveBeenCalled();
  });

  it('does not enter the document store for current-scene-only changes', async () => {
    await saveStageDataIncremental('stage-1', [{ kind: 'currentScene' }], data, 0);
    expect(mutateDocument).not.toHaveBeenCalled();
    expect(saveCurrentScene).toHaveBeenCalledWith('stage-1', 'scene-1');
  });

  it('falls back to a full save when an incremental destination is not current', async () => {
    putScene.mockRejectedValueOnce(
      new DocumentVersionError('stage-1', 'not-current', undefined, 'legacy'),
    );
    await saveStageDataIncremental('stage-1', [{ kind: 'scene', sceneId: 'scene-1' }], data, 0);
    expect(saveDocument).toHaveBeenCalledOnce();
    expect(prepareScenes).toHaveBeenCalledExactlyOnceWith('stage-1', [scenes[0]]);
    expect(saveDocument.mock.calls[0]![0].scenes).toMatchObject([
      { id: 'scene-1' },
      { id: 'scene-2' },
    ]);
  });

  it('uses one aggregate write for a mixed scene-and-stage batch', async () => {
    await saveStageDataIncremental(
      'stage-1',
      [{ kind: 'scene', sceneId: 'scene-1' }, { kind: 'stage' }],
      data,
      0,
    );

    expect(saveDocument).toHaveBeenCalledOnce();
    expect(putScene).not.toHaveBeenCalled();
    expect(putStage).not.toHaveBeenCalled();
  });

  it('reports an isolated chat failure without failing the document flush', async () => {
    saveChatSessions.mockRejectedValueOnce(new Error('runtime unavailable'));

    await expect(
      saveStageDataIncremental('stage-1', [{ kind: 'chats' }], data, 0),
    ).resolves.toEqual({
      failedChanges: [{ kind: 'chats' }],
    });
  });
});

describe('saveStageData', () => {
  it('reports a split chat failure after the document save succeeds', async () => {
    saveChatSessions.mockRejectedValueOnce(new Error('runtime unavailable'));

    await expect(saveStageData('stage-1', data, 0)).resolves.toEqual({
      failedChanges: [{ kind: 'chats' }],
    });
    expect(saveDocument).toHaveBeenCalledOnce();
    expect(saveCurrentScene).toHaveBeenCalledWith('stage-1', 'scene-1');
  });
});

describe('the outline a producer recorded', () => {
  it('keeps producer and producerRef through a full save of the browser outline', async () => {
    loadDocument.mockReturnValue({
      stage,
      scenes,
      outline: {
        outlines: [],
        generationComplete: true,
        producer: 'server-job',
        producerRef: 'run-AAAAAAAAAAAAAAAA',
        createdAt: 1,
        updatedAt: 1,
      },
      dslVersion: 'current',
    });
    await saveStageData(
      'stage-1',
      { ...data, outline: { outlines: [], generationComplete: true, createdAt: 5, updatedAt: 5 } },
      0,
    );
    expect(saveDocument).toHaveBeenCalledOnce();
    expect(saveDocument.mock.calls[0]![0].outline).toMatchObject({
      producer: 'server-job',
      producerRef: 'run-AAAAAAAAAAAAAAAA',
      generationComplete: true,
      updatedAt: 5,
    });
  });
});

describe('a scene saved after its run placed media', () => {
  it('writes the asset the run placed, not the placeholder this browser still holds', async () => {
    const { recordMediaAllocation } = await import('@/lib/media/pending-media-allocations');
    recordMediaAllocation({
      stageId: 'stage-1',
      placeholderRef: 'gen_img_9',
      assetId: 'ast_placed',
    });
    const held = structuredClone(scenes[1]!) as Scene & {
      content: { canvas: { elements: unknown[] } };
    };
    held.content.canvas.elements = [
      { type: 'image', id: 'img-el', src: 'gen_img_9', left: 0, top: 0, width: 10, height: 10 },
    ];
    await saveStageDataIncremental(
      'stage-1',
      [{ kind: 'scene', sceneId: 'scene-2' }],
      { ...data, scenes: [scenes[0]!, held] },
      0,
    );
    expect(putScene).toHaveBeenCalledOnce();
    expect(JSON.stringify(putScene.mock.calls[0]![1])).toContain('ast_placed');
    expect(JSON.stringify(putScene.mock.calls[0]![1])).not.toContain('gen_img_9');
  });
});

it('distinguishes a document-only save from an empty chat list', async () => {
  await saveStageData('stage-1', { ...data, chats: null }, 0);
  expect(saveDocument).toHaveBeenCalledOnce();
  expect(saveChatSessions).not.toHaveBeenCalled();
  await saveStageData('stage-1', { ...data, chats: [] }, 0);
  expect(saveChatSessions).toHaveBeenCalledOnce();
});

it('reports a stale chat separately from a successful document and cursor or a retryable failure', async () => {
  saveChatSessions.mockRejectedValueOnce(new InvalidChatSaveScopeError());
  await expect(saveStageData('stage-1', data, 0)).resolves.toBe('chats-dropped');
  expect(saveDocument).toHaveBeenCalledOnce();
  expect(saveCurrentScene).toHaveBeenCalledOnce();
  saveChatSessions.mockRejectedValueOnce(new InvalidChatSaveScopeError());
  await expect(saveStageDataIncremental('stage-1', [{ kind: 'chats' }], data, 0)).resolves.toBe(
    'chats-dropped',
  );
});

it('stops retrying only a confirmed learner refusal', async () => {
  saveChatSessions.mockRejectedValueOnce(
    new HttpRuntimeStoreError(403, 'FORBIDDEN_LEARNER', 'stale'),
  );
  await expect(saveStageDataIncremental('stage-1', [{ kind: 'chats' }], data, 0)).resolves.toBe(
    'chats-dropped',
  );
  saveChatSessions.mockRejectedValueOnce(new HttpRuntimeStoreError(403, 'HTTP_ERROR', 'unknown'));
  await expect(saveStageDataIncremental('stage-1', [{ kind: 'chats' }], data, 0)).resolves.toEqual({
    failedChanges: [{ kind: 'chats' }],
  });
});

it.each([
  new HttpDocumentStoreError(400, 'VALIDATION_FAILED', 'not-current'),
  new HttpDocumentStoreError(400, 'VALIDATION_FAILED', 'wrong stage', {
    stageId: 'other',
    versionError: 'not-current',
  }),
  new HttpDocumentStoreError(409, 'SLIDE_SIZING_UPGRADE_REQUIRED', 'upgrade'),
  new HttpDocumentStoreError(403, 'FORBIDDEN', 'no'),
  new HttpDocumentStoreError(401, 'INVALID_CREDENTIAL', 'no'),
  new DocumentVersionError('stage-1', 'future', '99.0.0', 'future'),
])('does not retry a non-upgrade refusal as a whole document: %s', async (error) => {
  putScene.mockRejectedValueOnce(error);
  await expect(
    saveStageDataIncremental('stage-1', [{ kind: 'scene', sceneId: 'scene-1' }], data, 0),
  ).rejects.toBe(error);
  expect(saveDocument).not.toHaveBeenCalled();
});
