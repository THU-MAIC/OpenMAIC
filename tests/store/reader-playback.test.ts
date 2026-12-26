import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ActionEngine } from '@/lib/action/engine';
import { createStageAPI } from '@/lib/api/stage-api';
import { PlaybackEngine } from '@/lib/playback/engine';
import { useCanvasStore } from '@/lib/store/canvas';
import { flushStageSave, useStageStore, writePendingChangesForUnload } from '@/lib/store/stage';
import type { Scene } from '@/lib/types/stage';
import type { AudioPlayer } from '@/lib/utils/audio-player';
import { saveStageData, saveStageDataIncremental } from '@/lib/utils/stage-storage';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));
vi.mock('@/lib/i18n/config', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/lib/utils/stage-storage', () => ({
  saveStageData: vi.fn(),
  saveStageDataIncremental: vi.fn(),
}));

let engine: ActionEngine;

beforeEach(() => {
  vi.clearAllMocks();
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
