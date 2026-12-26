import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The edit the stage store sends while the page unloads: one keepalive request
 * started at once, or none and a warning that leaving loses the change.
 */
const { moveToPage, server } = vi.hoisted(() => ({
  moveToPage: vi.fn().mockResolvedValue(undefined),
  server: { loadDocument: async (_id: string): Promise<unknown> => null },
}));

vi.mock('@/lib/document-store', () => ({
  accessDocument: async (id: string) => ({
    document: await server.loadDocument(id),
    readOnlyLegacy: false,
  }),
  getDocumentStore: () => server,
}));
vi.mock('@/lib/playback/position', () => ({
  loadPosition: vi.fn().mockResolvedValue(null),
  moveToPage,
}));
vi.mock('@/lib/pbl/v2/runtime/document-persistence', () => ({
  preparePBLScenesForDocumentPersistence: async (_stageId: string, scenes: unknown[]) => scenes,
}));
vi.mock('@/lib/utils/chat-storage-lock', () => ({
  withRuntimeStorageSharedLock: (callback: () => unknown) => callback(),
  withRuntimeStorageExclusiveLockUntilSettled: (callback: () => unknown) => callback(),
}));
vi.mock('@/lib/utils/chat-storage', () => ({
  ChatStorageLockUnavailableError: class extends Error {},
  saveChatSessions: vi.fn().mockResolvedValue(undefined),
  loadChatSessions: vi.fn().mockResolvedValue([]),
  deleteChatSessions: vi.fn().mockResolvedValue(undefined),
}));

import {
  loadStageData,
  saveStageDataIncremental,
  writeStageChangesForUnload,
  type PendingChange,
  type StageStoreData,
} from '@/lib/utils/stage-storage';
import { markStageDeleted, stageDeletionEpoch } from '@/lib/utils/deleted-stages';
import { KEEPALIVE_BUDGET_BYTES } from '@/lib/course-saving/course-saver';
import { resetCourseSaversForTests } from '@/lib/course-saving/savers';
import type { Scene, Stage } from '@/lib/types/stage';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';

const stage: Stage = { id: 'stage-1', name: 'Stage', createdAt: 1, updatedAt: 1 };

function slide(id: string, text = '', order = 1): Scene {
  return {
    id,
    stageId: 'stage-1',
    type: 'slide',
    title: id,
    order,
    content: {
      type: 'slide',
      canvas: {
        id: `canvas-${id}`,
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: {
          backgroundColor: '#fff',
          themeColors: ['#000'],
          fontColor: '#000',
          fontName: 'Inter',
        },
        elements: text
          ? [
              {
                id: `text-${id}`,
                type: 'text',
                left: 0,
                top: 0,
                width: 100,
                height: 100,
                rotate: 0,
                content: text,
                defaultFontName: 'Inter',
                defaultColor: '#000',
              },
            ]
          : [],
      },
    },
  } as Scene;
}

function data(scenes: Scene[]): StageStoreData {
  return { stage, scenes, currentSceneId: scenes[0]?.id ?? null, chats: [] };
}

let runtime: FakeCourseRuntime;

async function openCourse(scenes: Scene[]): Promise<void> {
  runtime.seed(stage, scenes);
  await loadStageData('stage-1');
}

const unload = (changes: PendingChange[], held: StageStoreData) =>
  writeStageChangesForUnload('stage-1', changes, held, stageDeletionEpoch('stage-1'));

const editOf = (sceneId: string): PendingChange => ({ kind: 'scene', sceneId });

beforeEach(() => {
  runtime = new FakeCourseRuntime();
  server.loadDocument = runtime.loadDocument;
  resetCourseSaversForTests();
  vi.stubGlobal('fetch', runtime.fetch);
  moveToPage.mockReset().mockResolvedValue(undefined);
});

describe('writeStageChangesForUnload', () => {
  it('sends the changed scene and stage in one keepalive edit, started at once', async () => {
    const scenes = [slide('scene-1'), slide('scene-2', '', 2)];
    await openCourse(scenes);

    const result = unload([editOf('scene-2'), { kind: 'stage' }, { kind: 'currentScene' }], {
      ...data([scenes[0]!, slide('scene-2', 'typed', 2)]),
      stage: { ...stage, style: 'plain' },
    });

    // The request starts synchronously: an unload handler gets no later turn.
    expect(runtime.exchanges).toEqual([{ kind: 'edit', courseId: 'stage-1', keepalive: true }]);
    expect(moveToPage).toHaveBeenCalledWith('stage-1', 'scene-1');
    expect(result.losesChanges).toBe(false);
    expect(result.sent).toHaveLength(3);
    await expect(result.settled).resolves.toBe(true);
    expect(JSON.stringify(runtime.scene('stage-1', 'scene-2'))).toContain('typed');
    expect(runtime.stage('stage-1').style).toBe('plain');
  });

  it('sends a page that was added and one that was removed', async () => {
    const scenes = [slide('scene-1'), slide('scene-2', '', 2)];
    await openCourse(scenes);
    const result = unload([{ kind: 'structure' }], data([scenes[0]!, slide('scene-3', '', 3)]));
    expect(result.losesChanges).toBe(false);
    await expect(result.settled).resolves.toBe(true);
    expect(runtime.scenes('stage-1').map(({ id }) => id)).toEqual(['scene-1', 'scene-3']);
  });

  it('says that leaving loses changes of a course it has not seen on the server', () => {
    const result = unload([editOf('scene-1'), { kind: 'stage' }], data([slide('scene-1')]));
    expect(result).toMatchObject({ sent: [], losesChanges: true });
    expect(runtime.exchanges).toEqual([]);
  });

  it('leaves the chats to the regular save', async () => {
    await openCourse([slide('scene-1')]);
    const result = unload([{ kind: 'chats' }], data([slide('scene-1')]));
    expect(result).toMatchObject({ sent: [], losesChanges: false });
  });

  it('does not send a project, whose learner state must sync before the write', async () => {
    const project = (title: string) =>
      ({ ...slide('scene-pbl'), title, type: 'pbl', content: { type: 'pbl' } }) as unknown as Scene;
    await openCourse([project('before')]);
    const result = unload([editOf('scene-pbl')], data([project('after')]));
    expect(result).toMatchObject({ sent: [], losesChanges: true });
    expect(runtime.edits).toEqual([]);
  });

  it('sends nothing when the changes do not fit the keepalive budget together', async () => {
    await openCourse([slide('scene-1')]);
    const large = slide('scene-1', 'a'.repeat(KEEPALIVE_BUDGET_BYTES));
    const result = unload([editOf('scene-1')], data([large]));
    expect(result).toMatchObject({ sent: [], losesChanges: true });
    expect(runtime.edits).toEqual([]);
  });

  it('counts requests still in flight against the budget, and frees it once they settle', async () => {
    const big = (id: string, order: number, letter: string) =>
      slide(id, letter.repeat(Math.floor(KEEPALIVE_BUDGET_BYTES * 0.6)), order);
    await openCourse([]);
    let finish!: () => void;
    runtime.before = () => new Promise<void>((resolve) => (finish = resolve));

    const first = unload([{ kind: 'structure' }], data([big('scene-1', 1, 'a')]));
    expect(first.losesChanges).toBe(false);
    const second = unload([{ kind: 'structure' }], data([big('scene-2', 2, 'b')]));
    expect(second).toMatchObject({ sent: [], losesChanges: true });

    runtime.before = undefined;
    finish();
    await expect(first.settled).resolves.toBe(true);
    const third = unload(
      [{ kind: 'structure' }],
      data([big('scene-1', 1, 'a'), big('scene-2', 2, 'b')]),
    );
    expect(third.losesChanges).toBe(false);
    await expect(third.settled).resolves.toBe(true);
  });

  it('warns while a save on its way holds an older copy of the page', async () => {
    await openCourse([slide('scene-1')]);
    const held: (() => void)[] = [];
    runtime.before = () => new Promise<void>((resolve) => void held.push(resolve));
    const save = saveStageDataIncremental(
      'stage-1',
      [editOf('scene-1')],
      data([slide('scene-1', 'older')]),
      stageDeletionEpoch('stage-1'),
    );
    await vi.waitFor(() => expect(runtime.exchanges).toHaveLength(1));

    // Whichever of two that say the same arrives last, the page is as it is here.
    expect(unload([editOf('scene-1')], data([slide('scene-1', 'older')])).losesChanges).toBe(false);
    expect(unload([editOf('scene-1')], data([slide('scene-1', 'newer')])).losesChanges).toBe(true);

    runtime.before = undefined;
    held.forEach((go) => go());
    await save;
  });

  it('reports a failed request as unsettled', async () => {
    await openCourse([slide('scene-1')]);
    runtime.before = () => {
      throw new TypeError('Failed to fetch');
    };
    const result = unload([editOf('scene-1')], data([slide('scene-1', 'typed')]));
    await expect(result.settled).resolves.toBe(false);
  });

  it('writes nothing for a deleted course', async () => {
    await openCourse([slide('scene-1')]);
    const epoch = stageDeletionEpoch('stage-1');
    markStageDeleted('stage-1');
    const result = writeStageChangesForUnload(
      'stage-1',
      [editOf('scene-1')],
      data([slide('scene-1', 'typed')]),
      epoch,
    );
    expect(runtime.edits).toEqual([]);
    expect(result.sent).toEqual([]);
  });
});
