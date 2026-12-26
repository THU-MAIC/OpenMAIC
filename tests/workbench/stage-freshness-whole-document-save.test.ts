// @vitest-environment jsdom

/**
 * The sync keeps bringing remote pages into the store while a structural change
 * waits in the save debounce, and the save of that change removes only the pages
 * the user removed. Runs the real store, scheduler, `saveStageDataIncremental`
 * and course saver: only the network edges (fetch, EventSource) and the locks
 * around them are faked.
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
  sessionBuildsCourse: () => false,
  useWorkbenchStore: { getState: () => ({ panelOpen: true, playbackOn: false }) },
}));

import { CourseSaver } from '@/lib/course-saving/course-saver';
import { resetCourseSaversForTests, setCourseSaver } from '@/lib/course-saving/savers';
import { flushStageSave, useStageStore } from '@/lib/store/stage';
import { makeScene, type Scene, type Stage } from '@/lib/types/stage';
import { useStageFreshnessSync } from '@/lib/workbench/use-workbench-session';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';
import { announceCourse } from '../helpers/course-notifications';

const STAGE: Stage = { id: 'stage-a', name: 'Course', createdAt: 1, updatedAt: 1 };

function scene(id: string, order: number, title: string): Scene {
  return makeScene(
    { id, stageId: STAGE.id, title, order },
    {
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
        elements: [],
      },
    },
  );
}

let runtime: FakeCourseRuntime;

/** Someone else (an agent) writes a scene on the server. */
const agentWrites = (row: Scene) => runtime.putScene(STAGE.id, row);
const manifestReads = () => runtime.count('snapshot');

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly listeners = new Map<string, ((event: { data?: string }) => void)[]>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(_url: string) {
    MockEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (event: { data?: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener() {}
  close() {}
  emitFreshness() {
    announceCourse(this, 0, STAGE.id);
  }
}

function Harness() {
  useStageFreshnessSync(STAGE.id);
  return null;
}

let root: ReturnType<typeof createRoot> | null = null;

async function waitForNextPass(source: MockEventSource) {
  const before = manifestReads();
  await act(async () => {
    source.emitFreshness();
    await vi.waitFor(() => expect(manifestReads()).toBeGreaterThan(before));
    // The pass goes on to read scenes from the store and apply them.
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function openCourse() {
  const scenes = [scene('scene-1', 1, 'One'), scene('scene-2', 2, 'Two')];
  runtime.seed(STAGE, scenes);
  setCourseSaver(new CourseSaver(STAGE.id, { stage: STAGE, scenes }));
  useStageStore.setState({ stage: STAGE, scenes, currentSceneId: 'scene-1' });
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(Harness)));
  await vi.waitFor(() => expect(manifestReads()).toBe(1));
  const source = MockEventSource.instances[0]!;
  await waitForNextPass(source); // Verifies the true revs once.
  return source;
}

function storedTitles() {
  return useStageStore.getState().scenes.map((row) => row.title);
}

const serverTitles = () => runtime.scenes(STAGE.id).map((row) => row.title);

beforeEach(() => {
  resetCourseSaversForTests();
  runtime = new FakeCourseRuntime();
  MockEventSource.instances = [];
  vi.stubGlobal('EventSource', MockEventSource);
  vi.stubGlobal('fetch', runtime.fetch);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  useStageStore.getState().clearStore();
  useStageStore.setState({ serverManifestByStage: {} });
  vi.unstubAllGlobals();
});

describe('a structural change waiting in the save debounce', () => {
  it('does not erase a scene an agent added meanwhile', async () => {
    const source = await openCourse();

    useStageStore.getState().insertSceneAfter('scene-2', scene('local-new', 3, 'Mine'));
    agentWrites(scene('agent-new', 3, 'From the agent'));
    await waitForNextPass(source);
    await act(() => flushStageSave());

    expect(serverTitles()).toEqual(['One', 'Two', 'Mine', 'From the agent']);
    expect(storedTitles()).toEqual(['One', 'Two', 'Mine', 'From the agent']);
  });

  it('does not revert a scene an agent changed meanwhile', async () => {
    const source = await openCourse();

    useStageStore.getState().deleteScene('scene-1');
    agentWrites(scene('scene-2', 2, 'Agent filled this page'));
    await waitForNextPass(source);
    await act(() => flushStageSave());

    expect(serverTitles()).toEqual(['Agent filled this page']);
    expect(storedTitles()).toEqual(['Agent filled this page']);
  });

  it('deletes a scene also when an agent changed it meanwhile', async () => {
    const source = await openCourse();

    useStageStore.getState().deleteScene('scene-2');
    agentWrites(scene('scene-2', 2, 'Agent filled this page'));
    await waitForNextPass(source);
    expect(storedTitles()).toEqual(['One']);
    await act(() => flushStageSave());

    expect(serverTitles()).toEqual(['One']);
    await waitForNextPass(source);
    expect(storedTitles()).toEqual(['One']);
  });

  it('keeps the local order while taking remote content', async () => {
    const source = await openCourse();

    const [one, two] = useStageStore.getState().scenes;
    useStageStore.getState().setScenes([
      { ...two!, order: 1 },
      { ...one!, order: 2 },
    ]);
    agentWrites(scene('scene-1', 1, 'Agent filled this page'));
    await waitForNextPass(source);
    expect(storedTitles()).toEqual(['Two', 'Agent filled this page']);
    await act(() => flushStageSave());

    expect(serverTitles()).toEqual(['Two', 'Agent filled this page']);
  });

  it('keeps an unsaved edit of the scene itself', async () => {
    const source = await openCourse();

    useStageStore.getState().updateScene('scene-2', { title: 'Typed locally' });
    useStageStore.getState().insertSceneAfter('scene-2', scene('local-new', 3, 'Mine'));
    agentWrites(scene('scene-2', 2, 'Agent wrote this'));
    await waitForNextPass(source);
    expect(storedTitles()).toEqual(['One', 'Typed locally', 'Mine']);
    await act(() => flushStageSave());

    // Both changed the title: the last save stands.
    expect(serverTitles()).toEqual(['One', 'Typed locally', 'Mine']);
    expect(storedTitles()).toEqual(['One', 'Typed locally', 'Mine']);
  });

  it('follows a remote removal of a scene with no edit, so the save does not restore it', async () => {
    const source = await openCourse();

    useStageStore.getState().insertSceneAfter('scene-2', scene('local-new', 3, 'Mine'));
    runtime.removeScene(STAGE.id, 'scene-1');
    await waitForNextPass(source);
    await act(() => flushStageSave());

    expect(serverTitles()).toEqual(['Two', 'Mine']);
  });
});

describe('an outline change waiting in the save debounce', () => {
  it('does not erase a scene an agent added meanwhile', async () => {
    const source = await openCourse();

    useStageStore.getState().setOutlines([]);
    agentWrites(scene('agent-new', 3, 'From the agent'));
    await waitForNextPass(source);
    await act(() => flushStageSave());

    expect(serverTitles()).toEqual(['One', 'Two', 'From the agent']);
  });
});
