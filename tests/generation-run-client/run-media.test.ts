import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/device-storage/database', () => ({
  mediaFileKey: (stageId: string, ref: string) => `${stageId}:${ref}`,
  db: {
    mediaFiles: {
      put: async () => {},
      delete: async () => {},
      get: async () => undefined,
      where: () => ({ equals: () => ({ toArray: async () => [] }) }),
    },
  },
}));

import {
  applyRunMedia,
  mediaTaskOfRun,
  registerRunMediaRetry,
} from '@/lib/generation-run-client/run-media';
import { noteStageGenerationOwnership } from '@/lib/classroom/generation-permission';
import { resolveMediaRef } from '@/lib/media/resolve-media-ref';
import { retryMediaTask } from '@/lib/media/media-orchestrator';
import { allocatedMediaReference } from '@/lib/media/pending-media-allocations';
import { useMediaGenerationStore } from '@/lib/store/media-generation';

const stageId = 'stage-run-media';
const OFF = { image: false, video: false };
const ON = { image: true, video: true };

beforeEach(() => useMediaGenerationStore.setState({ tasks: {} }));
afterEach(() => useMediaGenerationStore.setState({ tasks: {} }));

describe('a run’s media in the classroom', () => {
  it('renders each run state the way the classroom renders its own tasks', () => {
    const at = (state: Parameters<typeof mediaTaskOfRun>[2], slots = OFF) =>
      resolveMediaRef('gen_img_1', mediaTaskOfRun(stageId, 'gen_img_1', state, undefined, slots));
    expect(at({ mediaType: 'image', status: 'pending', seq: 1 })).toEqual({ kind: 'pending' });
    expect(at({ mediaType: 'image', status: 'generating', seq: 1 })).toEqual({ kind: 'pending' });
    expect(at({ mediaType: 'image', status: 'disabled', seq: 1 })).toEqual({ kind: 'disabled' });
    expect(at({ mediaType: 'image', status: 'failed', message: 'x', seq: 1 })).toEqual({
      kind: 'failed',
      retryable: true,
    });
    expect(
      at({
        mediaType: 'image',
        status: 'failed',
        errorCode: 'CONTENT_SENSITIVE',
        message: 'x',
        seq: 1,
      }),
    ).toEqual({ kind: 'failed', retryable: false });
    // Done names the allocated asset, which the renderers lease.
    expect(
      mediaTaskOfRun(
        stageId,
        'gen_img_1',
        { mediaType: 'image', status: 'done', assetId: 'asset-1', seq: 1 },
        undefined,
        OFF,
      ),
    ).toMatchObject({ status: 'done', objectUrl: 'asset-1' });
    // A failure Retry cannot change (the element was removed) offers no Retry.
    expect(
      at({
        mediaType: 'image',
        status: 'failed',
        errorCode: 'MEDIA_ELEMENT_REMOVED',
        message: 'x',
        retryable: false,
        seq: 1,
      }),
    ).toEqual({ kind: 'failed', retryable: false });
    // A skipped item offers the run's Retry once its slot resolves.
    expect(at({ mediaType: 'image', status: 'disabled', seq: 1 }, ON)).toEqual({
      kind: 'failed',
      retryable: true,
    });
  });

  it('records what the run placed, so a save of a scene still holding the placeholder writes the asset', () => {
    applyRunMedia(
      stageId,
      { gen_img_9: { mediaType: 'image', status: 'done', assetId: 'asset-9', seq: 4 } },
      OFF,
    );
    expect(allocatedMediaReference(stageId, 'gen_img_9')).toMatchObject({ assetId: 'asset-9' });
  });

  it('mirrors the run into the media store', () => {
    applyRunMedia(
      stageId,
      {
        gen_img_1: { mediaType: 'image', status: 'generating', seq: 1 },
        gen_vid_1: { mediaType: 'video', status: 'failed', message: 'timeout', seq: 2 },
      },
      OFF,
    );
    const tasks = useMediaGenerationStore.getState().tasks;
    expect(tasks.gen_img_1).toMatchObject({ status: 'generating', stageId, type: 'image' });
    expect(tasks.gen_vid_1).toMatchObject({ status: 'failed', error: 'timeout', type: 'video' });
  });

  it('sends Retry to the run, not to a provider', async () => {
    noteStageGenerationOwnership(stageId, 'owner');
    const retry = vi.fn(async () => {});
    const unregister = registerRunMediaRetry(stageId, retry);
    applyRunMedia(
      stageId,
      {
        gen_img_1: { mediaType: 'image', status: 'failed', message: 'x', seq: 1 },
      },
      OFF,
    );
    await retryMediaTask('gen_img_1');
    expect(retry).toHaveBeenCalledWith('gen_img_1');
    expect(useMediaGenerationStore.getState().tasks.gen_img_1?.status).toBe('pending');

    // A refused command puts the failure back.
    retry.mockRejectedValueOnce(new Error('conflict'));
    applyRunMedia(
      stageId,
      {
        gen_img_1: { mediaType: 'image', status: 'failed', message: 'x', seq: 3 },
      },
      OFF,
    );
    await retryMediaTask('gen_img_1');
    expect(useMediaGenerationStore.getState().tasks.gen_img_1?.status).toBe('failed');

    // A failure Retry cannot change is not retried.
    retry.mockClear();
    applyRunMedia(
      stageId,
      {
        gen_img_2: { mediaType: 'image', status: 'failed', errorCode: 'CONTENT_SENSITIVE', seq: 4 },
      },
      OFF,
    );
    await retryMediaTask('gen_img_2');
    expect(retry).not.toHaveBeenCalled();
    unregister();
  });
});
