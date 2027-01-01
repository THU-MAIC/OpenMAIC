import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpRuntimeStoreError } from '@openmaic/storage/runtime/http';
import { InvalidChatSaveScopeError } from '@/lib/utils/chat-storage-core';

const { prepareScenes, moveToPage, saveChatSessions, server } = vi.hoisted(() => ({
  prepareScenes: vi.fn(async (_stageId: string, scenes: unknown[]) => scenes),
  moveToPage: vi.fn().mockResolvedValue(undefined),
  saveChatSessions: vi.fn().mockResolvedValue(undefined),
  server: { runtime: null as unknown },
}));

vi.mock('@/lib/document-store', () => ({
  getDocumentStore: () => server.runtime,
}));
vi.mock('@/lib/playback/position', () => ({ moveToPage }));
vi.mock('@/lib/pbl/v2/runtime/document-persistence', () => ({
  preparePBLScenesForDocumentPersistence: prepareScenes,
}));
vi.mock('@/lib/utils/chat-storage-lock', () => ({
  withRuntimeStorageSharedLock: (callback: () => unknown) => callback(),
  withRuntimeStorageExclusiveLock: (callback: () => unknown) => callback(),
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
import { resetCourseSaversForTests } from '@/lib/course-saving/savers';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';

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

/** The pages and settings as this tab changed them. */
const titled = (index: number, title: string): Scene[] =>
  scenes.map((scene, at) => (at === index ? { ...scene, title } : scene)) as Scene[];

let runtime: FakeCourseRuntime;

beforeEach(() => {
  runtime = new FakeCourseRuntime();
  runtime.seed(stage, scenes, data.outline);
  server.runtime = runtime;
  resetCourseSaversForTests();
  vi.stubGlobal('fetch', runtime.fetch);
  prepareScenes.mockClear();
  moveToPage.mockReset().mockResolvedValue(undefined);
  saveChatSessions.mockReset().mockResolvedValue(undefined);
});

describe('saveStageDataIncremental', () => {
  it('writes no page when the learner’s part of it could not be stored', async () => {
    prepareScenes.mockRejectedValueOnce(new Error('runtime unavailable'));
    await expect(
      saveStageData('stage-1', { ...data, scenes: titled(0, 'Changed') }, 0),
    ).rejects.toThrow('runtime unavailable');
    expect(runtime.edits).toEqual([]);
  });

  it('prepares and writes exactly one dirty scene', async () => {
    const changed = titled(1, 'Changed');
    await saveStageDataIncremental(
      'stage-1',
      [{ kind: 'scene', sceneId: 'scene-2' }],
      { ...data, scenes: changed },
      0,
    );

    expect(prepareScenes).toHaveBeenCalledWith('stage-1', [changed[1]]);
    expect(runtime.edits).toHaveLength(1);
    expect(runtime.edits[0]).toEqual({
      scenes: expect.any(Array),
      saveOrder: { writer: expect.any(String), sequence: 1 },
    });
    expect(runtime.edits[0]!.scenes!.map(({ id }) => id)).toEqual(['scene-2']);
    expect(runtime.scene('stage-1', 'scene-2')!.title).toBe('Changed');
  });

  it('sends nothing for a scene that is as the server has it', async () => {
    await saveStageDataIncremental('stage-1', [{ kind: 'scene', sceneId: 'scene-2' }], data, 0);
    expect(runtime.edits).toEqual([]);
  });

  it('gives a scene without a place the one it has on the server', async () => {
    const unordered = [scenes[0], { ...scenes[1], title: 'Changed', order: undefined }] as Scene[];
    await saveStageDataIncremental(
      'stage-1',
      [{ kind: 'scene', sceneId: 'scene-2' }],
      { ...data, scenes: unordered },
      0,
    );
    expect(runtime.scene('stage-1', 'scene-2')).toMatchObject({ title: 'Changed', order: 2 });
  });

  it('sends a structural change as what was added, moved and removed', async () => {
    // Opened by a save, then a page goes and another comes before the one that stays.
    await saveStageDataIncremental(
      'stage-1',
      [{ kind: 'scene', sceneId: 'scene-1' }],
      { ...data, scenes: titled(0, 'Changed') },
      0,
    );
    const added = { ...scenes[1]!, id: 'scene-3', title: 'Three', order: 1 } as Scene;
    const next = [added, { ...scenes[1]!, order: 2.5 } as Scene];
    await saveStageDataIncremental(
      'stage-1',
      [{ kind: 'structure' }],
      { ...data, scenes: next },
      0,
    );
    expect(prepareScenes).toHaveBeenLastCalledWith('stage-1', next);
    expect(runtime.edits.at(-1)).toEqual({
      saveOrder: { writer: runtime.edits[0]!.saveOrder!.writer, sequence: 2 },
      scenes: [{ id: 'scene-3', content: expect.objectContaining({ id: 'scene-3' }) }],
      moved: [{ id: 'scene-2', order: 2.5 }],
      removed: ['scene-1'],
    });
    expect(runtime.scenes('stage-1').map(({ id }) => id)).toEqual(['scene-3', 'scene-2']);
  });

  it('does not enter the document store for current-scene-only changes', async () => {
    await saveStageDataIncremental('stage-1', [{ kind: 'currentScene' }], data, 0);
    expect(runtime.exchanges).toEqual([]);
    expect(moveToPage).toHaveBeenCalledWith('stage-1', 'scene-1');
  });

  it('fails when the course is not on the server, and creates none', async () => {
    runtime.courses.clear();
    await expect(
      saveStageDataIncremental('stage-1', [{ kind: 'scene', sceneId: 'scene-1' }], data, 0),
    ).rejects.toThrow('not on the server');
    expect(runtime.edits).toEqual([]);
  });

  it('uses one edit for a mixed scene-and-stage batch', async () => {
    await saveStageDataIncremental(
      'stage-1',
      [{ kind: 'scene', sceneId: 'scene-1' }, { kind: 'stage' }],
      { ...data, stage: { ...stage, style: 'plain' }, scenes: titled(0, 'Changed') },
      0,
    );
    expect(runtime.edits).toHaveLength(1);
    expect(runtime.edits[0]).toMatchObject({ stage: { style: 'plain' } });
    expect(runtime.stage('stage-1').style).toBe('plain');
    expect(runtime.scene('stage-1', 'scene-1')!.title).toBe('Changed');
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

    await expect(
      saveStageData('stage-1', { ...data, scenes: titled(0, 'Changed') }, 0),
    ).resolves.toEqual({
      failedChanges: [{ kind: 'chats' }],
    });
    expect(runtime.scene('stage-1', 'scene-1')!.title).toBe('Changed');
    expect(moveToPage).toHaveBeenCalledWith('stage-1', 'scene-1');
  });
});

describe('the outline a producer recorded', () => {
  it('keeps producer and producerRef through a full save of the browser outline', async () => {
    runtime.seed(stage, scenes, {
      outlines: [],
      generationComplete: false,
      producer: 'server-job',
      producerRef: 'run-AAAAAAAAAAAAAAAA',
      createdAt: 1,
      updatedAt: 1,
    });
    await saveStageData(
      'stage-1',
      { ...data, outline: { outlines: [], generationComplete: true, createdAt: 5, updatedAt: 5 } },
      0,
    );
    expect(runtime.edits).toEqual([
      {
        outline: { generationComplete: true },
        saveOrder: { writer: expect.any(String), sequence: 1 },
      },
    ]);
    expect(runtime.outline('stage-1')).toMatchObject({
      producer: 'server-job',
      producerRef: 'run-AAAAAAAAAAAAAAAA',
      generationComplete: true,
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
    expect(runtime.edits).toHaveLength(1);
    expect(JSON.stringify(runtime.edits[0])).toContain('ast_placed');
    expect(JSON.stringify(runtime.edits[0])).not.toContain('gen_img_9');
  });
});

it('distinguishes a document-only save from an empty chat list', async () => {
  await saveStageData('stage-1', { ...data, scenes: titled(0, 'Changed'), chats: null }, 0);
  expect(runtime.scene('stage-1', 'scene-1')!.title).toBe('Changed');
  expect(saveChatSessions).not.toHaveBeenCalled();
  await saveStageData('stage-1', { ...data, chats: [] }, 0);
  expect(saveChatSessions).toHaveBeenCalledOnce();
});

it('reports a stale chat separately from a successful document and cursor or a retryable failure', async () => {
  saveChatSessions.mockRejectedValueOnce(new InvalidChatSaveScopeError());
  await expect(
    saveStageData('stage-1', { ...data, scenes: titled(0, 'Changed') }, 0),
  ).resolves.toBe('chats-dropped');
  expect(runtime.scene('stage-1', 'scene-1')!.title).toBe('Changed');
  expect(moveToPage).toHaveBeenCalledOnce();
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
