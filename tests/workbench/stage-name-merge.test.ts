// @vitest-environment jsdom

/**
 * A course renamed elsewhere while it is open here: the page takes the new name,
 * and no save of the page puts the old one back. The real stage store, save
 * scheduler, `saveStageData*` and document store run here; only the network edges
 * (fetch, EventSource) and the locks around them are faked.
 */
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const documents = vi.hoisted(() => ({ store: null as unknown }));

vi.mock('@/lib/document-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-store')>()),
  mutateDocument: async (
    stageId: string,
    work: (document: unknown, store: unknown) => Promise<unknown>,
  ) => {
    const store = documents.store as { loadDocument(id: string): Promise<unknown> };
    if (loadGate) {
      loadsHeld += 1;
      await loadGate;
    }
    return work(await store.loadDocument(stageId), store);
  },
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

import type { DocumentStore } from '@openmaic/storage';
import { DSL_VERSION } from '@openmaic/dsl';
import type { AppStage } from '@/lib/document-store/persistence-types';
import { flushStageSave, markStagePersistenceDirty, useStageStore } from '@/lib/store/stage';
import { recordServerCourseName } from '@/lib/utils/server-course-names';
import { makeScene, type AppScene, type Scene, type Stage } from '@/lib/types/stage';
import { useStageFreshnessSync } from '@/lib/workbench/use-workbench-session';
import { inMemoryDocumentStore } from '@/tests/helpers/in-memory-document-store';
import {
  announceCourse,
  isScenesRead,
  isSnapshotRead,
  scenesBody,
  snapshotBody,
} from '../helpers/course-notifications';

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

let store: DocumentStore<AppScene, AppStage>;
let root: ReturnType<typeof createRoot> | null = null;
let source: MockEventSource;
let rev = 1;
let reads = 0;
/** Held open while a test acts with a snapshot on its way back. */
let gate: Promise<void> | null = null;
/** Held open while a test acts with a save on its way to the store. */
let loadGate: Promise<void> | null = null;
let loadsHeld = 0;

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
const storedStage = async () => (await store.loadDocument(STAGE.id))!.stage;

/** Someone else renames the course. */
async function renameElsewhere(name: string) {
  await store.putStage(STAGE.id, { ...(await storedStage()), name });
  rev += 1;
}

/** The server announces the change, and the pass it starts runs to its end. */
async function sync() {
  const before = reads;
  await act(async () => {
    announceCourse(source, 0, STAGE.id);
    await vi.waitFor(() => expect(reads).toBeGreaterThan(before));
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
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  store = inMemoryDocumentStore(`stage-name-${crypto.randomUUID()}`, new IDBFactory());
  documents.store = store;
  rev = 1;
  reads = 0;
  gate = null;
  loadGate = null;
  loadsHeld = 0;
  vi.stubGlobal('EventSource', MockEventSource);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isSnapshotRead(url)) {
        const document = (await store.loadDocument(STAGE.id))!;
        const scenes = document.scenes.map(({ id, order }) => ({ id, order, rev: 1 }));
        const body = snapshotBody({ rev, scenes }, { id: STAGE.id, name: document.stage.name });
        if (gate) await gate;
        reads += 1;
        return { ok: true, status: 200, json: async () => body };
      }
      if (isScenesRead(url)) {
        const { scenes } = (await store.loadDocument(STAGE.id))!;
        return { ok: true, status: 200, json: async () => scenesBody(scenes) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }),
  );
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });

  const scenes = [scene('scene-1', 1), scene('scene-2', 2)];
  await store.saveDocument({ dslVersion: DSL_VERSION, stage: STAGE, scenes } as never);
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
    await renameElsewhere('New name');
    await sync();
    expect(shownName()).toBe('New name');
    // Taking it is not an edit: nothing is queued.
    const putStage = vi.spyOn(store, 'putStage');
    await save();
    expect(putStage).not.toHaveBeenCalled();

    editStage({ style: 'plain' });
    await save();
    expect(await storedStage()).toMatchObject({ name: 'New name', style: 'plain' });
  });

  it('is not renamed back by a save made before this page heard of it', async () => {
    editStage({ style: 'plain' });
    await renameElsewhere('New name');
    await save();
    expect(await storedStage()).toMatchObject({ name: 'New name', style: 'plain' });
    // The page still shows the old name, which is not an edit of its own.
    expect(shownName()).toBe('Old name');
    await sync();
    expect(shownName()).toBe('New name');
  });

  it('is not renamed back by a save of the whole course either', async () => {
    await renameElsewhere('New name');
    useStageStore.getState().deleteScene('scene-2');
    await save();
    expect(await storedStage()).toMatchObject({ name: 'New name' });

    await renameElsewhere('Newer name');
    await act(async () => useStageStore.getState().saveToStorage());
    expect(await storedStage()).toMatchObject({ name: 'Newer name' });
    expect((await store.loadDocument(STAGE.id))!.scenes).toHaveLength(1);
  });

  it('is not renamed back by a save of the whole course that is already under way', async () => {
    // The save has captured the old name and waits for the stored document.
    let proceed!: () => void;
    loadGate = new Promise((resolve) => (proceed = resolve));
    useStageStore.getState().deleteScene('scene-2');
    let saved!: Promise<void>;
    await act(async () => {
      saved = flushStageSave();
      await vi.waitFor(() => expect(loadsHeld).toBe(1));
    });
    await renameElsewhere('New name');
    await sync();
    await act(async () => {
      proceed();
      await saved;
    });
    expect(await storedStage()).toMatchObject({ name: 'New name' });
    expect((await store.loadDocument(STAGE.id))!.scenes).toHaveLength(1);
    // The end of the save is enough for the page to take the name: no new
    // announcement, and no wait for the clock.
    await vi.waitFor(() => expect(shownName()).toBe('New name'));
  });

  it('takes the name while other changes of this page wait to be saved, and keeps those', async () => {
    editStage({ style: 'plain' });
    useStageStore.getState().updateScene('scene-1', { title: 'typed here' });
    await renameElsewhere('New name');
    await sync();
    const { stage, scenes } = useStageStore.getState();
    expect(stage).toMatchObject({ name: 'New name', style: 'plain' });
    expect(scenes[0]!.title).toBe('typed here');
    await save();
    expect(await storedStage()).toMatchObject({ name: 'New name', style: 'plain' });
  });
});

describe('a course renamed on this page', () => {
  it('keeps the name until it is saved, whatever the server says meanwhile', async () => {
    editStage({ name: 'Typed here' });
    await renameElsewhere('New name');
    await sync();
    expect(shownName()).toBe('Typed here');
    await save();
    expect(await storedStage()).toMatchObject({ name: 'Typed here' });

    // Saved, it is the server's name: the next rename elsewhere is news again.
    await renameElsewhere('Newer name');
    await sync();
    expect(shownName()).toBe('Newer name');
  });

  it('is not undone by a snapshot read before the save and answered after it', async () => {
    let answer!: () => void;
    gate = new Promise((resolve) => (answer = resolve));
    rev += 1;
    await act(async () => announceCourse(source, 0, STAGE.id));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    editStage({ name: 'Typed here' });
    await save();
    await act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(reads).toBeGreaterThan(0);
    expect(shownName()).toBe('Typed here');
    expect(await storedStage()).toMatchObject({ name: 'Typed here' });
  });
});
