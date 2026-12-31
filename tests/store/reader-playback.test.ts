import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ActionEngine } from '@/lib/action/engine';
import { createStageAPI } from '@/lib/api/stage-api';
import { PlaybackEngine } from '@/lib/playback/engine';
import { useCanvasStore } from '@/lib/store/canvas';
import { flushStageSave, useStageStore, writePendingChangesForUnload } from '@/lib/store/stage';
import type { Scene } from '@/lib/types/stage';
import type { AudioPlayer } from '@/lib/utils/audio-player';
import {
  loadStageData,
  saveStageData,
  saveStageDataIncremental,
  writeStageChangesForUnload,
  type PendingChange,
} from '@/lib/utils/stage-storage';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));
vi.mock('@/lib/i18n/config', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/lib/pbl/v2/runtime/hydration', () => ({
  hydratePBLScenesFromRuntime: vi.fn(async (_stageId: string, scenes: Scene[]) => scenes),
}));
vi.mock('@/lib/utils/stage-storage', () => ({
  loadStageData: vi.fn(),
  saveStageData: vi.fn(),
  saveStageDataIncremental: vi.fn(),
  writeStageChangesForUnload: vi.fn((_stageId: string, changes: PendingChange[]) => ({
    sent: changes,
    losesChanges: false,
    settled: Promise.resolve(true),
  })),
}));

let engine: ActionEngine;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(saveStageData).mockReset();
  vi.mocked(saveStageDataIncremental).mockReset();
  useStageStore.setState({ stage: { id: 'course', name: 'Course', createdAt: 1, updatedAt: 1 } });
  useStageStore.getState().setViewerAccess({ isOwner: false });
  engine = new ActionEngine(useStageStore);
});

afterEach(() => {
  engine.dispose();
  useStageStore.getState().clearStore();
  useCanvasStore.getState().resetCanvasState();
});

it('resumes at the second speech without saving the board created by the reset', async () => {
  const scene = {
    id: 'slide',
    actions: [
      { type: 'speech', id: 'first', text: 'First' },
      { type: 'speech', id: 'second', text: 'Second' },
    ],
  } as Scene;
  const playback = new PlaybackEngine([scene], engine, { stop: vi.fn() } as unknown as AudioPlayer);
  expect(await playback.jumpToAction(1, { autoplay: false })).toBe(true);
  expect(playback.getSnapshot().actionIndex).toBe(1);
  expect(useStageStore.getState().stage?.whiteboard?.[0].elements).toEqual([]);
  await flushStageSave();
  expect(saveStageDataIncremental).not.toHaveBeenCalled();
  expect(toastError).not.toHaveBeenCalled();
});

async function drawOnBoard() {
  await engine.execute({ id: 'open', type: 'wb_open' }, { silent: true });
  await engine.execute(
    { id: 'draw', type: 'wb_draw_text', elementId: 'note', content: 'Hello', x: 10, y: 20 },
    { silent: true },
  );
}

it('shows lecture writing to a reader without queuing a course save', async () => {
  await drawOnBoard();
  expect(useCanvasStore.getState().whiteboardOpen).toBe(true);
  expect(useStageStore.getState().stage?.whiteboard?.[0].elements[0].id).toBe('note');
  await flushStageSave();
  expect(saveStageDataIncremental).not.toHaveBeenCalled();
  expect(writePendingChangesForUnload()).toBe(false);
  expect(await useStageStore.getState().saveToStorage()).toBe(false);
  expect(saveStageData).not.toHaveBeenCalled();
});

it('still saves an owner edit and the lecture board', async () => {
  useStageStore.getState().setViewerAccess({ isOwner: true });
  await drawOnBoard();
  createStageAPI(useStageStore).stage.update({ description: 'Edited' });
  await flushStageSave();
  expect(vi.mocked(saveStageDataIncremental).mock.calls[0]?.slice(0, 3)).toMatchObject([
    'course',
    [{ kind: 'stage' }],
    { stage: { description: 'Edited', whiteboard: [{ elements: [{ id: 'note' }] }] } },
  ]);
});

it('warns an editor when the server refuses a previously permitted save', async () => {
  useStageStore.getState().setViewerAccess({ isOwner: true });
  const refusal = new RuntimeApiError(403, 'FORBIDDEN', 'no');
  vi.mocked(saveStageDataIncremental).mockRejectedValueOnce(refusal);
  createStageAPI(useStageStore).stage.update({ description: 'Edited' });
  await expect(flushStageSave()).rejects.toBe(refusal);
  await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith('classroom.saveRefused'));
});

it('saves the reader position independently of course changes', async () => {
  useStageStore.getState().setOutlines([]);
  useStageStore.getState().setCurrentSceneId('next');
  await flushStageSave();
  expect(vi.mocked(saveStageDataIncremental).mock.calls[0]?.[1]).toEqual([
    { kind: 'currentScene' },
  ]);
});

it('does not carry reader access into a new course', async () => {
  useStageStore.getState().setStage({ id: 'new', name: 'New', createdAt: 2, updatedAt: 2 });
  await flushStageSave();
  expect(vi.mocked(saveStageDataIncremental).mock.calls[0]?.[0]).toBe('new');
});

it('loads a legacy completed course for a reader without saving or showing saveRefused', async () => {
  const refusal = new RuntimeApiError(404, 'NOT_FOUND', 'Not found');
  vi.mocked(saveStageData).mockRejectedValueOnce(refusal);
  vi.mocked(saveStageDataIncremental).mockRejectedValueOnce(refusal);
  vi.mocked(loadStageData).mockResolvedValueOnce({
    stage: { id: 'legacy', name: 'Legacy', createdAt: 1, updatedAt: 1 },
    scenes: [
      {
        id: 's1',
        stageId: 'legacy',
        type: 'slide',
        title: 'S1',
        order: 1,
        content: {
          type: 'slide',
          canvas: {
            id: 'c1',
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
        id: 's2',
        stageId: 'legacy',
        type: 'slide',
        title: 'S2',
        order: 2,
        content: {
          type: 'slide',
          canvas: {
            id: 'c2',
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
    ] as Scene[],
    currentSceneId: 's1',
    chats: [],
    outline: {
      outlines: [
        { id: 'o1', type: 'slide', title: 'O1', description: 'd', keyPoints: [], order: 1 },
        { id: 'o2', type: 'slide', title: 'O2', description: 'd', keyPoints: [], order: 2 },
      ],
      generationComplete: false,
      createdAt: 1,
      updatedAt: 1,
    },
  });

  await useStageStore.getState().loadFromStorage('legacy');
  useStageStore.getState().setViewerAccess({ isOwner: false });

  expect(useStageStore.getState().generationComplete).toBe(true);
  expect(useStageStore.getState().generatingOutlines).toEqual([]);
  await flushStageSave();
  expect(saveStageData).not.toHaveBeenCalled();
  expect(saveStageDataIncremental).not.toHaveBeenCalled();
  expect(toastError).not.toHaveBeenCalled();
});

it('drops queued document changes and cancels the save timer when switching to read-only', async () => {
  vi.useFakeTimers();
  try {
    useStageStore.getState().setViewerAccess({ isOwner: true });
    createStageAPI(useStageStore).stage.update({ description: 'Queued before access check' });
    expect(vi.getTimerCount()).toBe(1);

    useStageStore.getState().setViewerAccess({ isOwner: false });
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(5_000);
    await flushStageSave();
    expect(saveStageDataIncremental).not.toHaveBeenCalled();

    // Preserves non-document changes (e.g. currentScene) while stripping document edits.
    useStageStore.getState().setViewerAccess({ isOwner: true });
    createStageAPI(useStageStore).stage.update({ description: 'Queued again' });
    useStageStore.getState().setCurrentSceneId('scene-2');
    useStageStore.getState().setViewerAccess({ isOwner: false });

    await flushStageSave();
    expect(vi.mocked(saveStageDataIncremental).mock.calls[0]?.[1]).toEqual([
      { kind: 'currentScene' },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it('filters queued document changes in flush and unload guards when readOnly is true', async () => {
  // Ensure the storage module is loaded so writePendingChangesForUnload runs synchronously.
  useStageStore.getState().setViewerAccess({ isOwner: true });
  useStageStore.getState().setCurrentSceneId('warmup');
  await flushStageSave();
  vi.mocked(saveStageDataIncremental).mockClear();
  vi.mocked(writeStageChangesForUnload).mockClear();

  // Only a document edit queued, then readOnly becomes true directly.
  createStageAPI(useStageStore).stage.update({ description: 'Must not flush' });
  useStageStore.setState({ readOnly: true });
  expect(writePendingChangesForUnload()).toBe(false);
  expect(writeStageChangesForUnload).not.toHaveBeenCalled();
  await flushStageSave();
  expect(saveStageDataIncremental).not.toHaveBeenCalled();

  // Document edit + reader position queued, then readOnly becomes true: unload keeps only position.
  useStageStore.setState({ readOnly: false });
  createStageAPI(useStageStore).stage.update({ description: 'Must not unload' });
  useStageStore.getState().setCurrentSceneId('scene-3');
  useStageStore.setState({ readOnly: true });
  expect(writePendingChangesForUnload()).toBe(false);
  expect(vi.mocked(writeStageChangesForUnload).mock.calls[0]?.[1]).toEqual([
    { kind: 'currentScene' },
  ]);

  // Document edit + reader position queued, then readOnly becomes true: flush keeps only position.
  useStageStore.setState({ readOnly: false });
  createStageAPI(useStageStore).stage.update({ description: 'Must not save' });
  useStageStore.getState().setCurrentSceneId('scene-4');
  useStageStore.setState({ readOnly: true });
  await flushStageSave();
  expect(vi.mocked(saveStageDataIncremental).mock.calls[0]?.[1]).toEqual([
    { kind: 'currentScene' },
  ]);
});
