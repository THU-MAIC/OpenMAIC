import type { PPTElement } from '@openmaic/dsl';
import { create } from 'zustand';
import { elementFingerprint } from '@/lib/utils/element-fingerprint';

const DEFAULT_HISTORY_LIMIT = 20;

export interface WhiteboardSnapshot {
  /** Deep-cloned whiteboard elements captured before a destructive mutation. */
  elements: PPTElement[];
  /** Epoch timestamp (ms) when this snapshot was recorded. */
  timestamp: number;
  /** Structural fingerprint used to skip duplicate entries and no-op restores. */
  fingerprint: string;
}

interface WhiteboardHistoryStore {
  /** Ordered snapshots from oldest to newest. */
  snapshots: WhiteboardSnapshot[];
  /** Upper bound on retained in-memory snapshots for the active session. */
  maxSnapshots: number;
  /** Records a deduplicated snapshot of non-empty whiteboard elements. */
  pushSnapshot: (elements: PPTElement[]) => void;
  /** Retrieves a snapshot by zero-based index, or null when out of range. */
  getSnapshot: (index: number) => WhiteboardSnapshot | null;
  /** Discards all recorded snapshots for the current session. */
  clearHistory: () => void;
}

function cloneWhiteboardElements(elements: PPTElement[]): PPTElement[] {
  return JSON.parse(JSON.stringify(elements)) as PPTElement[];
}

function appendBoundedSnapshot(
  existing: WhiteboardSnapshot[],
  entry: WhiteboardSnapshot,
  limit: number,
): WhiteboardSnapshot[] {
  const next = [...existing, entry];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

export const useWhiteboardHistoryStore = create<WhiteboardHistoryStore>((set, get) => ({
  snapshots: [],
  maxSnapshots: DEFAULT_HISTORY_LIMIT,

  pushSnapshot: (elements) => {
    if (!elements || elements.length === 0) {
      return;
    }

    const fingerprint = elementFingerprint(elements);
    const hasDuplicate = get().snapshots.some((item) => item.fingerprint === fingerprint);
    if (hasDuplicate) {
      return;
    }

    const entry: WhiteboardSnapshot = {
      elements: cloneWhiteboardElements(elements),
      timestamp: Date.now(),
      fingerprint,
    };

    set((state) => ({
      snapshots: appendBoundedSnapshot(state.snapshots, entry, state.maxSnapshots),
    }));
  },

  getSnapshot: (index) => {
    const { snapshots } = get();
    return snapshots[index] ?? null;
  },

  clearHistory: () => {
    set({ snapshots: [] });
  },
}));
