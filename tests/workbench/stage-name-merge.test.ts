// @vitest-environment jsdom

/**
 * A course renamed elsewhere while it is open here: the page takes the new name,
 * and no save of the page puts the old one back. The real stage store, save
 * scheduler, `saveStageData*` and course saver run here; only the network edges
 * (fetch, EventSource) and the locks around them are faked.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/document-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-store')>()),
}));
vi.mock('@/lib/playback/position', () => ({
  forgetPosition: vi.fn().mockResolvedValue(undefined),
  loadPosition: vi.fn().mockResolvedValue(null),
  moveToPage: vi.fn().mockResolvedValue(undefined),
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
vi.mock('@/lib/workbench/session-store', () => ({
  appendCompactedReplayEvent: vi.fn(),
  compactReplayEvents: vi.fn(),
  useWorkbenchStore: { getState: () => ({ panelOpen: true, playbackOn: false }) },
}));

import { CourseSaver } from '@/lib/course-saving/course-saver';
import { resetCourseSaversForTests, setCourseSaver } from '@/lib/course-saving/savers';
import { flushStageSave, markStagePersistenceDirty, useStageStore } from '@/lib/store/stage';
import { recordServerCourseName } from '@/lib/utils/server-course-names';
import { makeScene, type Scene, type Stage } from '@/lib/types/stage';
import { useStageFreshnessSync } from '@/lib/workbench/use-workbench-session';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';
import { announceCourse } from '../helpers/course-notifications';

const STAGE: Stage = { id: 'stage-a', name: 'Old name', createdAt: 1, updatedAt: 1 };

const scene = (id: string, order: number): Scene =>
  makeScene(
    { id, stageId: STAGE.id, title: id, order },
    {
      type: 'slide',
      canvas: {
        id: `canvas-${id}`,
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: { backgroundColor: '#fff', themeColors: ['#000'], fontColor: '#000', fontName: 'A' },
        elements: [],
      },
    },
  );

let runtime: FakeCourseRuntime;
let root: ReturnType<typeof createRoot> | null = null;
let source: MockEventSource;

class MockEventSource {
  static last: MockEventSource;
  readonly listeners = new Map<string, ((event: { data?: string }) => void)[]>();
  constructor(_url: string) {
    MockEventSource.last = this;
  }
  addEventListener(type: string, fn: (event: { data?: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener() {}
  close() {}
}

function Harness() {
  useStageFreshnessSync(STAGE.id);
  return null;
}

const shownName = () => useStageStore.getState().stage?.name;
const storedStage = () => runtime.stage(STAGE.id);

/** Someone else renames the course. */
const renameElsewhere = (name: string) => runtime.putStage(STAGE.id, { name });

/** The server announces the change, and the pass it starts runs to its end. */
async function sync() {
  const before = runtime.count('snapshot');
  await act(async () => {
    announceCourse(source, 0, STAGE.id);
    await vi.waitFor(() => expect(runtime.count('snapshot')).toBeGreaterThan(before));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

/** A stage edit of this browser, as a roster or a setting would be. */
function editStage(patch: Partial<Stage>) {
  useStageStore.setState((state) => ({ stage: { ...state.stage!, ...patch } }));
  markStagePersistenceDirty([{ kind: 'stage' }]);
}

const save = () => act(async () => flushStageSave());

beforeEach(async () => {
  resetCourseSaversForTests();
  runtime = new FakeCourseRuntime();
  vi.stubGlobal('EventSource', MockEventSource);
  vi.stubGlobal('fetch', runtime.fetch);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });

  const scenes = [scene('scene-1', 1), scene('scene-2', 2)];
  runtime.seed(STAGE, scenes);
  setCourseSaver(new CourseSaver(STAGE.id, { stage: STAGE, scenes }));
  useStageStore.setState({ stage: STAGE, scenes, currentSceneId: 'scene-1' });
  // As the load of the course does.
  recordServerCourseName(STAGE.id, STAGE.name);
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(Harness)));
  source = MockEventSource.last;
  await sync();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  useStageStore.getState().clearStore();
  useStageStore.setState({ serverManifestByStage: {} });
  vi.unstubAllGlobals();
});

describe('a course renamed elsewhere while it is open', () => {
  it('shows the new name, and a later save keeps it', async () => {
    renameElsewhere('New name');
    await sync();
    expect(shownName()).toBe('New name');
    // Taking it is not an edit: nothing is queued.
    await save();
    expect(runtime.edits).toEqual([]);
    expect(runtime.renames).toEqual([]);

    editStage({ style: 'plain' });
    await save();
    expect(storedStage()).toMatchObject({ name: 'New name', style: 'plain' });
  });

  it('is not renamed back by a save made before this page heard of it', async () => {
    editStage({ style: 'plain' });
    renameElsewhere('New name');
    await save();
    expect(storedStage()).toMatchObject({ name: 'New name', style: 'plain' });
    // The page still shows the old name, which is not an edit of its own.
    expect(shownName()).toBe('Old name');
    await sync();
    expect(shownName()).toBe('New name');
  });

  it('is not renamed back by a save of the whole course either', async () => {
    renameElsewhere('New name');
    useStageStore.getState().deleteScene('scene-2');
    await save();
    expect(storedStage()).toMatchObject({ name: 'New name' });

    renameElsewhere('Newer name');
    await act(async () => useStageStore.getState().saveToStorage());
    expect(storedStage()).toMatchObject({ name: 'Newer name' });
    expect(runtime.scenes(STAGE.id)).toHaveLength(1);
  });

  it('is not renamed back by a save of the whole course that is already under way', async () => {
    let proceed!: () => void;
    const held = new Promise<void>((resolve) => (proceed = resolve));
    runtime.before = ({ kind }) => (kind === 'edit' ? held : undefined);
    editStage({ style: 'plain' });
    useStageStore.getState().deleteScene('scene-2');
    let saved!: Promise<void>;
    await act(async () => {
      saved = flushStageSave();
      await vi.waitFor(() => expect(runtime.count('edit')).toBe(1));
    });
    renameElsewhere('New name');
    await sync();
    await act(async () => {
      proceed();
      await saved;
    });
    expect(storedStage()).toMatchObject({ name: 'New name' });
    expect(runtime.scenes(STAGE.id)).toHaveLength(1);
    // The end of the save is enough for the page to take the name: no new
    // announcement, and no wait for the clock.
    await vi.waitFor(() => expect(shownName()).toBe('New name'));
  });

  it('takes the name while other changes of this page wait to be saved, and keeps those', async () => {
    editStage({ style: 'plain' });
    useStageStore.getState().updateScene('scene-1', { title: 'typed here' });
    renameElsewhere('New name');
    await sync();
    const { stage, scenes } = useStageStore.getState();
    expect(stage).toMatchObject({ name: 'New name', style: 'plain' });
    expect(scenes[0]!.title).toBe('typed here');
    await save();
    expect(storedStage()).toMatchObject({ name: 'New name', style: 'plain' });
  });
});

describe('a course renamed on this page', () => {
  it('keeps the name until it is saved, whatever the server says meanwhile', async () => {
    editStage({ name: 'Typed here' });
    renameElsewhere('New name');
    await sync();
    expect(shownName()).toBe('Typed here');
    await save();
    expect(storedStage()).toMatchObject({ name: 'Typed here' });

    // Saved, it is the server's name: the next rename elsewhere is news again.
    renameElsewhere('Newer name');
    await sync();
    expect(shownName()).toBe('Newer name');
  });

  it('is not undone by a snapshot read before the save and answered after it', async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    const before = runtime.count('snapshot');
    runtime.after = ({ kind }) => (kind === 'snapshot' ? held : undefined);
    runtime.putStage(STAGE.id, {});
    await act(async () => announceCourse(source, 0, STAGE.id));
    await vi.waitFor(() => expect(runtime.count('snapshot')).toBe(before + 1));
    editStage({ name: 'Typed here' });
    await save();
    await act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(shownName()).toBe('Typed here');
    expect(storedStage()).toMatchObject({ name: 'Typed here' });
  });
});
