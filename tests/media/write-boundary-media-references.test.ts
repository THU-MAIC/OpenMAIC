/**
 * Every route into durable storage carries content captured at some earlier
 * moment: a queued autosave's snapshot, an editor-history entry replayed by an
 * undo, the departing save a course switch flushes. Any of them can still hold
 * a generation placeholder this session has already allocated for, and writing
 * it would undo a successful write-back with no corrective flush left to
 * follow. The pass that catches this lives at the write boundary, so these
 * tests drive the boundary — the real `saveStageData` / `saveStageDataIncremental`
 * — rather than each producer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({ runtime: null as unknown }));

vi.mock('@/lib/playback/position', () => ({ moveToPage: vi.fn() }));
vi.mock('@/lib/document-store/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-store/store')>()),
  getDocumentStore: () => server.runtime,
}));

import {
  clearPendingMediaAllocations,
  recordMediaAllocation,
} from '@/lib/media/pending-media-allocations';
import { persistGeneratedMediaReference } from '@/lib/media/persist-media-reference';
import { CourseSaver } from '@/lib/course-saving/course-saver';
import { resetCourseSaversForTests, setCourseSaver } from '@/lib/course-saving/savers';
import { saveStageData, saveStageDataIncremental } from '@/lib/utils/stage-storage';
import type { Scene, Stage } from '@/lib/types/stage';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';

const stageId = 'boundary-stage';
const placeholder = 'gen_img_boundary';

function sceneWithImage(src: string): Scene {
  return {
    id: 'scene-1',
    stageId,
    title: 'Scene',
    order: 1,
    type: 'slide',
    content: {
      type: 'slide',
      canvas: {
        id: 'slide-1',
        elements: [{ type: 'image', id: 'image-1', left: 0, top: 0, width: 10, height: 10, src }],
      },
    },
  } as unknown as Scene;
}

function imageSrcOf(scene: Scene): string {
  return (scene as unknown as { content: { canvas: { elements: Array<{ src: string }> } } }).content
    .canvas.elements[0].src;
}

const course = (id: string): Stage => ({ id, name: 'Course', createdAt: 0, updatedAt: 0 });

function snapshot(scenes: Scene[], id = stageId) {
  return {
    stage: course(id),
    scenes,
    currentSceneId: 'scene-1',
    chats: [],
    chatSnapshot: { sessions: [], restoreMarker: undefined },
  } as never;
}

let runtime: FakeCourseRuntime;
/** The address the page names on the server. */
const storedSrc = (id = stageId) => imageSrcOf(runtime.scene(id, 'scene-1')!);

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, String(value)),
  } as Storage;
}

describe('the persistence write boundary rewrites stale placeholders', () => {
  beforeEach(() => {
    // The aggregate save writes the device-local current-scene key on its way
    // out; the boundary pass runs long before that.
    vi.stubGlobal('localStorage', memoryStorage());
    clearPendingMediaAllocations();
    resetCourseSaversForTests();
    runtime = new FakeCourseRuntime();
    runtime.seed(course(stageId), [sceneWithImage('')]);
    server.runtime = runtime;
    vi.stubGlobal('fetch', runtime.fetch);
    recordMediaAllocation({ stageId, placeholderRef: placeholder, assetId: 'ast_boundary' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rewrites a queued snapshot captured before the write-back landed', async () => {
    // The aggregate save path: the snapshot predates the rewrite entirely.
    await saveStageData(stageId, snapshot([sceneWithImage(placeholder)]), 0);

    expect(storedSrc()).toBe('ast_boundary');
  });

  it('rewrites an editor-history commit that carries the placeholder back', async () => {
    // The incremental path a scene edit takes: whatever content the history
    // replayed, the placeholder cannot reach the document.
    await saveStageDataIncremental(
      stageId,
      [{ kind: 'scene', sceneId: 'scene-1' }],
      snapshot([sceneWithImage(placeholder)]),
      0,
    );

    expect(storedSrc()).toBe('ast_boundary');
  });

  it('never mutates the snapshot it was handed', async () => {
    const scene = sceneWithImage(placeholder);

    await saveStageData(stageId, snapshot([scene]), 0);

    // The store's own object is never mutated on the way to storage.
    expect(imageSrcOf(scene)).toBe(placeholder);
  });

  it('writes an unrelated placeholder through untouched', async () => {
    await saveStageData(stageId, snapshot([sceneWithImage('gen_img_other')]), 0);

    expect(storedSrc()).toBe('gen_img_other');
  });

  it("does not apply one course's allocations to another", async () => {
    runtime.seed(course('another-stage'), [sceneWithImage('')]);
    await saveStageData(
      'another-stage',
      snapshot([sceneWithImage(placeholder)], 'another-stage'),
      0,
    );

    expect(storedSrc('another-stage')).toBe(placeholder);
  });

  // The window the record must already be visible in: a save queued while the
  // write-back's round trip is still open. It captured the placeholder, and if
  // the course has been left there is no corrective flush to follow it.
  it('reconciles a save that was queued while the write-back was in flight', async () => {
    clearPendingMediaAllocations();
    runtime.seed(course(stageId), [sceneWithImage(placeholder)]);
    let queuedSave: Promise<unknown> | undefined;
    // The save starts while the write-back's edit is still on the wire. It is
    // captured with the placeholder, exactly as a departing-course flush would be.
    runtime.before = ({ kind }) => {
      if (kind !== 'edit' || queuedSave) return;
      queuedSave = saveStageData(stageId, snapshot([sceneWithImage(placeholder)]), 0);
    };
    await persistGeneratedMediaReference({
      stageId,
      placeholderRef: placeholder,
      assetId: 'ast_boundary',
    });
    expect(queuedSave).toBeDefined();
    await queuedSave;

    // The queued save reconciled against a record that already existed, so the
    // reference it wrote is the allocated id and not the placeholder it held.
    expect(storedSrc()).toBe('ast_boundary');
  });

  // The other half of the same guarantee: WHEN the reconciliation runs. A save
  // that waits for the server captured its snapshot before the write-back
  // recorded anything, so the allocations are applied when its edit is built.
  it.each([
    ['aggregate', (data: never) => saveStageData(stageId, data, 0)],
    [
      'incremental',
      (data: never) =>
        saveStageDataIncremental(stageId, [{ kind: 'scene', sceneId: 'scene-1' }], data, 0),
    ],
  ])('reconciles when the edit is sent, not before (%s save)', async (_name, save) => {
    clearPendingMediaAllocations();
    // The allocation appears while the save waits for the one before it.
    const saver = new CourseSaver(stageId, { stage: course(stageId), scenes: [] });
    setCourseSaver(saver);
    runtime.before = () => {
      recordMediaAllocation({ stageId, placeholderRef: placeholder, assetId: 'ast_late' });
    };
    const earlier = saver.save(
      () => ({ stage: { ...course(stageId), style: 'plain' }, scenes: [] }),
      { pages: new Set(), structure: false, stage: true, outline: false },
      () => false,
    );
    await save(snapshot([sceneWithImage(placeholder)]) as never);
    await earlier;

    expect(storedSrc()).toBe('ast_late');
  });
});
