import 'fake-indexeddb/auto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/device-storage/database';
import { DEFAULT_MAX_SNAPSHOTS, useSnapshotStore } from '@/lib/store/snapshot';
import type { Scene } from '@/lib/types/stage';

function makeScene(id: string, title: string): Scene {
  return {
    id,
    stageId: 'stage-1',
    type: 'slide',
    title,
    order: 0,
    content: {
      type: 'slide',
      canvas: {
        id: `canvas-${id}`,
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: {
          backgroundColor: '#ffffff',
          themeColors: ['#3b82f6'],
          fontColor: '#111827',
          fontName: 'Inter',
        },
        elements: [],
        background: { type: 'solid', color: '#ffffff' },
      },
    },
    actions: [],
  };
}

describe('useSnapshotStore', () => {
  beforeEach(async () => {
    useSnapshotStore.getState().setMaxSnapshots(DEFAULT_MAX_SNAPSHOTS);
    await useSnapshotStore.getState().reset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await useSnapshotStore.getState().reset();
  });

  it('starts empty and supports initialization with or without baseline slides', async () => {
    const store = useSnapshotStore.getState();
    expect(store.snapshotCursor).toBe(-1);
    expect(store.snapshotLength).toBe(0);
    expect(store.canUndo()).toBe(false);
    expect(store.canRedo()).toBe(false);
    expect(await store.getCurrentSnapshot()).toBeNull();

    await store.initSnapshotDatabase();
    expect(useSnapshotStore.getState().isInitialized).toBe(true);
    expect(useSnapshotStore.getState().snapshotCursor).toBe(-1);
    expect(useSnapshotStore.getState().snapshotLength).toBe(0);

    const baseline = [makeScene('s1', 'Baseline')];
    await store.initSnapshotDatabase(baseline, 0);
    expect(useSnapshotStore.getState().snapshotCursor).toBe(0);
    expect(useSnapshotStore.getState().snapshotLength).toBe(1);
    expect(useSnapshotStore.getState().canUndo()).toBe(false);
    expect(useSnapshotStore.getState().canRedo()).toBe(false);

    const current = await useSnapshotStore.getState().getCurrentSnapshot();
    expect(current?.index).toBe(0);
    expect(current?.slides[0].title).toBe('Baseline');
  });

  it('records snapshots, traverses undo/redo cursors, and isolates clones from mutation', async () => {
    const s1 = [makeScene('s1', 'Step 1')];
    const s2 = [makeScene('s1', 'Step 2')];
    const s3 = [makeScene('s1', 'Step 3')];

    await useSnapshotStore.getState().initSnapshotDatabase(s1, 0);
    await useSnapshotStore.getState().addSnapshot(s2, 1);
    await useSnapshotStore.getState().addSnapshot(s3, 2);

    // Mutate caller arrays after persisting to confirm deep-clone isolation.
    s1[0].title = 'Mutated 1';
    s2[0].title = 'Mutated 2';
    s3[0].title = 'Mutated 3';

    expect(useSnapshotStore.getState().snapshotCursor).toBe(2);
    expect(useSnapshotStore.getState().snapshotLength).toBe(3);
    expect(useSnapshotStore.getState().canUndo()).toBe(true);
    expect(useSnapshotStore.getState().canRedo()).toBe(false);

    const u1 = await useSnapshotStore.getState().undo();
    expect(u1?.slides[0].title).toBe('Step 2');
    expect(u1?.index).toBe(1);
    expect(useSnapshotStore.getState().snapshotCursor).toBe(1);
    expect(useSnapshotStore.getState().canUndo()).toBe(true);
    expect(useSnapshotStore.getState().canRedo()).toBe(true);

    // Mutating returned snapshot must not affect subsequent reads.
    u1!.slides[0].title = 'Tampered';

    const u2 = await useSnapshotStore.getState().undo();
    expect(u2?.slides[0].title).toBe('Step 1');
    expect(useSnapshotStore.getState().snapshotCursor).toBe(0);
    expect(useSnapshotStore.getState().canUndo()).toBe(false);

    // Boundary: further undo returns null without moving cursor.
    expect(await useSnapshotStore.getState().undo()).toBeNull();
    expect(useSnapshotStore.getState().snapshotCursor).toBe(0);

    const r1 = await useSnapshotStore.getState().redo();
    expect(r1?.slides[0].title).toBe('Step 2');
    expect(useSnapshotStore.getState().snapshotCursor).toBe(1);

    const r2 = await useSnapshotStore.getState().redo();
    expect(r2?.slides[0].title).toBe('Step 3');
    expect(useSnapshotStore.getState().snapshotCursor).toBe(2);
    expect(useSnapshotStore.getState().canRedo()).toBe(false);

    // Boundary: further redo returns null.
    expect(await useSnapshotStore.getState().redo()).toBeNull();
  });

  it('truncates future redo branch when recording a new snapshot after undo', async () => {
    await useSnapshotStore.getState().initSnapshotDatabase([makeScene('s1', 'V1')], 0);
    await useSnapshotStore.getState().addSnapshot([makeScene('s1', 'V2')], 0);
    await useSnapshotStore.getState().addSnapshot([makeScene('s1', 'V3')], 0);

    await useSnapshotStore.getState().undo(); // cursor -> 1 (V2)
    await useSnapshotStore.getState().addSnapshot([makeScene('s1', 'V2-branch')], 0);

    expect(useSnapshotStore.getState().snapshotLength).toBe(3);
    expect(useSnapshotStore.getState().snapshotCursor).toBe(2);
    expect(useSnapshotStore.getState().canRedo()).toBe(false);
    expect(await db.snapshots.count()).toBe(3);

    const current = await useSnapshotStore.getState().getCurrentSnapshot();
    expect(current?.slides[0].title).toBe('V2-branch');

    const prev = await useSnapshotStore.getState().undo();
    expect(prev?.slides[0].title).toBe('V2');
  });

  it('evicts oldest snapshots when exceeding maxSnapshots and keeps IndexedDB in sync', async () => {
    useSnapshotStore.getState().setMaxSnapshots(3);
    await useSnapshotStore.getState().initSnapshotDatabase([makeScene('s1', 'V1')], 0);
    await useSnapshotStore.getState().addSnapshot([makeScene('s1', 'V2')], 1);
    await useSnapshotStore.getState().addSnapshot([makeScene('s1', 'V3')], 2);
    await useSnapshotStore.getState().addSnapshot([makeScene('s1', 'V4')], 3);
    await useSnapshotStore.getState().addSnapshot([makeScene('s1', 'V5')], 4);

    expect(useSnapshotStore.getState().snapshotLength).toBe(3);
    expect(useSnapshotStore.getState().snapshotCursor).toBe(2);
    expect(await db.snapshots.count()).toBe(3);

    const c = await useSnapshotStore.getState().getCurrentSnapshot();
    expect(c?.slides[0].title).toBe('V5');

    const u1 = await useSnapshotStore.getState().undo();
    expect(u1?.slides[0].title).toBe('V4');

    const u2 = await useSnapshotStore.getState().undo();
    expect(u2?.slides[0].title).toBe('V3');

    expect(await useSnapshotStore.getState().undo()).toBeNull();
  });

  it('resets state and clears persisted IndexedDB snapshots', async () => {
    await useSnapshotStore.getState().initSnapshotDatabase([makeScene('s1', 'V1')], 0);
    await useSnapshotStore.getState().addSnapshot([makeScene('s1', 'V2')], 0);
    expect(await db.snapshots.count()).toBe(2);

    await useSnapshotStore.getState().reset();
    expect(useSnapshotStore.getState().snapshotCursor).toBe(-1);
    expect(useSnapshotStore.getState().snapshotLength).toBe(0);
    expect(useSnapshotStore.getState().isInitialized).toBe(false);
    expect(await db.snapshots.count()).toBe(0);
  });

  it('falls back seamlessly to in-memory storage if IndexedDB fails', async () => {
    vi.spyOn(db.snapshots, 'add').mockRejectedValue(new Error('QuotaExceededError'));

    await useSnapshotStore.getState().initSnapshotDatabase([makeScene('s1', 'Mem 1')], 0);
    await useSnapshotStore.getState().addSnapshot([makeScene('s1', 'Mem 2')], 1);

    expect(useSnapshotStore.getState().persistenceMode).toBe('memory');
    expect(useSnapshotStore.getState().snapshotLength).toBe(2);
    expect(useSnapshotStore.getState().snapshotCursor).toBe(1);

    const undone = await useSnapshotStore.getState().undo();
    expect(undone?.slides[0].title).toBe('Mem 1');

    const redone = await useSnapshotStore.getState().redo();
    expect(redone?.slides[0].title).toBe('Mem 2');
  });
});
