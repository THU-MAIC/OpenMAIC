import { describe, expect, it, vi } from 'vitest';

const { deleteCourse, forgetPosition, clearAllForScene } = vi.hoisted(() => ({
  deleteCourse: vi.fn().mockResolvedValue(undefined),
  forgetPosition: vi.fn().mockResolvedValue(undefined),
  clearAllForScene: vi.fn(),
}));

vi.mock('@/lib/playback/position', () => ({ forgetPosition }));
vi.mock('@/lib/document-store', () => ({
  withDocumentLock: async (_stageId: string, work: () => Promise<unknown>) => work(),
  getDocumentStore: vi.fn(() => ({
    loadDocument: vi.fn().mockResolvedValue({ scenes: [{ id: 'new-scene' }] }),
  })),
}));
vi.mock('@/lib/course-library-client', () => ({ courseLibrary: { deleteCourse } }));

const deleteStageRuntime = vi.hoisted(() => vi.fn());
vi.mock('@/lib/runtime/store', () => ({
  getRuntimeStore: () => ({ deleteStageRuntime }),
}));
vi.mock('@/lib/media/clear-stage-media-cache', () => ({
  clearStageMediaCache: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/pbl/v2/runtime/drain', () => ({
  clearStageDrainWatermarks: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/quiz/persistence', () => ({
  clearAllForScene,
}));
vi.mock('@/lib/utils/chat-storage-lock', () => ({
  withRuntimeStorageExclusiveLock: vi.fn(async (work: () => Promise<unknown>) => work()),
}));

import { deleteStageData } from '@/lib/utils/stage-storage';
import { clearStageMediaCache } from '@/lib/media/clear-stage-media-cache';
import { clearStageDrainWatermarks } from '@/lib/pbl/v2/runtime/drain';
import { withRuntimeStorageExclusiveLock } from '@/lib/utils/chat-storage-lock';

describe('deleteStageData', () => {
  it('cleans up the device without requesting an admin-only runtime deletion', async () => {
    await deleteStageData('stage-7');
    expect(deleteStageRuntime).not.toHaveBeenCalled();
    expect(vi.mocked(withRuntimeStorageExclusiveLock)).toHaveBeenCalledOnce();
    expect(deleteCourse).toHaveBeenCalledExactlyOnceWith('stage-7');
    expect(clearStageMediaCache).toHaveBeenCalledExactlyOnceWith('stage-7');
    expect(clearStageDrainWatermarks).toHaveBeenCalledExactlyOnceWith('stage-7');
    expect(forgetPosition).toHaveBeenCalledExactlyOnceWith('stage-7');
    expect(clearAllForScene).toHaveBeenCalledExactlyOnceWith('stage-7', 'new-scene');
    expect(deleteCourse).toHaveBeenCalledBefore(vi.mocked(clearStageMediaCache));
    expect(clearStageMediaCache).toHaveBeenCalledBefore(forgetPosition);
    expect(forgetPosition).toHaveBeenCalledBefore(clearAllForScene);
    expect(clearAllForScene).toHaveBeenCalledBefore(vi.mocked(clearStageDrainWatermarks));
  });
});
