import { create } from 'zustand';

import { db, type Snapshot } from '@/lib/device-storage/database';
import type { Scene } from '@/lib/types/stage';

export type { Snapshot };

export const DEFAULT_MAX_SNAPSHOTS = 50;

export type SnapshotPersistenceMode = 'indexeddb' | 'memory';

export interface SnapshotStoreState {
  /** Zero-based cursor into the snapshot timeline (-1 when empty). */
  snapshotCursor: number;
  /** Total number of snapshots currently stored. */
  snapshotLength: number;
  /** Maximum number of retained snapshots before oldest entries are evicted. */
  maxSnapshots: number;
  /** Whether the snapshot timeline has been initialized for the current session. */
  isInitialized: boolean;
  /** Active storage backend (falls back to memory when IndexedDB is unavailable). */
  persistenceMode: SnapshotPersistenceMode;

  canUndo: () => boolean;
  canRedo: () => boolean;

  initSnapshotDatabase: (initialSlides?: Scene[], initialIndex?: number) => Promise<void>;
  addSnapshot: (slides: Scene[], index?: number) => Promise<void>;
  undo: () => Promise<Snapshot | null>;
  redo: () => Promise<Snapshot | null>;
  getCurrentSnapshot: () => Promise<Snapshot | null>;
  setMaxSnapshots: (limit: number) => void;
  reset: () => Promise<void>;
}

interface StoredSnapshot {
  id: number;
  index: number;
  slides: Scene[];
}

function cloneSlides(slides: Scene[]): Scene[] {
  if (typeof structuredClone === 'function') {
    return structuredClone(slides);
  }
  return JSON.parse(JSON.stringify(slides)) as Scene[];
}

function cloneSnapshot(snapshot: StoredSnapshot): Snapshot {
  return {
    id: snapshot.id,
    index: snapshot.index,
    slides: cloneSlides(snapshot.slides),
  };
}

function normalizeLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_MAX_SNAPSHOTS;
  return Math.max(1, Math.floor(limit));
}

function hasIndexedDb(): boolean {
  return typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined';
}

/**
 * Backing storage coordinator for canvas undo/redo snapshots.
 *
 * Maintains an ordered key index so cursor positions map deterministically to
 * records even after future-branch truncation or oldest-entry eviction. When
 * IndexedDB is unavailable (SSR, disabled storage, or runtime I/O errors),
 * operations transparently degrade to an equivalent in-memory ring stack.
 */
class SnapshotBackingStore {
  private mode: SnapshotPersistenceMode = hasIndexedDb() ? 'indexeddb' : 'memory';
  private orderedIds: number[] = [];
  private memoryEntries = new Map<number, StoredSnapshot>();
  private nextMemoryId = 1;
  private queue: Promise<void> = Promise.resolve();

  getMode(): SnapshotPersistenceMode {
    return this.mode;
  }

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private switchToMemory(): void {
    this.mode = 'memory';
  }

  async clear(): Promise<void> {
    this.orderedIds = [];
    this.memoryEntries.clear();
    this.nextMemoryId = 1;

    if (!hasIndexedDb()) {
      this.mode = 'memory';
      return;
    }

    this.mode = 'indexeddb';
    try {
      await db.snapshots.clear();
    } catch {
      this.switchToMemory();
    }
  }

  async truncateAfter(cursor: number): Promise<void> {
    const keepCount = Math.max(0, cursor + 1);
    if (keepCount >= this.orderedIds.length) return;

    const removedIds = this.orderedIds.splice(keepCount);
    for (const id of removedIds) {
      this.memoryEntries.delete(id);
    }

    if (this.mode === 'indexeddb' && removedIds.length > 0) {
      try {
        await db.snapshots.bulkDelete(removedIds);
      } catch {
        this.switchToMemory();
      }
    }
  }

  async append(slides: Scene[], index: number): Promise<number> {
    const record: Omit<StoredSnapshot, 'id'> = {
      index,
      slides: cloneSlides(slides),
    };

    if (this.mode === 'indexeddb') {
      try {
        const key = await db.snapshots.add(record);
        if (typeof key === 'number') {
          this.nextMemoryId = Math.max(this.nextMemoryId, key + 1);
          this.orderedIds.push(key);
          this.memoryEntries.set(key, { id: key, ...record });
          return key;
        }
      } catch {
        this.switchToMemory();
      }
    }

    const id = this.nextMemoryId++;
    this.orderedIds.push(id);
    this.memoryEntries.set(id, { id, ...record });
    return id;
  }

  async trimOldest(maxSnapshots: number): Promise<number> {
    const excess = this.orderedIds.length - maxSnapshots;
    if (excess <= 0) return 0;

    const evictedIds = this.orderedIds.splice(0, excess);
    for (const id of evictedIds) {
      this.memoryEntries.delete(id);
    }

    if (this.mode === 'indexeddb' && evictedIds.length > 0) {
      try {
        await db.snapshots.bulkDelete(evictedIds);
      } catch {
        this.switchToMemory();
      }
    }

    return evictedIds.length;
  }

  async readAt(cursor: number): Promise<Snapshot | null> {
    if (cursor < 0 || cursor >= this.orderedIds.length) return null;
    const id = this.orderedIds[cursor];

    if (this.mode === 'indexeddb') {
      try {
        const record = await db.snapshots.get(id);
        if (record && typeof record.id === 'number') {
          return cloneSnapshot({
            id: record.id,
            index: record.index,
            slides: record.slides,
          });
        }
      } catch {
        this.switchToMemory();
      }
    }

    const fallback = this.memoryEntries.get(id);
    return fallback ? cloneSnapshot(fallback) : null;
  }

  length(): number {
    return this.orderedIds.length;
  }
}

const backing = new SnapshotBackingStore();

export const useSnapshotStore = create<SnapshotStoreState>((set, get) => ({
  snapshotCursor: -1,
  snapshotLength: 0,
  maxSnapshots: DEFAULT_MAX_SNAPSHOTS,
  isInitialized: false,
  persistenceMode: backing.getMode(),

  canUndo: () => get().snapshotCursor > 0,

  canRedo: () => {
    const { snapshotCursor, snapshotLength } = get();
    return snapshotCursor >= 0 && snapshotCursor < snapshotLength - 1;
  },

  initSnapshotDatabase: async (initialSlides, initialIndex = 0) => {
    await backing.enqueue(async () => {
      await backing.clear();

      if (initialSlides !== undefined) {
        await backing.append(initialSlides, initialIndex);
        set({
          snapshotCursor: 0,
          snapshotLength: backing.length(),
          isInitialized: true,
          persistenceMode: backing.getMode(),
        });
        return;
      }

      set({
        snapshotCursor: -1,
        snapshotLength: 0,
        isInitialized: true,
        persistenceMode: backing.getMode(),
      });
    });
  },

  addSnapshot: async (slides, index = 0) => {
    await backing.enqueue(async () => {
      const { snapshotCursor, maxSnapshots } = get();

      // Drop any redo branch ahead of the current cursor before recording a new edit.
      if (snapshotCursor < backing.length() - 1) {
        await backing.truncateAfter(snapshotCursor);
      }

      await backing.append(slides, index);
      await backing.trimOldest(maxSnapshots);

      const nextLength = backing.length();
      set({
        snapshotCursor: nextLength - 1,
        snapshotLength: nextLength,
        isInitialized: true,
        persistenceMode: backing.getMode(),
      });
    });
  },

  undo: async () => {
    return backing.enqueue(async () => {
      const { snapshotCursor } = get();
      if (snapshotCursor <= 0) return null;

      const targetCursor = snapshotCursor - 1;
      const snapshot = await backing.readAt(targetCursor);
      if (!snapshot) return null;

      set({
        snapshotCursor: targetCursor,
        snapshotLength: backing.length(),
        persistenceMode: backing.getMode(),
      });
      return snapshot;
    });
  },

  redo: async () => {
    return backing.enqueue(async () => {
      const { snapshotCursor } = get();
      const length = backing.length();
      if (snapshotCursor < 0 || snapshotCursor >= length - 1) return null;

      const targetCursor = snapshotCursor + 1;
      const snapshot = await backing.readAt(targetCursor);
      if (!snapshot) return null;

      set({
        snapshotCursor: targetCursor,
        snapshotLength: length,
        persistenceMode: backing.getMode(),
      });
      return snapshot;
    });
  },

  getCurrentSnapshot: async () => {
    return backing.enqueue(async () => {
      const { snapshotCursor } = get();
      return backing.readAt(snapshotCursor);
    });
  },

  setMaxSnapshots: (limit) => {
    const normalized = normalizeLimit(limit);
    set({ maxSnapshots: normalized });
  },

  reset: async () => {
    await backing.enqueue(async () => {
      await backing.clear();
      set({
        snapshotCursor: -1,
        snapshotLength: 0,
        isInitialized: false,
        persistenceMode: backing.getMode(),
      });
    });
  },
}));
