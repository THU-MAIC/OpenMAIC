/**
 * The write-back funnel: one rewrite, applied to whatever the course holds now
 * and saved the way every edit of a course is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runtime: null as unknown,
  stageState: vi.fn(),
  stageSetState: vi.fn(),
  markDirty: vi.fn(),
  flush: vi.fn(),
}));

vi.mock('@/lib/document-store/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-store/store')>()),
  getDocumentStore: () => mocks.runtime,
}));

vi.mock('@/lib/store/stage', () => ({
  useStageStore: { getState: mocks.stageState, setState: mocks.stageSetState },
  markStagePersistenceDirty: mocks.markDirty,
  flushStageSave: mocks.flush,
}));

import {
  MediaReferenceWriteBackError,
  persistGeneratedMediaReference,
} from '@/lib/media/persist-media-reference';
import { clearPendingMediaAllocations } from '@/lib/media/pending-media-allocations';
import type { Scene, Stage } from '@/lib/types/stage';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';

const stageId = 'stage-1';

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
        elements: [{ type: 'image', id: 'image-1', left: 0, top: 0, width: 10, height: 10, src }],
      },
    },
  } as unknown as Scene;
}

function imageSrcOf(scene: Scene): string {
  return (scene as unknown as { content: { canvas: { elements: Array<{ src: string }> } } }).content
    .canvas.elements[0].src;
}

const IMAGE_ON_WHITEBOARD = {
  id: 'wb-1',
  elements: [{ type: 'image', id: 'i', left: 0, top: 0, width: 10, height: 10, src: 'gen_img_wb' }],
};

describe('generated media reference write-back', () => {
  let runtime: FakeCourseRuntime;
  /** What the server holds; the course is not on screen unless a test says so. */
  const serve = (scenes: Scene[], whiteboard: unknown[] = []) =>
    runtime.seed({ id: stageId, name: 'Course', whiteboard } as unknown as Stage, scenes);
  const storedSrc = (id: string) => imageSrcOf(runtime.scene(stageId, id)!);
  const write = () =>
    persistGeneratedMediaReference({ stageId, placeholderRef: 'gen_img_1', assetId: 'ast_new' });
  const showing = (...scenes: Scene[]) =>
    mocks.stageState.mockReturnValue({ stage: { id: stageId }, scenes });

  beforeEach(() => {
    clearPendingMediaAllocations();
    runtime = new FakeCourseRuntime();
    mocks.runtime = runtime;
    vi.stubGlobal('fetch', runtime.fetch);
    mocks.stageSetState.mockReset();
    mocks.markDirty.mockReset();
    mocks.flush.mockReset().mockResolvedValue(undefined);
    mocks.stageState.mockReset().mockReturnValue({ stage: null, scenes: [] });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('rewrites the scene the server holds now and saves only that scene', async () => {
    serve([sceneWithImage(1, 'gen_img_1'), sceneWithImage(2, 'ast_other')]);
    await expect(write()).resolves.toBe('written');
    expect(runtime.edits).toHaveLength(1);
    expect(Object.keys(runtime.edits[0]!)).toEqual(['scenes']);
    expect(runtime.edits[0]!.scenes!.map(({ id }) => id)).toEqual(['scene-1']);
    expect(storedSrc('scene-1')).toBe('ast_new');
  });

  it('saves the stage when only its whiteboard carried the placeholder', async () => {
    serve([], [IMAGE_ON_WHITEBOARD]);
    await expect(
      persistGeneratedMediaReference({ stageId, placeholderRef: 'gen_img_wb', assetId: 'ast_wb' }),
    ).resolves.toBe('written');
    expect(runtime.edits).toHaveLength(1);
    expect(Object.keys(runtime.edits[0]!)).toEqual(['stage']);
    expect(JSON.stringify(runtime.stage(stageId))).toContain('ast_wb');
  });

  it('keeps what someone else changes on the page meanwhile', async () => {
    serve([sceneWithImage(1, 'gen_img_1')]);
    let changed = false;
    runtime.before = ({ kind }) => {
      if (kind !== 'edit' || changed) return;
      changed = true;
      runtime.putScene(stageId, { ...sceneWithImage(1, 'gen_img_1'), title: 'Renamed' } as Scene);
    };
    await expect(write()).resolves.toBe('written');
    expect(storedSrc('scene-1')).toBe('ast_new');
    expect(runtime.scene(stageId, 'scene-1')!.title).toBe('Renamed');
  });

  it('retains the allocation when a write fails, because a failure proves nothing', async () => {
    serve([sceneWithImage(1, 'gen_img_1')]);
    // A request whose answer was lost fails here while the server applied it.
    // Deleting the asset would break the scene that now names it.
    runtime.before = ({ kind }) => {
      if (kind === 'edit') throw new TypeError('Failed to fetch');
    };
    const failure = await write().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MediaReferenceWriteBackError);
    expect((failure as MediaReferenceWriteBackError).allocationRetained).toBe(true);
    expect(mocks.stageSetState).not.toHaveBeenCalled();
  });

  it('permits reclamation only when no write was ever issued', async () => {
    mocks.runtime = { loadDocument: vi.fn().mockRejectedValue(new Error('offline')) };
    const failure = await write().catch((error: unknown) => error);
    expect((failure as MediaReferenceWriteBackError).allocationRetained).toBe(false);
  });

  it('brings the live store up to the address before it reports a failed save', async () => {
    showing(sceneWithImage(1, 'gen_img_1'));
    mocks.flush.mockRejectedValue(new Error('save rejected'));
    const failure = await write().catch((error: unknown) => error);
    expect((failure as Error).message).toBe('save rejected');
    expect((failure as MediaReferenceWriteBackError).allocationRetained).toBe(true);

    // The edit stays queued: the next save writes the address.
    const next = mocks.stageSetState.mock.calls[0]![0] as { scenes: Scene[] };
    expect(imageSrcOf(next.scenes[0]!)).toBe('ast_new');
    expect(mocks.markDirty).toHaveBeenCalledWith([{ kind: 'scene', sceneId: 'scene-1' }]);
  });

  it('reports unmatched when no surface of the course references the placeholder', async () => {
    serve([sceneWithImage(1, 'ast_other')]);
    await expect(write()).resolves.toBe('held');
    expect(runtime.edits).toEqual([]);
    expect(mocks.stageSetState).not.toHaveBeenCalled();
    expect(mocks.markDirty).not.toHaveBeenCalled();
  });

  it('carries the rewrite into the open course and saves it as an edit of the user', async () => {
    const liveScene = sceneWithImage(1, 'gen_img_1');
    showing(liveScene);
    await expect(write()).resolves.toBe('written');

    expect(mocks.stageSetState).toHaveBeenCalledTimes(1);
    const next = mocks.stageSetState.mock.calls[0]![0] as { scenes: Scene[] };
    expect(imageSrcOf(next.scenes[0]!)).toBe('ast_new');
    // The store's own object is replaced, never mutated in place.
    expect(next.scenes[0]).not.toBe(liveScene);
    expect(imageSrcOf(liveScene)).toBe('gen_img_1');
    // Dirty, so an autosave round that captured the placeholder is followed by
    // a corrective one. Marked after the state update, or the corrective round
    // would capture the old scene again.
    expect(mocks.markDirty).toHaveBeenCalledWith([{ kind: 'scene', sceneId: 'scene-1' }]);
    expect(mocks.markDirty.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.stageSetState.mock.invocationCallOrder[0]!,
    );
    expect(mocks.flush.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.markDirty.mock.invocationCallOrder[0]!,
    );
  });

  it('leaves a different open course alone', async () => {
    serve([]);
    mocks.stageState.mockReturnValue({
      stage: { id: 'another-stage' },
      scenes: [sceneWithImage(1, 'gen_img_1')],
    });
    await expect(write()).resolves.toBe('held');
    expect(mocks.stageSetState).not.toHaveBeenCalled();
  });
});
