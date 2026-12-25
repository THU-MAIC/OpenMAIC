import { describe, expect, it, vi } from 'vitest';

const { deleteDocument, forgetPosition, clearAllForScene } = vi.hoisted(() => ({
  deleteDocument: vi.fn().mockResolvedValue(undefined),
  forgetPosition: vi.fn().mockResolvedValue(undefined),
  clearAllForScene: vi.fn(),
}));

vi.mock('@/lib/playback/position', () => ({ forgetPosition }));
vi.mock('@/lib/document-store', () => ({
  mutateDocument: vi.fn(async (_stageId, work) =>
    work(
      {
        stage: { id: 'stage-7', name: 'Stage', createdAt: 1, updatedAt: 1 },
        scenes: [
          {
            id: 'new-scene',
            stageId: 'stage-7',
            type: 'text',
            title: 'Scene',
            order: 1,
            content: { type: 'text', markdown: '' },
          },
        ],
      },
      { deleteDocument },
    ),
  ),
  getDocumentStore: vi.fn(() => ({
    loadDocument: vi.fn().mockResolvedValue({ scenes: [{ id: 'new-scene' }] }),
    deleteDocument,
  })),
}));

// The live classroom-deletion flow (app/page.tsx) goes through
// `deleteStageData` in stage-storage. Mock its module dependencies and run the
// REAL function to prove it cascades into the runtime layer.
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
vi.mock('@/lib/quiz/persistence', () => ({
  clearAllForScene,
}));
vi.mock('@/lib/utils/chat-storage-lock', () => ({
  withRuntimeStorageExclusiveLockUntilSettled: vi.fn(
    async (work: (releaseCaller: (value: unknown) => void) => Promise<unknown>) => work(() => {}),
  ),
}));

import { deleteStageData } from '@/lib/utils/stage-storage';
import { beginStageRuntimeDeletionSafely } from '@/lib/runtime/store';
import { withRuntimeStorageExclusiveLockUntilSettled } from '@/lib/utils/chat-storage-lock';

describe('deleteStageData runtime cascade', () => {
  it('cascades into the runtime store with the deleted stageId', async () => {
    await deleteStageData('stage-7');
    expect(vi.mocked(beginStageRuntimeDeletionSafely)).toHaveBeenCalledExactlyOnceWith('stage-7');
    expect(vi.mocked(withRuntimeStorageExclusiveLockUntilSettled)).toHaveBeenCalledOnce();
    expect(deleteDocument).toHaveBeenCalledExactlyOnceWith('stage-7');
    expect(forgetPosition).toHaveBeenCalledExactlyOnceWith('stage-7');
    expect(clearAllForScene).toHaveBeenCalledExactlyOnceWith('stage-7', 'new-scene');
  });
});
