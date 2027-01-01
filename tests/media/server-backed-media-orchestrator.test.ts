/**
 * Media Retry in the classroom: media this browser still holds is uploaded,
 * anything else is handed to the server.
 *
 * A durable, shared document may only ever name bytes that were already
 * stored, so the order of an upload is fixed: pool, then the document, then
 * the task. These tests pin each hinge of that order, including the failure
 * modes, where the placeholder must survive and the bytes must not be lost or
 * generated again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  mediaPut: vi.fn(),
  putAsset: vi.fn(),
  persistReference: vi.fn(),
  stageState: vi.fn(),
  pendingAllocation: vi.fn(),
  forgetAllocation: vi.fn(),
  takeAllocations: vi.fn(),
  generate: vi.fn(),
}));

vi.mock('@/lib/store/stage', () => ({
  useStageStore: { getState: mocks.stageState },
}));

vi.mock('@/lib/device-storage/database', () => ({
  mediaFileKey: (stageId: string, ref: string) => `${stageId}:${ref}`,
  db: {
    mediaFiles: {
      put: mocks.mediaPut,
      delete: async (id: string) => void mocks.rows.delete(id),
      get: async (id: string) => mocks.rows.get(id),
      where: (index: string) => ({
        equals: (value: unknown) => ({
          toArray: async () => [...mocks.rows.values()].filter((row) => row[index] === value),
        }),
      }),
    },
  },
}));

/** The pool is doubled at the store rather than at `putAsset`, so the real wrapper runs. */
vi.mock('@/lib/media/asset-pool-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/media/asset-pool-config')>();
  return {
    ...actual,
    resolveConfiguredAssetPoolStore: () =>
      ({
        put: mocks.putAsset,
      }) as unknown as import('@/lib/media/asset-pool-config').AssetPoolStore,
  };
});

vi.mock('@/lib/media/persist-media-reference', async () => {
  const actual = await vi.importActual<typeof import('@/lib/media/persist-media-reference')>(
    '@/lib/media/persist-media-reference',
  );
  return {
    ...actual,
    persistGeneratedMediaReference: mocks.persistReference,
  };
});

vi.mock('@/lib/media/pending-media-allocations', () => ({
  pendingMediaAllocation: mocks.pendingAllocation,
  forgetMediaAllocation: mocks.forgetAllocation,
  takePendingMediaAllocations: mocks.takeAllocations,
}));

import { retryMediaTask } from '@/lib/media/media-orchestrator';
import { offerOutstandingMediaRetries } from '@/lib/classroom/load-classroom';
import {
  noteStageGenerationOwnership,
  resetGenerationPermissionsForTests,
} from '@/lib/classroom/generation-permission';
import { RunApiError } from '@/lib/generation-run-client/api';
import { registerRunMediaRetry } from '@/lib/generation-run-client/run-media';
import { isRetryableMediaFailure } from '@/lib/media/media-failure';
import { MediaReferenceWriteBackError } from '@/lib/media/persist-media-reference';
import { useMediaGenerationStore, type MediaTask } from '@/lib/store/media-generation';
import type { Scene } from '@/lib/types/stage';

const stageId = 'server-stage';
const imageRef = 'gen_img_server';
const videoRef = 'gen_vid_server';
const rowKey = `${stageId}:${imageRef}`;

function sceneWithImage(order: number, src: string): Scene {
  return {
    id: `scene-${order}`,
    stageId,
    title: 'Scene',
    order,
    type: 'slide',
    content: {
      type: 'slide',
      canvas: {
        id: `slide-${order}`,
        elements: [
          {
            type: 'image',
            id: 'image-1',
            left: 0,
            top: 0,
            width: 100,
            height: 100,
            src,
            fixedRatio: false,
          },
        ],
      },
    },
  } as unknown as Scene;
}

/** The failed, retryable task a Retry acts on. */
function failTask(patch: Partial<MediaTask> = {}): void {
  const task: MediaTask = {
    elementId: imageRef,
    type: 'image',
    status: 'failed',
    prompt: 'A diagram',
    params: {},
    retryCount: 0,
    stageId,
    error: 'The document write failed',
    ...patch,
  };
  useMediaGenerationStore.setState({ tasks: { [task.elementId]: task } });
}

/** A row of this browser's media table; by default the image, under its placeholder. */
function keep(bytes: string, patch: Record<string, unknown> = {}): void {
  const blob = new Blob([bytes], { type: 'image/png' });
  const row = {
    id: rowKey,
    stageId,
    type: 'image',
    blob,
    mimeType: 'image/png',
    size: blob.size,
    prompt: 'A diagram',
    params: '{}',
    createdAt: 0,
    ...patch,
  };
  mocks.rows.set(row.id, row);
}

const keptText = () => (mocks.rows.get(rowKey)?.blob as Blob).text();
const uploadedText = () => (mocks.putAsset.mock.calls[0]![0] as Blob).text();
const task = (key = imageRef) => useMediaGenerationStore.getState().tasks[key];

const quotaRefusal = () =>
  Object.assign(new Error('asset quota exceeded for this principal'), {
    status: 507,
    code: 'ASSET_QUOTA_EXCEEDED',
  });

let unregister = () => {};

beforeEach(() => {
  mocks.rows.clear();
  mocks.mediaPut
    .mockReset()
    .mockImplementation(
      async (row: Record<string, unknown>) => void mocks.rows.set(row.id as string, row),
    );
  mocks.putAsset.mockReset().mockResolvedValue('ast_stored');
  mocks.persistReference.mockReset().mockResolvedValue('written');
  mocks.pendingAllocation.mockReset().mockReturnValue(undefined);
  mocks.forgetAllocation.mockReset();
  mocks.takeAllocations.mockReset().mockReturnValue([]);
  mocks.stageState.mockReset().mockReturnValue({
    stage: { id: stageId },
    scenes: [sceneWithImage(1, imageRef)],
    generationComplete: false,
  });
  mocks.generate.mockReset().mockResolvedValue(undefined);
  unregister = registerRunMediaRetry(stageId, mocks.generate);
  noteStageGenerationOwnership(stageId, 'owner');
  failTask();
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => 'blob:server-1'),
    revokeObjectURL: vi.fn(),
  });
  // Nothing here may reach a provider, or any server route, from the browser.
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unexpected fetch')));
});

afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  unregister();
  resetGenerationPermissionsForTests();
  vi.unstubAllGlobals();
});

describe('Retry of media this browser does not hold', () => {
  it('asks the server and leaves the element pending for its run', async () => {
    await retryMediaTask(imageRef);

    expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(imageRef);
    expect(mocks.putAsset).not.toHaveBeenCalled();
    expect(task()?.status).toBe('pending');
  });

  it.each([
    ['a recorded failure', { error: 'refused', errorCode: 'ASSET_QUOTA_EXCEEDED' }],
    ['a row that records only a hosted URL', { ossKey: 'https://cdn/x.png' }],
  ])('treats %s as nothing held, and drops it once the run took over', async (_name, patch) => {
    keep('', patch);

    await retryMediaTask(imageRef);

    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(mocks.rows.has(rowKey)).toBe(false);
  });

  it('puts the failure back with the reason when the server refuses, still offering Retry', async () => {
    keep('', { error: 'refused' });
    mocks.generate.mockRejectedValue(
      new RunApiError(429, 'ACTIVE_RUN_LIMIT', 'Too many', 'generation.mediaGenerationFailed'),
    );

    await retryMediaTask(imageRef);

    expect(task()).toMatchObject({ status: 'failed', errorCode: 'ACTIVE_RUN_LIMIT' });
    expect(isRetryableMediaFailure(task()!)).toBe(true);
    expect(mocks.rows.has(rowKey)).toBe(true);
  });

  it('leaves the element as it is while no classroom follows its course', async () => {
    unregister();
    await retryMediaTask(imageRef);
    expect(task()).toMatchObject({ status: 'failed', error: 'The document write failed' });
  });

  it('refuses a content refusal, which no Retry can change', async () => {
    failTask({ errorCode: 'CONTENT_SENSITIVE' });
    await retryMediaTask(imageRef);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(task()?.status).toBe('failed');
  });

  // A course generated in the browser before 1.2.0 whose media pass never
  // reached an element: no record, no cached bytes. Reopening it offers Retry,
  // and nothing is generated until the author clicks it.
  it('offers Retry for media a pre-run course never generated', async () => {
    useMediaGenerationStore.setState({ tasks: {} });
    mocks.stageState.mockReturnValue({
      stage: { id: stageId },
      scenes: [sceneWithImage(1, imageRef)],
      outlines: [
        {
          id: 'outline-1',
          type: 'slide',
          title: 'Scene',
          description: 'Scene',
          keyPoints: ['media'],
          order: 1,
          mediaGenerations: [{ type: 'image', prompt: 'A diagram', elementId: imageRef }],
        },
      ],
      outlineProducer: null,
      generationComplete: true,
    });

    offerOutstandingMediaRetries(stageId);

    expect(task()).toMatchObject({ status: 'failed', prompt: 'A diagram', stageId });
    expect(mocks.generate).not.toHaveBeenCalled();
    await retryMediaTask(imageRef);
    expect(mocks.generate).toHaveBeenCalledExactlyOnceWith(imageRef);
  });
});

describe('Retry of media only this browser holds', () => {
  afterEach(() => {
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it('stores the bytes, then the reference, then finishes the task', async () => {
    keep('kept-bytes', { error: 'full', errorCode: 'ASSET_QUOTA_EXCEEDED' });

    await retryMediaTask(imageRef);

    await expect(uploadedText()).resolves.toBe('kept-bytes');
    expect(mocks.putAsset.mock.calls[0]![1]).toEqual({ contentType: 'image/png' });
    expect(mocks.persistReference).toHaveBeenCalledWith(
      expect.objectContaining({ stageId, placeholderRef: imageRef, assetId: 'ast_stored' }),
    );
    // The document holds the allocated id, so the task is re-keyed to it while
    // keeping the placeholder as the address the document used to carry.
    expect(Object.keys(useMediaGenerationStore.getState().tasks)).toEqual(['ast_stored']);
    expect(task('ast_stored')).toMatchObject({
      status: 'done',
      placeholderRef: imageRef,
      objectUrl: 'blob:server-1',
    });
    // Cached under the allocated id; the row under the placeholder was a copy
    // of last resort and carries a failure that no longer holds.
    expect([...mocks.rows.keys()]).toEqual([`${stageId}:ast_stored`]);
    expect(mocks.rows.get(`${stageId}:ast_stored`)?.placeholderRef).toBe(imageRef);
  });

  it('survives a failure of the local cache', async () => {
    keep('kept-bytes');
    mocks.mediaPut.mockRejectedValue(new Error('quota exceeded'));
    await retryMediaTask(imageRef);
    expect(task('ast_stored')?.status).toBe('done');
  });

  // A document that carries the placeholder again (a rollback, a restored
  // backup) adopts what was cached under the allocated id.
  it('uploads bytes cached under an allocated id, the newest first', async () => {
    const cached = { placeholderRef: imageRef };
    keep('older', { ...cached, id: `${stageId}:ast_1`, createdAt: 1 });
    keep('newer', { ...cached, id: `${stageId}:ast_2`, createdAt: 2 });
    keep('other element', { placeholderRef: 'gen_img_x', id: `${stageId}:ast_3`, createdAt: 3 });
    keep('other course', { ...cached, id: 'b:ast_4', stageId: 'b', createdAt: 4 });

    await retryMediaTask(imageRef);

    await expect(uploadedText()).resolves.toBe('newer');
  });

  it('records a specific media type rather than a generic one', async () => {
    keep('', { blob: new Blob(['bytes'], { type: 'application/octet-stream' }) });
    await retryMediaTask(imageRef);
    expect(mocks.putAsset.mock.calls[0]![1]).toEqual({ contentType: 'image/png' });
  });

  it('keeps a stored video when only its poster fails to store', async () => {
    failTask({ elementId: videoRef, type: 'video' });
    keep('', {
      id: `${stageId}:${videoRef}`,
      type: 'video',
      blob: new Blob(['video'], { type: 'video/mp4' }),
      poster: new Blob(['poster'], { type: 'image/jpeg' }),
    });
    mocks.putAsset.mockImplementation(async (blob: Blob) => {
      if ((await blob.text()) === 'poster') throw new Error('poster store unavailable');
      return 'ast_video';
    });

    await retryMediaTask(videoRef);

    expect(mocks.persistReference).toHaveBeenCalledWith(
      expect.objectContaining({ stageId, placeholderRef: videoRef, assetId: 'ast_video' }),
    );
    expect(task('ast_video')?.status).toBe('done');
  });

  it('keeps the bytes and the reason when the store is full', async () => {
    keep('kept-bytes');
    mocks.putAsset.mockRejectedValue(quotaRefusal());

    await retryMediaTask(imageRef);

    expect(mocks.persistReference).not.toHaveBeenCalled();
    expect(task()).toMatchObject({ status: 'failed', errorCode: 'ASSET_QUOTA_EXCEEDED' });
    expect(isRetryableMediaFailure(task()!)).toBe(true);
    expect(mocks.rows.get(rowKey)).toMatchObject({
      errorCode: 'ASSET_QUOTA_EXCEEDED',
      placeholderRef: imageRef,
      size: 'kept-bytes'.length,
    });
    await expect(keptText()).resolves.toBe('kept-bytes');
  });

  // Neither an unrelated failure in between nor the lost code may be what
  // finally throws the bytes away.
  it('uploads the same bytes on the next Retry, whatever failed before', async () => {
    keep('kept-bytes', { error: 'full', errorCode: 'ASSET_QUOTA_EXCEEDED' });
    mocks.putAsset.mockRejectedValueOnce(
      Object.assign(new Error('asset registry put failed'), { status: 500 }),
    );
    await retryMediaTask(imageRef);
    expect(task()).toMatchObject({ status: 'failed', error: 'asset registry put failed' });
    expect(task()?.errorCode).toBeUndefined();
    // This attempt's failure is what a reload reads, around the same bytes.
    expect(mocks.rows.get(rowKey)?.error).toBe('asset registry put failed');
    expect(mocks.rows.get(rowKey)?.errorCode).toBeUndefined();

    mocks.putAsset.mockClear();
    await retryMediaTask(imageRef);
    await expect(uploadedText()).resolves.toBe('kept-bytes');
    expect(task('ast_stored')?.status).toBe('done');
  });

  it('does not remove the only copy before an attempt whose failure cannot be recorded', async () => {
    keep('kept-bytes');
    mocks.putAsset.mockRejectedValue(new Error('asset registry put failed'));
    mocks.mediaPut.mockRejectedValue(new Error('local media cache write failed'));
    await retryMediaTask(imageRef);
    await expect(keptText()).resolves.toBe('kept-bytes');
  });

  // Leaving the course clears the task table: "no failed task" is then no
  // evidence that the upload worked.
  it('keeps the bytes when a course switch clears the task table', async () => {
    keep('kept-bytes');
    mocks.putAsset.mockImplementation(async () => {
      useMediaGenerationStore.setState({ tasks: {} });
      throw quotaRefusal();
    });
    await retryMediaTask(imageRef);
    await expect(keptText()).resolves.toBe('kept-bytes');
  });

  // A browser may not delete from the asset pool; an entry nothing references
  // waits for server-side reclamation. But the RECORD of it must go, or a later
  // save would stamp an id the document has no reason to trust.
  it('forgets an allocation nothing can hold and leaves the element retryable', async () => {
    keep('kept-bytes');
    mocks.persistReference.mockRejectedValue(
      new MediaReferenceWriteBackError(new Error('document write rejected'), false),
    );
    await retryMediaTask(imageRef);
    expect(mocks.forgetAllocation).toHaveBeenCalledWith(stageId, imageRef);
    expect(task()).toMatchObject({ status: 'failed', error: 'document write rejected' });
  });

  it('keeps an allocation the funnel says it retained', async () => {
    keep('kept-bytes');
    mocks.persistReference.mockRejectedValue(
      new MediaReferenceWriteBackError(new Error('stage write rejected'), true),
    );
    await retryMediaTask(imageRef);
    expect(mocks.forgetAllocation).not.toHaveBeenCalled();
  });

  it('leaves a held allocation keyed by the placeholder the document still carries', async () => {
    keep('kept-bytes');
    mocks.persistReference.mockResolvedValue('held');
    await retryMediaTask(imageRef);
    expect(Object.keys(useMediaGenerationStore.getState().tasks)).toEqual([imageRef]);
    expect(task()?.status).toBe('done');
  });
});

// Bytes reached the pool and the write-back did not reach the document, in a
// way that kept the allocation: generating again would pay a second time.
describe('Retry of a parked write-back', () => {
  const parked = {
    stageId,
    placeholderRef: imageRef,
    assetId: 'ast_parked',
    objectUrl: 'blob:parked',
  };

  beforeEach(() => mocks.pendingAllocation.mockReturnValue(parked));
  afterEach(() => {
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.putAsset).not.toHaveBeenCalled();
  });

  it('writes the reference and drains the allocation', async () => {
    await retryMediaTask(imageRef);
    expect(mocks.persistReference).toHaveBeenCalledWith(parked);
    expect(mocks.takeAllocations).toHaveBeenCalledWith(stageId, [imageRef]);
    expect(task('ast_parked')?.status).toBe('done');
  });

  it('keeps it parked when its slide still does not exist', async () => {
    mocks.persistReference.mockResolvedValue('held');
    await retryMediaTask(imageRef);
    expect(mocks.takeAllocations).not.toHaveBeenCalled();
    expect(task()?.status).toBe('done');
  });

  it('stays retryable when the write-back fails again', async () => {
    mocks.persistReference.mockRejectedValue(
      new MediaReferenceWriteBackError(new Error('500'), true),
    );
    await retryMediaTask(imageRef);
    expect(task()?.status).toBe('failed');
    expect(isRetryableMediaFailure(task()!)).toBe(true);
  });
});
