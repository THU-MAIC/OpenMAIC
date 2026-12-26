import { describe, expect, it, vi } from 'vitest';

const { forgetPosition } = vi.hoisted(() => ({
  forgetPosition: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/playback/position', () => ({ forgetPosition }));
vi.mock('@/lib/document-store', () => ({
  withDocumentLock: async (_stageId: string, work: () => Promise<unknown>) => work(),
  getDocumentStore: vi.fn(() => ({
    loadDocument: vi.fn().mockResolvedValue(null),
  })),
}));
vi.mock('@/lib/course-library-client', () => ({
  courseLibrary: { deleteCourse: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('@/lib/runtime/store', () => ({
  beginStageRuntimeDeletionSafely: vi.fn(() => ({
    completion: Promise.resolve(),
    settlement: Promise.resolve(),
  })),
}));
vi.mock('@/lib/device-storage/database', () => ({
  db: {
    mediaFiles: {
      where: () => ({ equals: () => ({ toArray: vi.fn().mockResolvedValue([]) }) }),
      bulkDelete: vi.fn().mockResolvedValue(undefined),
    },
  },
}));
vi.mock('@/lib/media/asset-pool', () => ({
  removeAsset: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/utils/chat-storage', () => ({
  saveChatSessions: vi.fn(),
  loadChatSessions: vi.fn(),
}));
vi.mock('@/lib/quiz/persistence', () => ({ clearAllForScene: vi.fn() }));
vi.mock('@/lib/pbl/v2/runtime/drain', () => ({
  clearStageDrainWatermarks: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/utils/chat-storage-lock', () => ({
  withRuntimeStorageExclusiveLockUntilSettled: vi.fn(
    async (work: (releaseCaller: (value: unknown) => void) => Promise<unknown>) => work(() => {}),
  ),
  withRuntimeStorageSharedLock: vi.fn(),
}));

import { deleteStageData } from '@/lib/utils/stage-storage';

describe('stage deletion playback cleanup', () => {
  it('clears the device-scoped playback cursor', async () => {
    await deleteStageData('stage-delete');
    expect(forgetPosition).toHaveBeenCalledExactlyOnceWith('stage-delete');
  });
});
