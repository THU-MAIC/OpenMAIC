import {
  newWriteSession,
  rememberDraft,
  retainRefusedDraft,
  clearRefusedDrafts,
  getRefusedDrafts,
  type WriteSession,
} from '@/lib/persistence/refused-drafts';
import { isSizingUpgradeError } from '@/lib/persistence/slide-sizing';
import { create } from 'zustand';
import {
  makeScene,
  type PBLContent,
  type Stage,
  type Scene,
  type SceneContent,
  type ScenePatch,
  type StageMode,
  type GeneratedAgentConfig,
} from '@/lib/types/stage';
import { createSelectors } from '@/lib/utils/create-selectors';
import type { ChatSession } from '@/lib/types/chat';
import type { SceneOutline } from '@/lib/types/generation';
import { createLogger } from '@/lib/logger';
import { useCanvasStore } from '@/lib/store/canvas';
import { useSettingsStore } from '@/lib/store/settings';
import type { StageManifest } from '@/lib/workbench/stage-freshness';
import { applyGeneratedAgentsToRegistry } from '@/lib/orchestration/registry/store';
import { migrateScene } from '@/lib/edit/slide-schema';
import { preparePBLScenesForDocumentPersistence } from '@/lib/pbl/v2/runtime/document-persistence';
import { hydratePBLScenesFromRuntime } from '@/lib/pbl/v2/runtime/hydration';
import { runIdOfCourse } from '@/lib/generation-run-client/run-id';
import {
  chatSavingUnavailable,
  onlyUnmanagedChatsChanged,
  savedChatSnapshot,
  type ChatStorageSnapshot,
} from '@/lib/utils/chat-storage-core';
import type { DocumentProducer } from '@/lib/document-store/persistence-types';
import type { PendingChange, StaleDroppedSave } from '@/lib/utils/stage-storage';
import { collectStageAssetRefs } from '@/lib/media/collect-stage-asset-refs';
import { reconcileSceneMediaAllocations } from '@/lib/media/reconcile-scene-media';
import { useCourseTimeline, type AppliedTimelineStep } from '@/lib/edit/course-timeline';
import {
  isStageDeleted,
  isStageDeletionInFlight,
  isStageWriteStale,
  stageDeletionEpoch,
  stageDeletionSettled,
} from '@/lib/utils/deleted-stages';

import { recordKnownScenes, resetKnownScenes } from '@/lib/store/known-scenes';
import { recordServerCourseName } from '@/lib/utils/server-course-names';

const log = createLogger('StageStore');

/** Virtual scene ID used when the user navigates to a page still being generated */
export const PENDING_SCENE_ID = '__pending__';

/**
 * The pending slot means a page still being generated. A course that has none left has
 * no such slot, though older documents saved it as where they were (it used to be the
 * completion page too): those land on the last real page.
 */
export function resolveLoadedSceneId(
  currentSceneId: string | null,
  scenes: readonly { id: string }[],
  generatingOutlines: readonly unknown[],
): string | null {
  if (currentSceneId !== PENDING_SCENE_ID || generatingOutlines.length > 0) return currentSceneId;
  return scenes.at(-1)?.id ?? currentSceneId;
}

export type StageSceneLoadToken = number;

let latestStageSceneLoadToken = 0;

type PendingEntry = { change: PendingChange; revision: number };

let pendingStageId: string | null = null;
let pendingRevision = 0;
const pendingChanges = new Map<string, PendingEntry>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;
type FlushRound = {
  stageId: string;
  dirtySnapshot: ReadonlyMap<string, PendingEntry>;
  promise: Promise<Set<string>>;
};
let flushInFlight: FlushRound | null = null;
let stageStorageModulePromise: Promise<typeof import('@/lib/utils/stage-storage')> | null = null;
/**
 * The storage module once it has loaded. The unload write must start its
 * requests synchronously, so it cannot wait for the dynamic import; loading a
 * course loads the module long before there is anything to write.
 */
let stageStorageModule: typeof import('@/lib/utils/stage-storage') | null = null;

function loadStageStorageModule(): Promise<typeof import('@/lib/utils/stage-storage')> {
  stageStorageModulePromise ??= import('@/lib/utils/stage-storage').then(
    (module) => {
      stageStorageModule = module;
      return module;
    },
    (error: unknown) => {
      // A failed chunk load is retried by the next caller, not cached.
      stageStorageModulePromise = null;
      throw error;
    },
  );
  return stageStorageModulePromise;
}

const DEPARTING_STAGE_RETRY_DELAY_MS = 100;

/**
 * Saves outside the debounced flush that are writing a course right now: the
 * aggregate `saveToStorage` and the departing-course flush in `setStage`. Both
 * may write any part of the document from a snapshot older than the queue, so
 * the unload write treats them like a whole-document flush round.
 */
const wholeDocumentSavesInFlight = new Map<string, number>();

function trackWholeDocumentSave<T>(stageId: string, save: Promise<T>): Promise<T> {
  wholeDocumentSavesInFlight.set(stageId, (wholeDocumentSavesInFlight.get(stageId) ?? 0) + 1);
  const release = () => {
    const count = (wholeDocumentSavesInFlight.get(stageId) ?? 1) - 1;
    if (count > 0) wholeDocumentSavesInFlight.set(stageId, count);
    else wholeDocumentSavesInFlight.delete(stageId);
    announceStageWriteSettled();
  };
  return save.finally(release);
}

/**
 * Pending entries already handed to a keepalive write that is still in
 * flight, by key: the revision sent. Such an entry stays queued when another
 * save is in flight (see `writePendingChangesForUnload`), and this keeps a
 * second unload event from sending the same revision again.
 */
const keepaliveSentRevisions = new Map<string, number>();

/**
 * Moves with every document change this browser makes, saved or not. A read
 * that started before it moved may be older than the edit, even if the edit
 * has already been saved by the time the response arrives.
 */
let documentEditClock = 0;

export function stageDocumentEditClock(): number {
  return documentEditClock;
}

/**
 * A save of the course finished: a freshness sync that left scenes alone for
 * it can read them now (see `hasUnsavedSceneEdit`).
 */
function announceStageWriteSettled(): void {
  useStageStore.setState((state) => ({ stageSyncRequest: state.stageSyncRequest + 1 }));
}

const SAVE_DEBOUNCE_MS = 500;
const SAVE_BACKOFF_MAX_MS = 30_000;
let consecutiveFlushFailures = 0;
// A version refusal cannot be healed by a timer. Keep the live draft dirty.
let session = newWriteSession();

function nextSaveDelayMs(): number {
  if (consecutiveFlushFailures === 0) return SAVE_DEBOUNCE_MS;
  return Math.min(SAVE_DEBOUNCE_MS * 2 ** consecutiveFlushFailures, SAVE_BACKOFF_MAX_MS);
}

/** A refused write is said out loud, once per course (`save-refusal-notice`). */
function noticeIfRefused(stageId: string, error: unknown, writer: WriteSession): void {
  if (isSizingUpgradeError(error)) {
    writer.refusal = error;
    retainRefusedDraft(writer);
    if (writer === session) {
      cancelScheduledSave();
      // A learner may have progressed while the rejected write was in flight.
      for (const { change } of pendingChanges.values()) {
        if (change.kind === 'scene') syncLearnerRuntime(stageId, change.sceneId);
      }
      if (hasIndependentChanges()) schedulePendingSave();
    }
    return;
  }
  void import('@/lib/store/save-refusal-notice')
    .then((module) => module.noticeRefusedSave(stageId, error))
    .catch(() => undefined);
}

function recordFlushOutcome(failed: boolean): void {
  consecutiveFlushFailures = failed ? consecutiveFlushFailures + 1 : 0;
}

function pendingChangeKey(change: PendingChange): string {
  return change.kind === 'scene' ? `scene:${change.sceneId}` : change.kind;
}

function cancelScheduledSave(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}

function resetPendingChanges(stageId: string | null = null): void {
  cancelScheduledSave();
  pendingChanges.clear();
  pendingStageId = stageId;
  session = newWriteSession();
  consecutiveFlushFailures = 0;
}

function schedulePendingSave(): void {
  if (session.refusal && !hasIndependentChanges()) return;
  // Once a write has failed, keep the already-armed backoff timer. Streaming
  // chat mutations are already represented by the dirty descriptor; rearming
  // per delta would collapse the backoff to the base cadence or starve it.
  if (consecutiveFlushFailures > 0 && saveTimer) return;
  cancelScheduledSave();
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushStageSave().catch(() => {
      // flushStageSave logs once and retains the pending entries for retry.
    });
  }, nextSaveDelayMs());
}

/**
 * The course whose server-side generation run is still producing it. Its
 * document is read-only to other writers until the run completes (the server
 * refuses the write with `COURSE_GENERATING`), so its content changes are not
 * queued for saving; the reading position and chats are written as usual.
 *
 * The one learner write to scene content during playback is PBL progress
 * (`PBLRenderer` → `updateScene`). Its durable home is the PBL runtime store,
 * not the course document (a document save strips the learner state off the
 * project after syncing it there), so while the course is fenced that sync
 * runs on its own, without a document write.
 */
let serverGeneratingStageId: string | null = null;
/** Scenes of the fenced course the learner changed (a server copy must not replace them). */
const learnerChangedScenes = new Set<string>();
const learnerRuntimeSyncs = new Map<string, ReturnType<typeof setTimeout>>();
const LEARNER_RUNTIME_SYNC_DELAY_MS = 500;

/** Fence (or, with null, unfence) the course a generation run is producing. */
export function setServerGeneratingStage(stageId: string | null): void {
  if (serverGeneratingStageId === stageId) return;
  learnerChangedScenes.clear();
  serverGeneratingStageId = stageId;
  if (!stageId || pendingStageId !== stageId) return;
  // Content changes queued before the fence would only be refused: the
  // learner's scene changes go to their runtime store instead.
  for (const [key, entry] of [...pendingChanges]) {
    if (!DOCUMENT_CHANGE_KINDS.has(entry.change.kind)) continue;
    pendingChanges.delete(key);
    if (entry.change.kind === 'scene') {
      learnerChangedScenes.add(entry.change.sceneId);
      syncLearnerRuntime(stageId, entry.change.sceneId);
    }
  }
}

export function isServerGeneratingStage(stageId: string | undefined | null): boolean {
  return !!stageId && stageId === serverGeneratingStageId;
}

/** Whether the learner changed this scene of the fenced course (a server copy must not replace it). */
export function hasLearnerSceneChange(stageId: string, sceneId: string): boolean {
  return isServerGeneratingStage(stageId) && learnerChangedScenes.has(sceneId);
}

/** Sync PBL learner progress independently when course document writes are blocked. */
function syncLearnerRuntime(stageId: string, sceneId: string): void {
  const pending = learnerRuntimeSyncs.get(sceneId);
  if (pending) clearTimeout(pending);
  learnerRuntimeSyncs.set(
    sceneId,
    setTimeout(() => {
      learnerRuntimeSyncs.delete(sceneId);
      const state = useStageStore.getState();
      if (state.stage?.id !== stageId) return;
      const scene = state.scenes.find((candidate) => candidate.id === sceneId);
      if (!scene || scene.content.type !== 'pbl') return;
      void preparePBLScenesForDocumentPersistence(stageId, [scene]).catch((error) => {
        log.warn(`Saving the PBL progress of ${sceneId} failed:`, error);
      });
    }, LEARNER_RUNTIME_SYNC_DELAY_MS),
  );
}

const DOCUMENT_CHANGE_KINDS = new Set<PendingChange['kind']>([
  'scene',
  'structure',
  'stage',
  'outline',
]);

// Refusal blocks only the course document. Chat runtime and the local
// reading position have independent destinations and retry bookkeeping.
function hasIndependentChanges() {
  return pendingChanges.has('chats') || pendingChanges.has('currentScene');
}

function writableChanges() {
  const changes = new Map(pendingChanges);
  if (session.refusal) {
    for (const [key, entry] of changes)
      if (DOCUMENT_CHANGE_KINDS.has(entry.change.kind)) changes.delete(key);
  }
  return changes;
}

function markPendingChanges(stageId: string | undefined, ...changes: PendingChange[]): void {
  if (!stageId || isStageDeleted(stageId)) return;
  if (changes.some((change) => DOCUMENT_CHANGE_KINDS.has(change.kind))) documentEditClock += 1;
  if (isServerGeneratingStage(stageId)) {
    for (const change of changes) {
      if (change.kind !== 'scene') continue;
      learnerChangedScenes.add(change.sceneId);
      syncLearnerRuntime(stageId, change.sceneId);
    }
    changes = changes.filter((change) => !DOCUMENT_CHANGE_KINDS.has(change.kind));
    if (changes.length === 0) return;
  }
  if (pendingStageId !== stageId) resetPendingChanges(stageId);
  const state = useStageStore.getState();
  if (state.stage?.id === stageId) rememberDraft(session, state.stage, state.scenes);
  for (const change of changes) {
    if (session.refusal && change.kind === 'scene') syncLearnerRuntime(stageId, change.sceneId);
    pendingRevision += 1;
    pendingChanges.set(pendingChangeKey(change), { change, revision: pendingRevision });
  }
  schedulePendingSave();
}

/**
 * Persistence seam for production code that must use the raw Zustand
 * setState API. Normal store actions mark their own logical changes.
 */
export function markStagePersistenceDirty(changes: PendingChange[]): void {
  markPendingChanges(useStageStore.getState().stage?.id, ...changes);
}

/**
 * Drop any pending persistence work for a deleted stage. Called by the stage
 * deletion path (which marks the deletion first, bumping the stage's deletion
 * epoch — see `lib/utils/deleted-stages.ts`) so a mutation still sitting in
 * the debounce window cannot flush after the delete and resurrect the removed
 * document. Work already outside the pending map — an in-flight flush round's
 * snapshot and the departing-stage snapshot held by `setStage` — is fenced by
 * the deletion-epoch checks in `persistDirtySnapshot` and the storage layer
 * instead.
 */
export function discardPendingStageChanges(stageId: string): void {
  if (pendingStageId === stageId) resetPendingChanges();
}

/**
 * Whether this browser holds a stage-level edit (the roster included) not yet
 * written, queued or in flight: a server read must not overwrite it.
 */
export function hasUnsavedStageEdit(stageId: string): boolean {
  return snapshotPendingStageChangesForDeletion(stageId).some((change) => change.kind === 'stage');
}

/** Who teaches a course: the two stage fields a roster write sets. */
export interface StageRosterValue {
  readonly agentIds?: readonly string[];
  readonly generatedAgentConfigs?: readonly GeneratedAgentConfig[];
}

function rosterOfStage(stage: Stage): StageRosterValue {
  return {
    ...(stage.agentIds ? { agentIds: stage.agentIds } : {}),
    ...(stage.generatedAgentConfigs ? { generatedAgentConfigs: stage.generatedAgentConfigs } : {}),
  };
}

/**
 * Per course, the roster this browser last knew the server to hold: the base
 * of the roster three-way merge in the freshness sync. A server roster that
 * differs from it while the shown roster still equals it is a remote change
 * the classroom takes (even with other stage edits pending, so their flush
 * carries it); a shown roster that differs from it is a local edit, kept.
 * Recorded by the sync (when it first sees the course and whenever it applies
 * or confirms a server roster) and here, after a save that wrote the stage.
 */
const serverRosterBase = new Map<string, StageRosterValue>();

export function recordServerRosterBase(stageId: string, roster: StageRosterValue): void {
  serverRosterBase.set(stageId, roster);
}

export function forgetServerRosterBase(stageId: string): void {
  serverRosterBase.delete(stageId);
}

export function serverRosterBaseOf(stageId: string): StageRosterValue | undefined {
  return serverRosterBase.get(stageId);
}

/**
 * Whether a write that includes the stage is on the wire now: a flush round
 * that carries the stage or writes the whole document, or a whole-document
 * save. Its payload was captured when it started, so a roster or a name applied
 * locally now would not be in it.
 */
export function isStageWriteInFlight(stageId: string): boolean {
  if (wholeDocumentSavesInFlight.has(stageId)) return true;
  const round = flushInFlight?.stageId === stageId ? flushInFlight : null;
  return round !== null && (round.dirtySnapshot.has('stage') || roundWritesWholeDocument(round));
}

/**
 * Whether a server copy of this scene must stay out of the store for now,
 * because this browser holds work on it that is not on the server yet. Taking
 * the copy would discard the edit on screen, and the queued save, which reads
 * the store when it starts, would then write the copy over the edit.
 *
 * Covers the scene's own edit, queued or on the wire, and a save on the wire that
 * writes the whole document from a snapshot, which replaces every scene and moves
 * their revisions when it lands. A whole-document change that is only QUEUED does
 * not count: see `hasQueuedWholeDocumentChange`.
 */
export function hasUnsavedSceneEdit(stageId: string, sceneId: string): boolean {
  if (wholeDocumentSavesInFlight.has(stageId) || hasLearnerSceneChange(stageId, sceneId)) {
    return true;
  }
  const key = pendingChangeKey({ kind: 'scene', sceneId });
  if (keepaliveSentRevisions.has(key)) return true;
  const round = flushInFlight?.stageId === stageId ? flushInFlight : null;
  if (round && (roundWritesWholeDocument(round) || round.dirtySnapshot.has(key))) return true;
  return pendingStageId === stageId && pendingChanges.has(key);
}

/**
 * Whether a structural or outline change waits in the debounce. Its flush saves
 * the store's scene list as the whole document and deletes every stored scene
 * absent from it, so remote scenes must keep reaching the store until the flush
 * captures it, on top of the local list and order.
 */
export function hasQueuedWholeDocumentChange(stageId: string): boolean {
  return (
    pendingStageId === stageId && (pendingChanges.has('structure') || pendingChanges.has('outline'))
  );
}

/**
 * Snapshot the logical changes a deletion is about to throw away: everything
 * still queued for the stage plus the in-flight flush round's dirt (whose
 * write the deletion fence will drop). Taken by the deletion path BEFORE the
 * deletion is marked, so a deletion that fails while the document still
 * exists can hand the snapshot back to `restorePendingStageChanges` — without
 * it, the pre-delete edits would silently live only in memory.
 *
 * A direct aggregate save (`saveToStorage`) in flight at this moment is
 * invisible here — it runs outside the pending map and the flush round.
 * `restorePendingStageChanges` closes that gap by re-marking the full
 * aggregate on top of this snapshot.
 */
export function snapshotPendingStageChangesForDeletion(stageId: string): PendingChange[] {
  const byKey = new Map<string, PendingChange>();
  if (flushInFlight?.stageId === stageId) {
    for (const { change } of flushInFlight.dirtySnapshot.values()) {
      byKey.set(pendingChangeKey(change), change);
    }
  }
  if (pendingStageId === stageId) {
    for (const { change } of pendingChanges.values()) {
      byKey.set(pendingChangeKey(change), change);
    }
  }
  return [...byKey.values()];
}

/**
 * Recovery path for a deletion that failed before removing the document:
 * put the discarded persistence work back on the retry path so it reaches
 * durability again through the normal scheduler. Only meaningful after the
 * deleted flag was lifted; no-ops when the store has since moved to another
 * stage (the departing-stage snapshot owns that world).
 *
 * The recovery set is the snapshot descriptors UNION a full re-mark of the
 * aggregate. The snapshot only sees scheduler-tracked dirt — the pending map
 * plus an in-flight flush round's descriptors. Direct aggregate saves
 * (`saveToStorage`: generation completion, server-restore hydration) are
 * tracked in neither: when the deletion epoch fences one mid-flight, its
 * content survives only in memory with no descriptor anywhere to restore,
 * and without a re-mark a later reload would lose it. Re-marking every
 * logical unit of the aggregate is the one recovery that cannot miss such
 * content: the next flush recaptures the CURRENT store state under the
 * CURRENT epoch, and that state necessarily contains whatever the fenced
 * aggregate save carried. The same recapture also covers edits attempted
 * DURING the deletion window (refused by `markPendingChanges`, hence in no
 * snapshot) — they, too, live in the current store state. Cost: one full
 * re-persist after a failed deletion, a rare path priced for correctness.
 *
 * Epoch note: the failed delete bumped the stage's deletion epoch, so every
 * write captured before it is permanently stale. Restoring here is still
 * safe: this function re-queues change DESCRIPTORS — the next flush round
 * captures a fresh snapshot of the CURRENT store state under the CURRENT
 * epoch. It never replays the pre-delete data capture, so the restored dirt
 * cannot be dropped as epoch-stale.
 */
export function restorePendingStageChanges(
  stageId: string,
  changes: readonly PendingChange[],
): void {
  const state = useStageStore.getState();
  if (state.stage?.id !== stageId) return;
  const fullAggregateRemark: PendingChange[] = [
    { kind: 'structure' },
    { kind: 'stage' },
    { kind: 'outline' },
    { kind: 'currentScene' },
    { kind: 'chats' },
    ...state.scenes.map((scene): PendingChange => ({ kind: 'scene', sceneId: scene.id })),
  ];
  markPendingChanges(stageId, ...changes, ...fullAggregateRemark);
}

/** The empty store shape shared by every reset path. */
function clearedStageState() {
  return {
    stage: null,
    scenes: [],
    currentSceneId: null,
    chats: [],
    chatSnapshot: { sessions: [], restoreMarker: null },
    outlines: [],
    generationComplete: false,
    generationStatus: 'idle' as const,
    failedOutlines: [],
    generatingOutlines: [],
    generationInterrupted: false,
  };
}

/**
 * Evict a deleted stage from the in-memory store. Called by the deletion path
 * after the cascade succeeds: a warm store would otherwise keep rendering the
 * deleted classroom from memory — `loadFromStorage` short-circuits on it, the
 * server-restore path never runs, and every edit is silently dropped (the
 * back-button-to-a-deleted-classroom trap). No-ops when the store has since
 * moved to another stage.
 */
export function clearStoreForDeletedStage(stageId: string): void {
  // The course is gone whichever one the store is showing.
  if (isStageDeleted(stageId)) useCourseTimeline.getState().clearCourse(stageId);
  if (useStageStore.getState().stage?.id !== stageId) return;
  // Re-check the deleted flag at eviction time: if a same-id restore
  // completed (and unmarked the deletion) inside the cascade-tail window,
  // the warm state is the RESTORED classroom, not the deleted ghost —
  // clearing it would discard the restore and its post-restore edits.
  if (!isStageDeleted(stageId)) return;
  // Evict WITHOUT claiming a new load token (unlike clearStore): a load that
  // is parked on this very cascade's settlement — the mid-deletion warm
  // branch in `loadFromStorage` — must remain the current load so it can run
  // the cold reload that hands the emptied route to the server-restore path.
  // Ghost re-materialization by an in-flight load is prevented by the
  // read-side isStageDeleted re-checks before its store writes, not by token
  // invalidation.
  resetPendingChanges();
  useStageStore.setState(clearedStageState());
  log.info('Evicted deleted stage from the store:', stageId);
}

export function claimStageSceneLoadToken(): StageSceneLoadToken {
  latestStageSceneLoadToken += 1;
  return latestStageSceneLoadToken;
}

export function isCurrentStageSceneLoadToken(token: StageSceneLoadToken): boolean {
  return token === latestStageSceneLoadToken;
}

type ToolbarState = 'design' | 'ai';

function mergeSceneContentForUpdate(
  current: SceneContent,
  incoming: SceneContent | undefined,
): SceneContent | undefined {
  if (!incoming) return incoming;
  if (current.type !== 'pbl' || incoming.type !== 'pbl') return incoming;
  const currentPBL = current as PBLContent;
  const incomingPBL = incoming as PBLContent;
  return {
    ...currentPBL,
    ...incomingPBL,
    ...(incomingPBL.projectV2 || !currentPBL.projectV2 ? {} : { projectV2: currentPBL.projectV2 }),
  };
}

interface StageState {
  // Stage info
  stage: Stage | null;

  // Scenes
  scenes: Scene[];
  currentSceneId: string | null;

  // Chats
  chats: ChatSession[];
  chatSnapshot: ChatStorageSnapshot;

  // Mode
  mode: StageMode;

  // UI state
  toolbarState: ToolbarState;

  // Transient generation state (not persisted)
  generatingOutlines: SceneOutline[];

  // Persisted outlines (pending ones show as placeholders)
  outlines: SceneOutline[];

  // Persisted (with outlines): true once generation finished for this stage,
  // so an edited finished deck shows no pending outlines.
  generationComplete: boolean;

  /**
   * Viewer-facing ownership facts resolved from the stage-meta sidecar (the
   * reference's classroom access fields). Defaults are the upstream single-user
   * ones — `isOwner: true`, `readOnly: false` — so a course that was never
   * probed (no server sidecar row) stays editable exactly as before; the
   * sidecar probe overrides them when it answers. These are viewer-scoped and
   * deliberately NOT persisted with the document.
   */
  isOwner: boolean;
  readOnly: boolean;

  /**
   * Who produced the current outline ('client' absent / 'server-job'), written
   * by the workbench stage-freshness sync's delegated initial read. Absent
   * from the host's original store; the reference carries it so a server-owned
   * course can be told apart from a client-authored one.
   */
  outlineProducer: DocumentProducer | null;
  /** The producing job's handle (a generation run's id for a course a run generates). */
  outlineProducerRef: string | null;
  /**
   * The course's generation run has not completed: the course is read-only
   * (no editing, no Pro mode) until it does.
   */
  courseGenerating: boolean;
  /**
   * The course's pending outlines will never be produced: it was generated in
   * the browser before generation moved to the server (or its run is gone),
   * and nothing resumes it. They show as interrupted, not as generating.
   */
  generationInterrupted: boolean;

  // Transient generation tracking (not persisted)
  generationStatus: 'idle' | 'generating' | 'paused' | 'completed' | 'error';
  failedOutlines: SceneOutline[];

  // Workbench canvas-freshness projections. The stage-freshness sync
  // (`lib/workbench/use-workbench-session.ts`) records the manifest this browser
  // has actually rendered (`serverManifestByStage`). `stageSyncRequest` moves
  // whenever a save of the course finishes, so a sync that left scenes alone
  // for that save can read them again without waiting for its next signal.
  serverManifestByStage: Record<string, StageManifest>;
  stageSyncRequest: number;

  // Actions
  setStage: (stage: Stage) => void;
  setScenes: (scenes: Scene[]) => void;
  addScene: (scene: Scene) => void;
  insertSceneAfter: (anchorSceneId: string, scene: Scene) => void;
  updateScene: (sceneId: string, updates: ScenePatch) => void;
  /**
   * Hold what a canvas measured from a scene's layout (text auto-height), not
   * something anyone changed. Unlike `updateScene` this queues no save and does
   * not count as an unsaved edit: the value differs per browser and is measured
   * again on every render, and saving it would write this tab's whole copy of
   * the scene over whatever the server holds now, with no user input. The next
   * real save of the scene carries it.
   */
  updateSceneMeasurement: (sceneId: string, content: Scene['content']) => void;
  deleteScene: (sceneId: string) => void;
  setCurrentSceneId: (sceneId: string | null) => void;
  /** Land an undo or redo: only what the step changed is marked for saving. */
  applyCourseTimelineStep: (step: AppliedTimelineStep) => void;
  setChats: (chats: ChatSession[]) => void;
  setMode: (mode: StageMode) => void;
  setToolbarState: (state: ToolbarState) => void;
  /**
   * Replace the roster. `fromServer`: the server already holds it (the
   * freshness sync read it back), so the classroom follows it without the
   * write a local edit makes; `agentIds` then comes along with it.
   */
  setStageAgents: (
    configs: GeneratedAgentConfig[],
    options?: { readonly fromServer?: boolean; readonly agentIds?: string[] },
  ) => void;
  setOutlines: (outlines: SceneOutline[]) => void;
  setGenerationComplete: (complete: boolean) => void;
  /**
   * Apply the stage-meta sidecar's per-viewer facts. `readOnly` follows the
   * reference's classroom rule: a visitor who is not the owner gets a
   * read-only classroom.
   */
  setViewerAccess: (access: { isOwner: boolean }) => void;

  // Getters
  getCurrentScene: () => Scene | null;
  getSceneById: (sceneId: string) => Scene | null;
  getSceneIndex: (sceneId: string) => number;

  // Storage
  saveToStorage: () => Promise<boolean>;
  loadFromStorage: (
    stageId: string,
    loadToken?: StageSceneLoadToken,
    nativeChat?: boolean,
  ) => Promise<void>;
  clearStore: () => void;
}

function scenesWithPatch(scenes: Scene[], sceneId: string, updates: ScenePatch): Scene[] {
  return scenes.map((scene) => {
    if (scene.id !== sceneId) return scene;
    const content = mergeSceneContentForUpdate(scene.content, updates.content) ?? scene.content;
    // Rebind `type` to the merged content's kind (a type-only patch can no
    // longer desync the discriminant from the content).
    return makeScene({ ...scene, ...updates }, content);
  });
}

function isDeckComplete({
  outlines,
  scenes,
  failedOutlines,
}: Pick<StageState, 'outlines' | 'scenes' | 'failedOutlines'>): boolean {
  return (
    outlines.length > 0 &&
    failedOutlines.length === 0 &&
    outlines.every((o) => scenes.some((s) => s.order === o.order))
  );
}

type StagePersistenceSnapshot = Pick<
  StageState,
  | 'stage'
  | 'scenes'
  | 'currentSceneId'
  | 'chats'
  | 'chatSnapshot'
  | 'outlines'
  | 'generationComplete'
>;

function persistenceSnapshot(state: StageState): StagePersistenceSnapshot {
  const { stage, scenes, currentSceneId, chats, chatSnapshot, outlines, generationComplete } =
    state;
  return { stage, scenes, currentSceneId, chats, chatSnapshot, outlines, generationComplete };
}

function bindSavedChats(stageId: string, snapshot: ChatStorageSnapshot, chats: ChatSession[]) {
  const current = useStageStore.getState();
  if (current.stage?.id !== stageId) return;
  if (snapshot.managedTypes) {
    // A later edit retains its own pending revision and must diff against
    // this commit. A reload replaces the snapshot and invalidates this write.
    if (current.chatSnapshot !== snapshot) return;
  } else if (
    current.chats !== chats ||
    current.chatSnapshot.managedTypes ||
    current.chatSnapshot.learnerKey !== snapshot.learnerKey
  ) {
    return;
  }
  useStageStore.setState({ chatSnapshot: savedChatSnapshot(snapshot, chats) });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function persistDirtySnapshot(
  stageId: string,
  dirtySnapshot: ReadonlyMap<string, PendingEntry>,
  snapshot: StagePersistenceSnapshot,
  capturedEpoch: number,
): Promise<Set<string> | StaleDroppedSave | 'chats-dropped'> {
  if (!snapshot.stage) return new Set();
  // A stale capture is dropped, not retried: this covers snapshots that
  // escaped `discardPendingStageChanges` because they already left the
  // pending map (an in-flight flush round, or the departing-stage retry in
  // setStage). `capturedEpoch` is the deletion epoch recorded when `snapshot`
  // was taken; a deletion after that moment permanently invalidates this
  // write, even if a same-id restore has since lifted the deleted flag.
  if (isStageWriteStale(stageId, capturedEpoch)) return 'stale-dropped';
  const { saveStageDataIncremental } = await loadStageStorageModule();
  const result = await saveStageDataIncremental(
    stageId,
    [...dirtySnapshot.values()].map(({ change }) => change),
    {
      stage: snapshot.stage,
      scenes: snapshot.scenes,
      currentSceneId: snapshot.currentSceneId,
      chats: snapshot.chats,
      chatSnapshot: snapshot.chatSnapshot,
      outline: {
        outlines: snapshot.outlines,
        generationComplete: snapshot.generationComplete,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    },
    capturedEpoch,
  );
  // A stale drop persisted nothing, and also leaves nothing to retry: the
  // fence is permanent for this capture (the deletion epoch outlives any
  // restore). What a failed delete restores is scoped to what the deletion
  // path snapshotted — the pending map plus an in-flight flush round's dirt;
  // a departing-stage snapshot is outside that capture and is dropped by
  // design (navigation is not a durability barrier — see setStage).
  // The status is PROPAGATED, not folded into an
  // empty failure set, because callers must be able to tell "verified write"
  // from "fenced drop": success bookkeeping (the chatSnapshot rebind in
  // startFlushRound) after a drop would bind the baseline to chats that never
  // landed. Pending-map handling may still treat a drop as "no failures" —
  // the revision guards keep any restored (re-queued) descriptors, since
  // restores mint fresh revisions.
  if (result === 'stale-dropped' || result === 'chats-dropped') return result;
  return new Set((result?.failedChanges ?? []).map(pendingChangeKey));
}

const useStageStoreBase = create<StageState>()((set, get) => ({
  // Initial state
  stage: null,
  scenes: [],
  currentSceneId: null,
  chats: [],
  chatSnapshot: { sessions: [], restoreMarker: null },
  mode: 'playback',
  toolbarState: 'ai',
  generatingOutlines: [],
  outlines: [],
  generationComplete: false,
  outlineProducer: null,
  outlineProducerRef: null,
  courseGenerating: false,
  generationInterrupted: false,
  isOwner: true,
  readOnly: false,
  generationStatus: 'idle' as const,
  failedOutlines: [],
  serverManifestByStage: {},
  stageSyncRequest: 0,

  // Actions
  setStage: (stage) => {
    claimStageSceneLoadToken();
    const departingState = get();
    if (
      departingState.stage?.id &&
      pendingStageId === departingState.stage.id &&
      pendingChanges.size > 0 &&
      (!session.refusal || hasIndependentChanges())
    ) {
      const writer = session;
      const departingStageId = departingState.stage.id;
      const departingDirty = writableChanges();
      const departingSnapshot = persistenceSnapshot(departingState);
      // The deletion epoch travels with the snapshot: a deletion during the
      // retry window permanently invalidates both attempts, even if a
      // same-id restore lands before the retry fires.
      const departingEpoch = stageDeletionEpoch(departingStageId);
      /**
       * Navigation is intentionally not a durability barrier. The immutable
       * departing snapshot is attempted immediately, retried once after a
       * short delay, then logged and dropped so it cannot leak into the next
       * document or block navigation indefinitely.
       */
      void trackWholeDocumentSave(
        departingStageId,
        (async () => {
          let lastFailedKeys = new Set<string>();
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const result = await persistDirtySnapshot(
                departingStageId,
                departingDirty,
                departingSnapshot,
                departingEpoch,
              );
              // A fenced drop has nothing to retry: the deletion epoch outlives
              // any restore, so the retry would be dropped identically. This
              // departing snapshot is NOT covered by the deletion path's
              // failed-delete restore (that restore is scoped to the pending
              // map and an in-flight flush round, which this dirt already
              // left) — on a failed delete it is fenced and dropped, an
              // accepted consequence of navigation not being a durability
              // barrier.
              if (result === 'stale-dropped' || result === 'chats-dropped') return;
              lastFailedKeys = result;
              if (lastFailedKeys.size === 0) return;
            } catch (error) {
              if (isSizingUpgradeError(error)) {
                noticeIfRefused(departingStageId, error, writer);
                for (const [key, entry] of departingDirty)
                  if (DOCUMENT_CHANGE_KINDS.has(entry.change.kind)) departingDirty.delete(key);
                if (!departingDirty.size) return;
                continue;
              }
              if (attempt === 1) throw error;
            }
            await delay(DEPARTING_STAGE_RETRY_DELAY_MS);
          }
          log.warn(
            `Departing stage ${departingStageId} dropped failed changes after one retry: ${[...lastFailedKeys].join(', ')}`,
          );
        })(),
      ).catch((error) => {
        log.error(
          `Failed to flush departing stage ${departingStageId} after one retry; changes were dropped:`,
          error,
        );
      });
    }
    resetPendingChanges(stage.id);
    set({
      stage,
      scenes: [],
      currentSceneId: null,
      chats: [],
      chatSnapshot: { sessions: [], restoreMarker: null },
      generationComplete: false,
    });
    markPendingChanges(stage.id, { kind: 'structure' }, { kind: 'stage' });
  },

  setScenes: (scenes) => {
    // Funnel through migrateScene so any incoming slide content lacking
    // a schemaVersion (API / snapshot / legacy) is normalized once at
    // the store boundary.
    const migrated = scenes.map(migrateScene);
    const previousCurrentSceneId = get().currentSceneId;
    const currentSceneId =
      !previousCurrentSceneId && migrated.length > 0 ? migrated[0].id : previousCurrentSceneId;
    set({ scenes: migrated, currentSceneId });
    markPendingChanges(
      get().stage?.id,
      { kind: 'structure' },
      ...(currentSceneId !== previousCurrentSceneId
        ? ([{ kind: 'currentScene' }] as PendingChange[])
        : []),
    );
  },

  addScene: (scene) => {
    const currentStage = get().stage;
    // Ignore scenes from different stages (prevents race condition during generation)
    if (!currentStage || scene.stageId !== currentStage.id) {
      log.warn(
        `Ignoring scene "${scene.title}" - stageId mismatch (scene: ${scene.stageId}, current: ${currentStage?.id})`,
      );
      return;
    }
    // Before anything else: a scene whose media was stored while it was still
    // being built carries placeholders that already have allocated ids waiting
    // for them. Applying them here, ahead of the structure mark below, is what
    // keeps the placeholder out of the scene's very first save.
    reconcileSceneMediaAllocations(scene);
    const scenes = [...get().scenes, migrateScene(scene)];
    // Remove the matching outline from generatingOutlines (match by order)
    const generatingOutlines = get().generatingOutlines.filter((o) => o.order !== scene.order);
    // Auto-switch from pending page to the newly generated scene
    const shouldSwitch = get().currentSceneId === PENDING_SCENE_ID;
    set({
      scenes,
      generatingOutlines,
      ...(shouldSwitch ? { currentSceneId: scene.id } : {}),
    });
    markPendingChanges(
      currentStage.id,
      { kind: 'structure' },
      ...(shouldSwitch ? ([{ kind: 'currentScene' }] as PendingChange[]) : []),
    );
  },

  insertSceneAfter: (anchorSceneId, scene) => {
    // Pro mode slide management entry point — inserts after the anchor and
    // rebalances `order` so PPTX export / array position stay consistent.
    // Regeneration is gated by the regen lease, so no outline matcher is
    // racing us here; cross-tab `order` collisions are last-write-wins.
    const currentStage = get().stage;
    if (!currentStage || scene.stageId !== currentStage.id) {
      log.warn(
        `insertSceneAfter ignored "${scene.title}" - stageId mismatch (scene: ${scene.stageId}, current: ${currentStage?.id})`,
      );
      return;
    }
    const current = get().scenes;
    const anchorIndex = current.findIndex((s) => s.id === anchorSceneId);
    const insertIndex = anchorIndex < 0 ? current.length : anchorIndex + 1;
    const migrated = migrateScene(scene);
    const next = [...current.slice(0, insertIndex), migrated, ...current.slice(insertIndex)];
    const rebalanced = next.map((s, i) => (s.order === i + 1 ? s : { ...s, order: i + 1 }));
    set({ scenes: rebalanced });
    markPendingChanges(currentStage.id, { kind: 'structure' });
  },

  updateScene: (sceneId, updates) => {
    set({ scenes: scenesWithPatch(get().scenes, sceneId, updates) });
    markPendingChanges(get().stage?.id, { kind: 'scene', sceneId });
  },

  updateSceneMeasurement: (sceneId, content) => {
    set({ scenes: scenesWithPatch(get().scenes, sceneId, { content }) });
  },

  deleteScene: (sceneId) => {
    // A deck that is complete right now (every outline has a scene) stays
    // complete after a deletion. Capture that BEFORE removing the scene so the
    // completion (end) page survives even for decks whose
    // generationComplete flag was never recorded — e.g. generated before the
    // flag existed, or edited without a reload so loadFromStorage's self-heal
    // never ran. Without this, the deletion breaks the scenes===outlines count
    // and the "Course complete" page disappears.
    const state = get();
    const wasComplete = !state.generationComplete && isDeckComplete(state);

    const scenes = state.scenes.filter((scene) => scene.id !== sceneId);
    const currentSceneId = get().currentSceneId;
    const provisionalAfter = state.stage ? { stage: state.stage, scenes } : null;
    const beforeRefs = collectStageAssetRefs(
      state.stage ? { stage: state.stage, scenes: state.scenes } : null,
    );
    const afterRefs = collectStageAssetRefs(provisionalAfter);
    const detachedRefs = new Set(
      [...beforeRefs.referenced].filter((ref) => !afterRefs.referenced.has(ref)),
    );
    let nextStage = state.stage;
    if (nextStage?.videoManifest && detachedRefs.size > 0) {
      const nextManifest = Object.fromEntries(
        Object.entries(nextStage.videoManifest).filter(([ref]) => !detachedRefs.has(ref)),
      );
      if (Object.keys(nextManifest).length !== Object.keys(nextStage.videoManifest).length) {
        nextStage = { ...nextStage, videoManifest: nextManifest };
      }
    }

    // If deleted scene was current, select next or previous
    if (currentSceneId === sceneId) {
      const index = get().getSceneIndex(sceneId);
      const newIndex = index < scenes.length ? index : scenes.length - 1;
      set({
        stage: nextStage,
        scenes,
        currentSceneId: scenes[newIndex]?.id || null,
      });
    } else {
      set({ stage: nextStage, scenes });
    }

    if (wasComplete) get().setGenerationComplete(true);

    markPendingChanges(
      get().stage?.id,
      { kind: 'structure' },
      ...(nextStage !== state.stage ? ([{ kind: 'stage' }] as PendingChange[]) : []),
      ...(currentSceneId === sceneId ? ([{ kind: 'currentScene' }] as PendingChange[]) : []),
    );
  },

  setCurrentSceneId: (sceneId) => {
    // A selection names elements by id, and ids can repeat across pages. Carried over,
    // it would open the next page's element for editing before its content arrives.
    if (sceneId !== get().currentSceneId) {
      const canvas = useCanvasStore.getState();
      if (canvas.activeElementIdList.length > 0) canvas.setActiveElementIdList([]);
      if (canvas.editingElementId) canvas.setEditingElementId('');
    }
    set({ currentSceneId: sceneId });
    markPendingChanges(get().stage?.id, { kind: 'currentScene' });
  },

  applyCourseTimelineStep: (step) => {
    const previousSceneId = get().currentSceneId;
    set({ scenes: step.scenes, stage: step.stage, currentSceneId: step.currentSceneId });
    markPendingChanges(
      step.stage?.id,
      ...step.changedSceneIds.map((sceneId): PendingChange => ({ kind: 'scene', sceneId })),
      ...(step.structureChanged ? ([{ kind: 'structure' }] as PendingChange[]) : []),
      ...(step.stageChanged ? ([{ kind: 'stage' }] as PendingChange[]) : []),
      ...(step.currentSceneId !== previousSceneId
        ? ([{ kind: 'currentScene' }] as PendingChange[])
        : []),
    );
  },

  setChats: (chats) => {
    const { chatSnapshot, chats: previous } = get();
    set({ chats });
    if (chatSnapshot.managedTypes && chatSavingUnavailable(chatSnapshot)) return;
    if (onlyUnmanagedChatsChanged(chatSnapshot, previous, chats)) return;
    markPendingChanges(get().stage?.id, { kind: 'chats' });
  },

  setMode: (mode) => {
    const previousMode = get().mode;
    set({ mode });

    if (previousMode === 'edit' && mode !== 'edit') {
      useCanvasStore.getState().resetCanvasState();
    }
  },

  setToolbarState: (toolbarState) => set({ toolbarState }),

  setStageAgents: (configs, options) => {
    const stage = get().stage;
    if (!stage) return;
    set({
      stage: {
        ...stage,
        generatedAgentConfigs: configs,
        ...(options?.agentIds ? { agentIds: options.agentIds } : {}),
      },
    });
    // The roster is part of the stage document — persistence rides the shared
    // pending-change scheduler like every other stage mutation. The registry
    // and selection updates below are synchronous in-memory mirrors only. A
    // roster read back from the server is already stored: no write.
    if (!options?.fromServer) markPendingChanges(stage.id, { kind: 'stage' });
    applyGeneratedAgentsToRegistry(stage.id, configs);
    // Selection mirror honors provenance (same semantics as
    // restoreAgentSelection): a stage-derived selection tracks the roster
    // wholesale; a user's explicit auto choice is handled by cases below. A
    // user-set preset selection steps aside for the course's own roster and
    // is kept for when no roster applies.
    const settings = useSettingsStore.getState();
    const nextRosterIds = configs.map((a) => a.id);
    if (nextRosterIds.length === 0 && settings.presetAgentChoice.length > 0) {
      // The roster the kept choice stepped aside for is gone: same as loading
      // a course without a roster.
      settings.setAgentMode('preset');
      settings.setSelectedAgentIds(settings.presetAgentChoice);
      settings.setAgentSelectionIsUserSet(true);
      settings.setPresetAgentChoice([]);
    } else if (!settings.agentSelectionIsUserSet) {
      settings.setSelectedAgentIds(nextRosterIds);
    } else if (settings.agentMode === 'preset') {
      if (nextRosterIds.length > 0) {
        settings.setPresetAgentChoice(settings.selectedAgentIds);
        settings.setAgentMode('auto');
        settings.setSelectedAgentIds(nextRosterIds);
        settings.setAgentSelectionIsUserSet(false);
      }
    } else if (settings.agentMode === 'auto') {
      // The AgentBar's auto toggle snapshots the whole roster as the user's
      // selection, so "selection === pre-edit full roster" means the intent
      // was "everyone", not "this exact subset" — keep tracking the roster
      // wholesale (newcomers included). A genuine subset is only narrowed:
      // departed agents are dropped, newcomers are never auto-selected.
      const previousRosterIds = new Set((stage.generatedAgentConfigs ?? []).map((a) => a.id));
      const selectionWasFullRoster =
        settings.selectedAgentIds.length > 0 &&
        settings.selectedAgentIds.length === previousRosterIds.size &&
        settings.selectedAgentIds.every((id) => previousRosterIds.has(id));
      const rosterIds = new Set(nextRosterIds);
      const retained = selectionWasFullRoster
        ? nextRosterIds
        : settings.selectedAgentIds.filter((id) => rosterIds.has(id));
      if (retained.length === 0) {
        // Narrowed to nothing (every pick left the roster, or the roster was
        // rebuilt). `restoreAgentSelection` refuses an empty user-set
        // selection (`length > 0` gate) and falls back to the stage-derived
        // full roster — mirror that here instead of running the classroom
        // with zero agents until reload.
        settings.setSelectedAgentIds(nextRosterIds);
        settings.setAgentSelectionIsUserSet(false);
      } else if (
        retained.length !== settings.selectedAgentIds.length ||
        retained.some((id, index) => id !== settings.selectedAgentIds[index])
      ) {
        settings.setSelectedAgentIds(retained);
      }
    }
  },

  setOutlines: (outlines) => {
    set({ outlines });
    markPendingChanges(get().stage?.id, { kind: 'outline' });
  },

  setGenerationComplete: (generationComplete) => {
    set({ generationComplete });
    // Final scenes and the completion barrier commit in the same aggregate write.
    void get().saveToStorage();
  },

  setViewerAccess: ({ isOwner }) => {
    set({ isOwner, readOnly: !isOwner });
  },

  // Getters
  getCurrentScene: () => {
    const { scenes, currentSceneId } = get();
    if (!currentSceneId) return null;
    return scenes.find((s) => s.id === currentSceneId) || null;
  },

  getSceneById: (sceneId) => {
    return get().scenes.find((s) => s.id === sceneId) || null;
  },

  getSceneIndex: (sceneId) => {
    return get().scenes.findIndex((s) => s.id === sceneId);
  },

  // Storage methods. Returns true on a verified write so callers that gate on
  // durability (e.g. setGenerationComplete) can avoid recording state that
  // outruns the scene data.
  saveToStorage: () => {
    const active = get().stage?.id;
    if (active && pendingStageId !== active) resetPendingChanges(active);
    const writer = session;
    const run = async (): Promise<boolean> => {
      if (writer.refusal) {
        await flushStageSave().catch(() => undefined);
        return false;
      }
      const { stage, scenes, currentSceneId, chats, chatSnapshot, outlines, generationComplete } =
        get();
      if (!stage?.id) {
        log.warn('Cannot save: stage.id is required');
        return false;
      }
      // The run producing this course writes it; the server refuses anyone else.
      if (isServerGeneratingStage(stage.id)) return false;

      // Epoch captured with the state read above: a deletion during the PBL
      // preparation await below permanently invalidates this write.
      const capturedEpoch = stageDeletionEpoch(stage.id);
      rememberDraft(writer, stage, scenes);
      const pendingAtStart = new Map(pendingChanges);
      // Only the incremental flush advances a scoped chat baseline. Two saves
      // captured before the first commit cannot see each other's new chats,
      // so neither could reliably delete a chat omitted from the second.
      const scoped = chatSnapshot.managedTypes !== undefined;
      if (scoped) pendingAtStart.delete('chats');
      try {
        const persistedScenes = await preparePBLScenesForDocumentPersistence(stage.id, scenes);
        const { saveStageData } = await loadStageStorageModule();
        if (writer.refusal) return false;
        const result = await saveStageData(
          stage.id,
          {
            stage,
            scenes: persistedScenes,
            currentSceneId,
            ...(scoped ? { chats: null } : { chats, chatSnapshot }),
            outline: {
              outlines,
              generationComplete,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          },
          capturedEpoch,
        );

        // An epoch-stale drop persisted nothing: skip every piece of success
        // bookkeeping. The chatSnapshot must not rebind to a snapshot that
        // never landed, and the pending map must keep its dirt (the deletion
        // path owns its discard/restore). Report the write as not durable.
        if (result === 'stale-dropped') {
          log.info(`Save dropped by deletion fence for stage ${stage.id}; nothing persisted`);
          return false;
        }

        if (writer !== session || writer.refusal) return false;
        const failedKeys = new Set(
          (result === 'chats-dropped' ? [] : (result?.failedChanges ?? [])).map(pendingChangeKey),
        );
        // The server now holds the roster this save wrote.
        if (!failedKeys.has('stage')) recordServerRosterBase(stage.id, rosterOfStage(stage));
        if (
          failedKeys.has('chats') &&
          pendingStageId === stage.id &&
          !pendingChanges.has('chats') &&
          get().stage?.id === stage.id &&
          get().chats === chats
        ) {
          markPendingChanges(stage.id, { kind: 'chats' });
        }
        // Bind future saves to the exact chat snapshot this successful write
        // represented. Keep the restore marker unchanged: a stale no-op after a
        // restore must remain stale until the editor reloads.
        if (!scoped && result !== 'chats-dropped' && !failedKeys.has('chats')) {
          bindSavedChats(stage.id, chatSnapshot, chats);
        }
        if (pendingStageId === stage.id) {
          for (const [key, entry] of pendingAtStart) {
            if (!failedKeys.has(key) && pendingChanges.get(key)?.revision === entry.revision) {
              pendingChanges.delete(key);
            }
          }
          if (pendingChanges.size === 0) cancelScheduledSave();
          else schedulePendingSave();
        }

        if (scoped && pendingStageId === stage.id && pendingChanges.has('chats')) {
          await flushStageSave();
        }
        return true;
      } catch (error) {
        log.error('Failed to save to storage:', error);
        noticeIfRefused(stage.id, error, writer);
        return false;
      }
    };
    const stageId = get().stage?.id;
    // Tracked so an unload during the save knows a whole-document write is
    // still on its way (see writePendingChangesForUnload).
    return stageId ? trackWholeDocumentSave(stageId, run()) : run();
  },

  loadFromStorage: async (stageId, loadToken, nativeChat = false) => {
    try {
      const token = loadToken ?? claimStageSceneLoadToken();
      // Deletion handling keys on stage IDENTITY alone, deliberately BEFORE
      // any scene-count shortcut: a warm ghost of a deleted classroom with
      // zero scenes (a scene-less stage whose cascade failed after removing
      // the document, so the eviction never ran) is still a ghost. Skipping
      // the settlement handling for it would leave the ghost in the store
      // after the cold load finds nothing, and the classroom loader's
      // server-fallback gate (`!getCurrentStage()`) would then never restore
      // the route — the same silently-uneditable trap as the scened case.
      const currentState = get();
      if (currentState.stage?.id === stageId) {
        if (!isStageDeleted(stageId)) {
          // Skip the IndexedDB load if the store already has this stage with
          // scenes (e.g. navigated from generation-preview with fresh
          // in-memory data). A zero-scene warm copy is not worth keeping:
          // fall through to the cold load, which simply re-reads the document.
          if (currentState.scenes.length > 0) {
            log.info('Stage already loaded in memory, skipping IndexedDB load:', stageId);
            return;
          }
        } else {
          // While the deletion cascade is still unsettled, neither branch can
          // be taken yet: on failure the warm state (plus the pending dirt the
          // failure path restores) is the only copy of the pre-delete edits and
          // must be KEPT, while on success the ghost must be discarded for a
          // cold reload. Completing the load NOW would expose the classroom
          // inside that window — edits would be refused by markPendingChanges
          // (recovered only via the failure path's full-aggregate re-mark; on
          // success they are wiped with the eviction), and on success the
          // settlement eviction would blank an already-completed route with
          // nothing left to trigger a reload. So park until the outcome is
          // known, then branch.
          // No deadlock: this load holds no document lock while parked, and
          // the cascade never waits on a load to settle.
          if (isStageDeletionInFlight(stageId)) {
            log.info('Warm stage is mid-deletion; waiting for the cascade to settle:', stageId);
            await stageDeletionSettled(stageId);
            // Settlement can resolve long after the user navigated elsewhere;
            // the usual token discipline keeps this parked load from touching
            // the store the newer navigation now owns. (The success-path
            // eviction deliberately does NOT claim a token, so it cannot trip
            // this guard — see clearStoreForDeletedStage.)
            if (!isCurrentStageSceneLoadToken(token)) {
              log.info('Newer stage load started during deletion settlement, skipping:', stageId);
              return;
            }
            if (!isStageDeleted(stageId)) {
              // The deletion failed before removing the document and lifted the
              // flag: the warm state IS the live classroom again (the failure
              // path re-queued the discarded dirt before settling) — keep it.
              // Mirror of the success-path identity guard below: a tokenless
              // store writer (a database import applying another classroom)
              // can replace the stage during the park without claiming
              // the load token, and then there is no warm state of THIS stage
              // left to keep — fall through to the cold load instead of
              // reporting a classroom the store no longer holds as live.
              if (get().stage?.id === stageId) {
                log.info('Deletion failed; keeping warm stage state:', stageId);
                return;
              }
              log.info(
                'Deletion failed but the store no longer holds the parked stage; reloading:',
                stageId,
              );
            }
            // Deletion succeeded: the settlement eviction has cleared the warm
            // ghost (it runs synchronously before this microtask resumes).
            // Fall through to the settled-deleted handling below and run the
            // full cold load so the server-restore path can recover the route.
          }
          // The warm copy is a ghost of a DELETED classroom whose deletion has
          // SETTLED with the document removed (deletion evicts the store, but a
          // partially failed cascade — or any future caller — can leave one).
          // Short-circuiting here would starve the restore path: the classroom
          // loader's server-fallback gate checks `getCurrentStage()`, so a warm
          // ghost renders a fully editable classroom whose every edit is
          // silently dropped. Discard the ghost (without claiming a new load
          // token — the caller's token must stay current) and fall through to a
          // full load, which finds no local data and lets the server-restore
          // path run and lift the deletion. (Skipped when a failed deletion
          // lifted the flag above: the document still exists, so the cold load
          // below simply re-reads it.)
          if (isStageDeleted(stageId)) {
            log.info('Warm stage is deleted; discarding ghost and reloading:', stageId);
            if (get().stage?.id === stageId) {
              resetPendingChanges();
              set(clearedStageState());
            }
          }
        }
      }

      const { loadStageData } = await loadStageStorageModule();
      if (session.refusal && hasIndependentChanges()) {
        await settlePendingStageSave();
        if (!isCurrentStageSceneLoadToken(token)) return;
      }
      const data = await loadStageData(stageId, nativeChat);

      const outlinesRecord = data?.outline;
      const outlines = outlinesRecord?.outlines || [];
      const persistedComplete = outlinesRecord?.generationComplete ?? false;

      if (data) {
        // Normalize legacy slide content (missing schemaVersion) at the load
        // boundary, same as setScenes/addScene — IndexedDB snapshots predate
        // the schema field, so they must be migrated on the way in.
        const migrated = await hydratePBLScenesFromRuntime(stageId, data.scenes.map(migrateScene));
        if (!isCurrentStageSceneLoadToken(token)) {
          log.info('Newer stage load started during IndexedDB hydration, skipping load:', stageId);
          return;
        }
        const latestState = get();
        if (latestState.stage?.id === stageId && latestState.scenes.length > 0) {
          log.info('Stage appeared in memory during IndexedDB hydration, skipping load:', stageId);
          return;
        }
        // Read-side mirror of the write fence's "re-check immediately before
        // landing": in lock-free environments `loadStageData` can read the
        // document mid-cascade, before `deleteDocument` lands. Landing that
        // read would re-materialize a ghost of the deleted classroom (whose
        // edits `markPendingChanges` refuses) until the eviction blanks it.
        if (isStageDeleted(stageId)) {
          log.info('Stage was deleted during hydration, skipping load:', stageId);
          return;
        }

        // Self-heal decks generated before generationComplete was tracked: if
        // every outline already has a matching scene and none failed,
        // generation must have finished, so treat the deck as complete and
        // persist the flag. This keeps a slide the user deletes from a
        // pre-existing finished deck from showing as a pending outline.
        //
        // Matching is by `order`, as everywhere outlines meet scenes. For a
        // never-edited deck order is a faithful key; the only way it diverges
        // is Pro-mode insert/reorder, which is blocked while
        // outlines are still pending (see stage-mode edit gating), so an
        // interrupted deck cannot be edited into a false "all materialized".
        const inMemoryState = get();
        const failedOutlines =
          inMemoryState.stage?.id === stageId ? inMemoryState.failedOutlines : [];
        // A course a server job produces records its own completion.
        const serverProduced = outlinesRecord?.producer === 'server-job';
        const generationComplete =
          persistedComplete ||
          (!serverProduced &&
            isDeckComplete({
              outlines,
              scenes: migrated,
              failedOutlines,
            }));
        // Compute generatingOutlines from persisted outlines minus completed
        // scenes. Once generation is complete the deck is frozen for editing,
        // so an orphaned outline (e.g. from a deleted slide) must NOT surface
        // as a pending placeholder.
        const generatingOutlines = generationComplete
          ? []
          : outlines.filter((o) => !migrated.some((s) => s.order === o.order));
        resetKnownScenes(stageId);
        set({
          stage: data.stage,
          scenes: migrated,
          currentSceneId: resolveLoadedSceneId(data.currentSceneId, migrated, generatingOutlines),
          chats: data.chats,
          chatSnapshot: data.chatSnapshot ?? { sessions: [], restoreMarker: undefined },
          outlines,
          generationComplete,
          generatingOutlines,
          // Export readiness reads the failed outlines too; set them together so a
          // previous classroom's failures don't carry over.
          failedOutlines,
          // A course the browser was generating before generation moved to
          // the server: no run will produce the rest (a server job's course
          // is its job's to finish).
          generationInterrupted: generatingOutlines.length > 0 && !serverProduced,
          outlineProducer: outlinesRecord?.producer ?? null,
          outlineProducerRef: outlinesRecord?.producerRef ?? null,
          // `mode` is transient UI state, not persisted with the stage.
          // Reset to 'playback' on every load so SPA navigation between
          // classrooms doesn't carry Pro-mode state across — e.g. user
          // enters edit in A, navigates to B → B was inheriting
          // mode='edit'. Refresh already reset via initial store value;
          // this normalises the SPA path to match.
          mode: 'playback',
        });
        resetPendingChanges(stageId);
        recordServerCourseName(stageId, data.stage.name);
        // A course its generation run is still producing is read-only from
        // the moment it is shown (the classroom's run follower lifts it).
        if (
          !persistedComplete &&
          runIdOfCourse(outlinesRecord?.producer, outlinesRecord?.producerRef)
        ) {
          setServerGeneratingStage(stageId);
        } else if (isServerGeneratingStage(stageId)) {
          // No run to follow: nothing would ever lift the fence.
          setServerGeneratingStage(null);
        }
        if (generationComplete && !persistedComplete) void get().saveToStorage();
        log.info('Loaded from storage:', stageId);
      } else {
        log.warn('No data found for stage:', stageId);
      }
    } catch (error) {
      log.error('Failed to load from storage:', error);
      throw error;
    }
  },

  clearStore: () => {
    if (session.refusal && hasIndependentChanges()) kickPendingSave();
    claimStageSceneLoadToken();
    resetPendingChanges();
    set(clearedStageState());
    log.info('Store cleared');
  },
}));

export const useStageStore = createSelectors(useStageStoreBase);

// Whatever way a scene reached the store, this tab now knows of it: a whole-document
// save that no longer lists it is removing it (see `known-scenes.ts`).
useStageStoreBase.subscribe((state, previous) => {
  if (state.scenes === previous.scenes || !state.stage) return;
  recordKnownScenes(
    state.stage.id,
    state.scenes.map((scene) => scene.id),
  );
});

// ==================== Debounced Save ====================

const MAX_FLUSH_DRAIN_ROUNDS = 20;

function startFlushRound(): FlushRound | null {
  if (flushInFlight) return flushInFlight;
  if (!pendingStageId || pendingChanges.size === 0) return null;

  const stageId = pendingStageId;
  const writer = session;
  const dirtySnapshot = writableChanges();
  if (!dirtySnapshot.size) return null;
  const state = useStageStore.getState();
  if (state.stage?.id !== stageId) {
    resetPendingChanges(state.stage?.id ?? null);
    return null;
  }
  const snapshot = persistenceSnapshot(state);
  // Capture the deletion epoch WITH the data snapshot: the pair is what the
  // storage layer validates immediately before each write.
  const capturedEpoch = stageDeletionEpoch(stageId);

  const run = (async () => {
    try {
      const result = await persistDirtySnapshot(stageId, dirtySnapshot, snapshot, capturedEpoch);
      // A fenced drop persisted nothing. For the pending map that is
      // equivalent to "no failures" (nothing to retry; the deletion path owns
      // the discard/restore, and restored descriptors survive the clearing
      // loop below via their fresh revisions). The chat success bookkeeping
      // below is NOT equivalent: rebinding chatSnapshot to chats that never
      // landed would make the next saveChatSessions no-op-skip them as
      // already durable and corrupt the cross-tab conflict baseline — mirror
      // of the stale-dropped handling in saveToStorage.
      if (writer !== session) return new Set<string>();
      if (
        writer.refusal &&
        [...dirtySnapshot.values()].some(({ change }) => DOCUMENT_CHANGE_KINDS.has(change.kind))
      )
        throw writer.refusal;
      const staleDropped = result === 'stale-dropped';
      const failedKeys = typeof result === 'string' ? new Set<string>() : result;
      if (typeof result !== 'string' && dirtySnapshot.has('chats') && !failedKeys.has('chats')) {
        bindSavedChats(stageId, snapshot.chatSnapshot, snapshot.chats);
      }
      if (pendingStageId === stageId) {
        for (const [key, entry] of dirtySnapshot) {
          if (!failedKeys.has(key) && pendingChanges.get(key)?.revision === entry.revision) {
            pendingChanges.delete(key);
          }
        }
      }
      if (
        !staleDropped &&
        snapshot.stage &&
        dirtySnapshot.has('stage') &&
        !failedKeys.has('stage')
      ) {
        // The server now holds the roster this round wrote.
        recordServerRosterBase(stageId, rosterOfStage(snapshot.stage));
      }
      recordFlushOutcome(failedKeys.size > 0);
      return failedKeys;
    } catch (error) {
      log.error(`Failed to flush pending stage changes for ${stageId}:`, error);
      noticeIfRefused(stageId, error, writer);
      if (writer === session) recordFlushOutcome(true);
      throw error;
    } finally {
      flushInFlight = null;
      // Successive mutations and failed writes both leave durable work queued.
      // Always restore the retry timer so dirt is never stranded.
      if (pendingChanges.size > 0 && pendingStageId) schedulePendingSave();
      announceStageWriteSettled();
    }
  })();
  const round = { stageId, dirtySnapshot, promise: run };
  flushInFlight = round;
  return round;
}

function roundCoversEntry(
  round: FlushRound,
  entrySnapshot: ReadonlyMap<string, PendingEntry>,
): boolean {
  for (const [key, entry] of entrySnapshot) {
    const pending = pendingChanges.get(key);
    if (!pending || pending.revision < entry.revision) continue;
    const attempted = round.dirtySnapshot.get(key);
    if (!attempted || attempted.revision < entry.revision) return false;
  }
  return true;
}

/**
 * Drain every mutation visible to the caller, including one that lands after
 * an in-flight round captured its snapshot. Chat-store failures are reported
 * as retained dirt and retried by the debounce without rolling back a
 * successful document commit.
 */
export async function flushStageSave(): Promise<void> {
  const writer = session;
  try {
    await drainWritableChanges();
  } catch (error) {
    // On a mixed round the document failed before its independent tail ran.
    if (writer !== session || !isSizingUpgradeError(error) || !hasIndependentChanges()) throw error;
    await drainWritableChanges();
  }
  if (writer.refusal) throw writer.refusal;
}

async function drainWritableChanges(): Promise<void> {
  const writer = session;
  const entryStageId = pendingStageId;
  const entryRevision = pendingRevision;
  const entrySnapshot = new Map(
    [...writableChanges()].filter(([, entry]) => entry.revision <= entryRevision),
  );

  for (let round = 0; round < MAX_FLUSH_DRAIN_ROUNDS; round += 1) {
    if (writer !== session) return;
    const stillPendingAtEntry = [...entrySnapshot].some(([key, entry]) => {
      const pending = pendingChanges.get(key);
      return (
        pendingStageId === entryStageId &&
        pending !== undefined &&
        pending.revision >= entry.revision
      );
    });
    // What landed during the round just awaited is not this drain's to write. It
    // has its timer, armed when that round ended, which must keep running.
    if (!entryStageId || entrySnapshot.size === 0 || !stillPendingAtEntry) return;

    cancelScheduledSave();
    const flushRound = startFlushRound();
    if (!flushRound) return;
    const coversEntry = roundCoversEntry(flushRound, entrySnapshot);
    try {
      const failedKeys = await flushRound.promise;
      if (coversEntry && failedKeys.size > 0) return;
    } catch (error) {
      if (coversEntry) throw error;
    }
  }
  throw new Error(`Stage persistence did not quiesce after ${MAX_FLUSH_DRAIN_ROUNDS} flush rounds`);
}

/**
 * Settle the pending save before leaving the editor, so what the user just
 * did is on the server before the next screen (or a reload) can ask for it.
 * Bounded: a stalled request must not hold the user in the editor; whatever
 * is still pending afterwards stays queued for the regular retry.
 */
export async function settlePendingStageSave(timeoutMs = 3_000): Promise<void> {
  await Promise.race([flushStageSave().catch(() => undefined), delay(timeoutMs)]);
}

/**
 * Whether a flush round writes the whole document rather than single rows:
 * the incremental save takes the aggregate path for a structural or outline
 * change, or for a batch that spans more than one document category.
 */
function roundWritesWholeDocument(round: FlushRound): boolean {
  const categories = new Set<PendingChange['kind']>();
  for (const { change } of round.dirtySnapshot.values()) {
    if (change.kind === 'structure' || change.kind === 'outline') return true;
    if (DOCUMENT_CHANGE_KINDS.has(change.kind)) categories.add(change.kind);
  }
  return categories.size > 1;
}

/**
 * Write what is pending while the page unloads; returns true when leaving now
 * would lose a document change, so `beforeunload` should ask first.
 *
 * The regular save reads the document before it writes, and an unload aborts
 * that read, so the write never leaves the page. Here the pending scene and
 * stage changes go straight out as keepalive requests (see
 * `writeStageChangesForUnload`).
 *
 * A sent change normally leaves the queue, and comes back if its request
 * fails while the page is still alive. While another save of the course is in
 * flight it stays queued instead: that save may land after the keepalive
 * write with an older copy, and if the user stays (or the page returns from
 * the back/forward cache) the queued change is written again after it.
 *
 * Leaving would lose a change when it could not be sent this way, or when a
 * save in flight could overwrite the copy sent now with an older one: a
 * whole-document save (a structural flush round, the aggregate save, the
 * departing-course flush), or a flush round writing an older revision of the
 * same scene or stage.
 */
export function writePendingChangesForUnload(): boolean {
  if (session.refusal) {
    if (hasIndependentChanges()) kickPendingSave();
    return true;
  }
  const stageId = pendingStageId;
  if (!stageId || pendingChanges.size === 0) return false;
  const state = useStageStore.getState();
  if (state.stage?.id !== stageId) return false;

  const pendingDocumentEntries = [...pendingChanges].filter(([, entry]) =>
    DOCUMENT_CHANGE_KINDS.has(entry.change.kind),
  );
  const round = flushInFlight?.stageId === stageId ? flushInFlight : null;
  const wholeDocumentSaveInFlight =
    (wholeDocumentSavesInFlight.get(stageId) ?? 0) > 0 ||
    (round !== null && roundWritesWholeDocument(round));
  const saveInFlight = wholeDocumentSaveInFlight || round !== null;
  const overtakesInFlightSave = pendingDocumentEntries.some(([key, entry]) => {
    if (wholeDocumentSaveInFlight) return true;
    const attempted = round?.dirtySnapshot.get(key);
    return attempted !== undefined && attempted.revision !== entry.revision;
  });

  const storage = stageStorageModule;
  if (!storage) return pendingDocumentEntries.length > 0;

  // Entries whose revision a keepalive write in flight already carries.
  const entries = new Map(
    [...pendingChanges].filter(
      ([key, entry]) => keepaliveSentRevisions.get(key) !== entry.revision,
    ),
  );
  if (entries.size === 0) return overtakesInFlightSave;
  const snapshot = persistenceSnapshot(state);
  if (!snapshot.stage) return false;
  const writer = session;
  const result = storage.writeStageChangesForUnload(
    stageId,
    [...entries.values()].map(({ change }) => change),
    {
      stage: snapshot.stage,
      scenes: snapshot.scenes,
      currentSceneId: snapshot.currentSceneId,
      chats: snapshot.chats,
      chatSnapshot: snapshot.chatSnapshot,
    },
    stageDeletionEpoch(stageId),
    (error) => noticeIfRefused(stageId, error, writer),
  );

  const sentEntries = new Map<string, PendingEntry>();
  for (const change of result.sent) {
    const key = pendingChangeKey(change);
    const entry = entries.get(key);
    if (!entry) continue;
    sentEntries.set(key, entry);
    keepaliveSentRevisions.set(key, entry.revision);
    if (!saveInFlight) pendingChanges.delete(key);
  }
  if (sentEntries.size > 0) {
    void result.settled.then((succeeded) => {
      for (const [key, entry] of sentEntries) {
        if (keepaliveSentRevisions.get(key) === entry.revision) keepaliveSentRevisions.delete(key);
      }
      if (!succeeded && writer === session && pendingStageId === stageId) {
        // The page stayed and a write failed: queue the changes again, unless
        // a newer edit of the same unit is already waiting.
        for (const [key, entry] of sentEntries) {
          if (!pendingChanges.has(key)) pendingChanges.set(key, entry);
        }
        schedulePendingSave();
      }
      announceStageWriteSettled();
    });
  }
  return result.deferred.length > 0 || overtakesInFlightSave;
}

function kickPendingSave(): void {
  void flushStageSave().catch(() => {
    // Best effort during page shutdown; pending dirt remains for a live retry.
  });
}

/**
 * The page's `beforeunload` handler: write what can be written now, and ask
 * the user to confirm leaving only when a document change would be lost.
 * Nothing pending, nothing asked.
 */
export function handleBeforeUnload(event: Pick<BeforeUnloadEvent, 'preventDefault'>): void {
  const wouldLoseChanges = writePendingChangesForUnload();
  // Whatever is left (chats, and anything that could not be sent above)
  // still gets the regular attempt, which completes if the user stays.
  kickPendingSave();
  if (wouldLoseChanges || getRefusedDrafts().size > 0) {
    event.preventDefault();
    // Older browsers ask only when returnValue is set.
    (event as { returnValue?: unknown }).returnValue = '';
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('auth-change', clearRefusedDrafts);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') kickPendingSave();
  });
  window.addEventListener('beforeunload', handleBeforeUnload);
  // Mobile browsers often skip beforeunload; pagehide still fires on the way out.
  window.addEventListener('pagehide', () => {
    writePendingChangesForUnload();
  });
}
