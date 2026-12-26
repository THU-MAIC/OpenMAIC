/**
 * Stage Storage Manager
 *
 * Saves, loads and deletes courses through the server-backed document store,
 * and lists them and manages their folders through the Runtime's course library
 * (`lib/course-library-client.ts`).
 */

import { HttpRuntimeStoreError } from '@openmaic/storage/runtime/http';
import { Stage, Scene } from '../types/stage';
import { ChatSession } from '../types/chat';
import { db } from '@/lib/device-storage/database';
import type { FolderRecord } from '@/lib/types/folder';
import { courseLibrary } from '@/lib/course-library-client';
export { FolderNameError } from './folder-name-validation';
import type { CourseThumbnail } from './course-cover';
import {
  ChatStorageLockUnavailableError,
  saveChatSessions,
  loadChatSessions,
  type ChatStorageSnapshot,
} from './chat-storage';
import { chatSavingUnavailable, InvalidChatSaveScopeError } from './chat-storage-core';
import isEqual from 'lodash/isEqual';
import { forgetPosition, loadPosition, moveToPage } from '@/lib/playback/position';
import {
  accessDocument,
  getDocumentStore,
  mutateDocument,
  type AppDocument,
  type AppDocumentOutline,
} from '@/lib/document-store';
import { CourseSaver } from '@/lib/course-saving/course-saver';
import { courseSaver, setCourseSaver } from '@/lib/course-saving/savers';
import { clearAllForScene } from '@/lib/quiz/persistence';
import { beginStageRuntimeDeletionSafely } from '@/lib/runtime/store';
import { clearStageDrainWatermarks } from '@/lib/pbl/v2/runtime/drain';
import { createLogger } from '@/lib/logger';
import { recordServerCourseName, serverCourseNameOf } from '@/lib/utils/server-course-names';
import { withRuntimeStorageExclusiveLockUntilSettled } from './chat-storage-lock';
import { preparePBLScenesForDocumentPersistence } from '@/lib/pbl/v2/runtime/document-persistence';
import {
  MISSING_ASSET_LEASE,
  isConcreteMediaAddress,
  renderableMediaUrl,
  resolveMediaRef,
  type MediaTaskState,
} from '@/lib/media/resolve-media-ref';
import { withAssetUrl } from '@/lib/media/use-asset-url';
import { mayNameAPoolAsset } from '@/lib/media/media-placeholder';
import { captureVideoFirstFrame } from '@/lib/media/video-first-frame';
import {
  currentModelCapabilities,
  mediaGenerationDisabled,
} from '@/lib/model-settings/capabilities';
import {
  beginStageDeletionCascade,
  isStageDeleted,
  isStageWriteStale,
  markStageDeleted,
  settleStageDeletionCascade,
  unmarkStageDeleted,
} from './deleted-stages';
import { clearStageMediaCache } from '@/lib/media/clear-stage-media-cache';
import { clearPendingMediaAllocations } from '@/lib/media/pending-media-allocations';
import {
  collectDocumentMediaElements,
  resolveMediaTaskForElement,
  resolveVideoMediaForElement,
  type MediaTaskLookupEntry,
} from '@/lib/media/media-task-resolution';
import { slideMediaReferenceSlots } from '@/lib/media/slide-media-slots';

const log = createLogger('StageStorage');

/**
 * `lib/course-saving` reads the stage store, which loads this module: imported
 * when a course is opened, and at hand from then on for the unload write, which
 * cannot wait.
 */
let courseSavingModule: typeof import('@/lib/course-saving/open-course') | undefined;
async function courseSaving() {
  return (courseSavingModule ??= await import('@/lib/course-saving/open-course'));
}

/**
 * Dispatched on `window` when something other than the library page changed
 * the owner's courses or folders in the background (the one-way importer of
 * pre-server browser data does), so an open library can list them again.
 */
export const LIBRARY_CHANGED_EVENT = 'openmaic:library-changed';

export interface StageStoreData {
  stage: Stage;
  scenes: Scene[];
  currentSceneId: string | null;
  chats: ChatSession[];
  chatSnapshot?: ChatStorageSnapshot;
  /** The aggregate save contract treats omission as deletion; callers should carry this snapshot. */
  outline?: AppDocumentOutline;
}

// A document-only save must be explicit. An empty chat list still means deletion.
type AggregateStageData =
  | StageStoreData
  | (Omit<StageStoreData, 'chats' | 'chatSnapshot'> & { chats: null });

/**
 * A logical editor change waiting for persistence. Call sites intentionally
 * describe what changed, not how it is stored, so a future operation-log
 * backend can replace the flush implementation without changing mutations.
 */
export type PendingChange =
  | { kind: 'scene'; sceneId: string }
  | { kind: 'structure' }
  | { kind: 'stage' }
  | { kind: 'outline' }
  | { kind: 'currentScene' }
  | { kind: 'chats' };

export interface StageListItem {
  id: string;
  name: string;
  description?: string;
  sceneCount: number;
  createdAt: number;
  updatedAt: number;
  interactiveMode?: boolean;
  taskEngineMode?: boolean;
  /** Folder this course belongs to; undefined = unfiled. Device-local only. */
  folderId?: string;
  /** False for a course the library lists but another owner has: it can only be read. */
  isOwner?: boolean;
}

/** Rename a course this browser renamed; the course keeps the name it has on the server otherwise. */
async function saveCourseName(stageId: string, shown: string): Promise<void> {
  const known = serverCourseNameOf(stageId);
  if (known === undefined || shown === known || !shown.trim()) return;
  await courseLibrary.renameCourse(stageId, shown);
  recordServerCourseName(stageId, shown);
}

/**
 * A course another one took the place of. Its last changes are saved by the
 * saver it had: opened again meanwhile, it gets a new one, which knows nothing
 * of them.
 */
export interface LeftCourse {
  saver: CourseSaver | undefined;
}

/**
 * Save what changed of a course through the Runtime's edit command, which
 * `lib/course-saving` builds from what this tab knows the server to hold.
 * Answers false when the course was deleted since `capturedEpoch`.
 */
async function saveCourseChanges(
  stageId: string,
  dirty: readonly PendingChange[],
  data: AggregateStageData,
  capturedEpoch: number,
  left?: LeftCourse,
): Promise<boolean> {
  const { currentContent } = await courseSaving();
  const isStale = () => isStageWriteStale(stageId, capturedEpoch);
  const has = (kind: PendingChange['kind']) => dirty.some((change) => change.kind === kind);
  const changes = {
    pages: new Set(dirty.flatMap((change) => (change.kind === 'scene' ? [change.sceneId] : []))),
    structure: has('structure'),
    stage: has('stage'),
    outline: has('outline'),
  };
  let saver = left ? left.saver : courseSaver(stageId);
  if (!saver) {
    // The tab holds a course it did not read: what the server has is read first.
    const existing = await getDocumentStore().loadDocument(stageId);
    if (isStale()) return false;
    if (!existing) throw new Error(`Course ${stageId} is not on the server`);
    recordServerCourseName(stageId, existing.stage.name);
    saver = new CourseSaver(stageId, {
      stage: existing.stage,
      // A page this tab does not hold is none it removed.
      scenes: existing.scenes.filter(({ id }) => data.scenes.some((scene) => scene.id === id)),
      outline: existing.outline as AppDocumentOutline | undefined,
    });
    if (left) left.saver = saver;
    else setCourseSaver(saver);
  }
  const course = saver;
  const read = () => currentContent(course, data);
  // The learner's part of a project is stored apart from the course, before it.
  const { scenes, stage } = read();
  await preparePBLScenesForDocumentPersistence(
    stageId,
    changes.structure ? scenes : scenes.filter((scene) => changes.pages.has(scene.id)),
  );
  if (isStale()) return false;
  if (!(await course.save(read, changes, isStale))) return false;
  if (changes.stage) await saveCourseName(stageId, stage.name);
  return true;
}

// A stale chat cannot be retried under a different identity. Unlike a stage
// deletion fence, it does not invalidate the document or cursor already saved.
type ChatSaveFailure = { failedChanges: PendingChange[] } | 'chats-dropped';

async function saveStageChats(
  stageId: string,
  data: StageStoreData,
  globalLockHeld = false,
): Promise<ChatSaveFailure | undefined> {
  if (data.chatSnapshot && chatSavingUnavailable(data.chatSnapshot)) return 'chats-dropped';
  try {
    await saveChatSessions(stageId, data.chats, {
      ...(globalLockHeld ? { globalLockHeld: true } : {}),
      snapshot: data.chatSnapshot,
    });
    return undefined;
  } catch (error) {
    const unchangedSnapshot = isEqual(data.chatSnapshot?.sessions ?? [], data.chats);
    if (error instanceof ChatStorageLockUnavailableError && !unchangedSnapshot) throw error;
    log.warn(`Chat sessions failed to save for stage ${stageId}:`, error);
    if (
      error instanceof InvalidChatSaveScopeError ||
      (error instanceof HttpRuntimeStoreError &&
        error.status === 403 &&
        error.code === 'FORBIDDEN_LEARNER')
    ) {
      return 'chats-dropped';
    }
    return { failedChanges: [{ kind: 'chats' }] };
  }
}

/**
 * A save that was dropped by the deletion-epoch fence. Distinguishable from
 * every success shape on purpose: nothing durable survives — at most some of
 * the writes landed before the fence tripped, and those are removed by the
 * deletion cascade or ignored by the load path (a tail `moveToPage` can
 * land after the cascade's `forgetPosition`, but the orphaned position
 * is never exposed: `loadStageData` bails before reading it while the
 * document is missing, and validates it against the document's scenes once
 * one exists again). Callers must not perform success bookkeeping — no
 * snapshot rebinding, no pending clearing, no durability claims.
 */
export type StaleDroppedSave = 'stale-dropped';

/** The whole course: every page and its place, its settings and its outline. */
const WHOLE_COURSE: readonly PendingChange[] = [
  { kind: 'structure' },
  { kind: 'stage' },
  { kind: 'outline' },
];

/**
 * Save the whole course, its reading position and its chats.
 *
 * `capturedEpoch` is the stage's deletion epoch at the moment `data` was
 * captured — required, so the type system enforces that the capture point and
 * the validation point stay paired. Every write below is fenced by
 * `isStageWriteStale`: it drops when a deletion is in effect OR a deletion
 * happened after the capture — a pre-delete snapshot stays fenced even after
 * a same-id restore lifts the deleted flag, because the restore never rewinds
 * the epoch. A fenced write returns `'stale-dropped'` instead of a success
 * shape.
 */
export async function saveStageData(
  stageId: string,
  data: AggregateStageData,
  capturedEpoch: number,
): Promise<ChatSaveFailure | StaleDroppedSave | undefined> {
  const result = await saveStageDataIncremental(
    stageId,
    [
      ...WHOLE_COURSE,
      ...data.scenes.map((scene): PendingChange => ({ kind: 'scene', sceneId: scene.id })),
      { kind: 'currentScene' },
      ...(data.chats ? [{ kind: 'chats' } as const] : []),
    ],
    data,
    capturedEpoch,
  );
  return typeof result === 'string' || result.failedChanges.length > 0 ? result : undefined;
}

/**
 * Persist only the logical units dirtied by the editor. See
 * {@link saveStageData} for the fence of `capturedEpoch`.
 */
export async function saveStageDataIncremental(
  stageId: string,
  dirty: readonly PendingChange[],
  data: AggregateStageData,
  capturedEpoch: number,
  left?: LeftCourse,
): Promise<ChatSaveFailure | StaleDroppedSave> {
  const dropped = () => {
    log.info(`Dropping save for deleted/stale stage: ${stageId}`);
    return 'stale-dropped' as const;
  };
  const has = (kind: PendingChange['kind']) => dirty.some((change) => change.kind === kind);
  if (isStageWriteStale(stageId, capturedEpoch)) return dropped();
  if (dirty.some(({ kind }) => kind !== 'currentScene' && kind !== 'chats')) {
    if (!(await saveCourseChanges(stageId, dirty, data, capturedEpoch, left))) return dropped();
  }
  // A delete that landed since must also fence the reading position and the
  // chats, or this save would bring back rows the deletion just cleared.
  if (isStageWriteStale(stageId, capturedEpoch)) return dropped();
  if (has('currentScene')) await moveToPage(stageId, data.currentSceneId);
  if (isStageWriteStale(stageId, capturedEpoch)) return dropped();
  const chatFailure = has('chats') && data.chats ? await saveStageChats(stageId, data) : undefined;
  return chatFailure ?? { failedChanges: [] };
}

/** What the unload write did with the changes it was given. */
export interface UnloadWriteResult {
  /** Changes on their way, or, for the reading position, written. */
  readonly sent: readonly PendingChange[];
  /** Leaving now would lose a change of the course. */
  readonly losesChanges: boolean;
  /**
   * Settles once every request has: true when all of them succeeded. Only
   * meaningful while the page stays alive (the user stayed, or the page was
   * only hidden); after an unload nothing observes it.
   */
  readonly settled: Promise<boolean>;
}

/**
 * Write pending changes while the page is unloading.
 *
 * An unload aborts every request but the keepalive ones, and leaves no later
 * turn to start another. So the changes of the course go out as one keepalive
 * edit, started before this returns, when it is small enough
 * (`KEEPALIVE_BUDGET_BYTES`). Otherwise the caller asks the user before leaving.
 */
export function writeStageChangesForUnload(
  stageId: string,
  changes: readonly PendingChange[],
  data: StageStoreData,
  capturedEpoch: number,
): UnloadWriteResult {
  if (isStageWriteStale(stageId, capturedEpoch)) {
    return { sent: [], losesChanges: false, settled: Promise.resolve(true) };
  }
  const sent: PendingChange[] = [];
  const requests: Promise<boolean>[] = [];
  if (changes.some((change) => change.kind === 'currentScene')) {
    // Kept on the device first, so it is not lost without the network.
    sent.push({ kind: 'currentScene' });
    requests.push(
      moveToPage(stageId, data.currentSceneId).then(
        () => true,
        () => false,
      ),
    );
  }
  // The chats are the learner's, not the course's: left to the regular save.
  const course = changes.filter(({ kind }) => kind !== 'currentScene' && kind !== 'chats');
  let losesChanges = false;
  if (course.length > 0) {
    const saver = courseSavingModule && courseSaver(stageId);
    const has = (kind: PendingChange['kind']) => course.some((change) => change.kind === kind);
    const result = saver?.saveOnUnload(courseSavingModule!.currentContent(saver, data), {
      pages: new Set(course.flatMap((change) => (change.kind === 'scene' ? [change.sceneId] : []))),
      structure: has('structure'),
      stage: has('stage'),
      outline: has('outline'),
    });
    losesChanges = result?.losesChanges ?? true;
    if (result?.settled) {
      sent.push(...course);
      requests.push(result.settled);
    }
  }
  return {
    sent,
    losesChanges,
    settled: Promise.all(requests).then((results) => results.every(Boolean)),
  };
}

/** Read a course, and take what was read as the server's copy its saves are compared with. */
export async function loadStageData(
  stageId: string,
  nativeChat = false,
): Promise<StageStoreData | null> {
  try {
    // Read chats alongside the document. A chat outage must not block the course.
    let chatSnapshot: ChatStorageSnapshot = { stageId, sessions: [], restoreMarker: undefined };
    const readChats = () =>
      loadChatSessions(stageId, {
        onSnapshot: (snapshot) => {
          chatSnapshot = snapshot;
        },
      }).catch((error: unknown) => {
        log.warn(`Failed to load chat sessions for stage ${stageId}:`, error);
        return null;
      });
    const chatsLoad = readChats();
    const positionLoad = loadPosition(stageId);

    const access = await accessDocument(stageId);
    const document = access.document;
    if (!document) {
      log.info(`Stage not found: ${stageId}`);
      return null;
    }
    const position = await positionLoad;
    // Retry once before mounting, so the UI and the deletion baseline see
    // the same history. Never adopt another learner during a history retry.
    let chats = await chatsLoad;
    if (chats === null && (nativeChat || !chatSnapshot.learnerKey)) {
      const first = chatSnapshot;
      chats = await readChats();
      if (first.learnerKey && first.learnerKey !== chatSnapshot.learnerKey) {
        chatSnapshot = first;
        chats = null;
      }
    }
    chats ??= [];
    if (nativeChat) chatSnapshot.managedTypes = ['qa', 'discussion'];

    log.info(`Loaded stage: ${stageId}, scenes: ${document.scenes.length}, chats: ${chats.length}`);

    // Deliberate defense-in-depth: persisted cursors can outlive scene deletion
    // or come from legacy storage, so never expose one absent from the document.
    const storedCursor = position?.sceneId ?? access.legacyCurrentSceneId;
    const currentSceneId =
      storedCursor && document.scenes.some((scene) => scene.id === storedCursor)
        ? storedCursor
        : (document.scenes[0]?.id ?? null);

    setCourseSaver(
      new CourseSaver(stageId, {
        stage: document.stage,
        scenes: document.scenes,
        outline: document.outline as AppDocumentOutline | undefined,
      }),
    );
    await courseSaving();
    return {
      stage: document.stage,
      scenes: document.scenes,
      currentSceneId,
      chats,
      chatSnapshot,
      outline: document.outline as AppDocumentOutline | undefined,
    };
  } catch (error) {
    log.error('Failed to load stage:', error);
    // Corrupt or future-versioned destinations must never masquerade as missing.
    throw error;
  }
}

/**
 * In-flight deletions, keyed by stage id. `deleteStageData` is single-flight
 * per stage: a concurrent second call joins the first cascade instead of
 * starting an overlapping one, so begin/settle pairs for one stage never
 * interleave and a settling cascade cannot expose another one's keep-window
 * (the warm-ghost retention in `loadFromStorage`) as already settled.
 */
const inFlightStageDeletions = new Map<string, Promise<void>>();

/**
 * Delete stage and all related data. Single-flight per stage: concurrent
 * calls for the same id share one cascade (and its outcome).
 *
 * A joined call carries its own deletion intent, not just an interest in the
 * first cascade's outcome. If a same-id restore (server copy, backup import)
 * recreates the document while the first cascade runs, that cascade's success
 * describes the PRE-restore document — reporting it as-is would tell the
 * joined caller "deleted" while the restored document survives. So when the
 * first cascade fulfills but the stage is no longer marked deleted at join
 * resolution, one fresh cascade runs for the restored document and the joined
 * caller reports THAT outcome. Exactly one re-check per call, not a loop: if
 * yet another restore lands inside the re-run's own window, the re-run's
 * outcome is returned as-is — every later delete is a new `deleteStageData`
 * call with its own re-check, so repeated restore/delete races converge on
 * fresh calls instead of recursing here. A REJECTED first cascade propagates
 * unchanged to every joined caller even though failure also leaves the stage
 * unmarked: failure already reports "nothing was deleted" truthfully (and the
 * pending-dirt restore has run), and re-running would turn an error report
 * into a hidden retry.
 */
export function deleteStageData(stageId: string): Promise<void> {
  const existing = inFlightStageDeletions.get(stageId);
  if (!existing) return runSingleFlightStageDeletion(stageId);
  return existing.then(() => {
    if (isStageDeleted(stageId)) return;
    // Restored mid-cascade: the joined intent targets the restored document.
    // If several joined callers re-check in the same resolution turn, the
    // first re-run's map entry is already visible to the rest, so they join
    // it below rather than fanning out into parallel cascades.
    return runSingleFlightStageDeletion(stageId);
  });
}

function runSingleFlightStageDeletion(stageId: string): Promise<void> {
  const existing = inFlightStageDeletions.get(stageId);
  if (existing) return existing;
  const run = performStageDeletion(stageId).finally(() => {
    inFlightStageDeletions.delete(stageId);
  });
  inFlightStageDeletions.set(stageId, run);
  return run;
}

async function performStageDeletion(stageId: string): Promise<void> {
  // Dynamic import avoids a static module cycle with the store.
  const {
    clearStoreForDeletedStage,
    discardPendingStageChanges,
    restorePendingStageChanges,
    snapshotPendingStageChangesForDeletion,
  } = await import('@/lib/store/stage');
  // Snapshot the dirt this deletion is about to discard (queued + in-flight)
  // BEFORE the deletion is marked, so a deletion that fails while the
  // document still exists can put those PRE-DELETE edits back on the retry
  // path instead of leaving them silently non-durable in memory. The
  // snapshot covers scheduler-tracked dirt only; content that never had a
  // descriptor — a direct aggregate save (`saveToStorage`) the epoch fence
  // drops mid-flight, or edits refused during the deletion window — is
  // recovered by the restore's full-aggregate re-mark instead (see
  // restorePendingStageChanges).
  const discardedChanges = snapshotPendingStageChangesForDeletion(stageId);
  // Mark the deletion next: this bumps the stage's deletion epoch, so every
  // persistence landing point drops writes captured before this moment —
  // even a flush round that already holds its dirty snapshot (or the
  // departing-stage retry), and even if a same-id restore later lifts the
  // deleted flag.
  markStageDeleted(stageId);
  // The cascade's outcome is unknown until it settles. Read-side consumers
  // (the deleted-warm branch in loadFromStorage) must not treat the deleted
  // flag as "document gone" while this holds — a failure before document
  // removal lifts the flag and hands the pending dirt back — so they await
  // stageDeletionSettled instead. That wait cannot deadlock against this
  // cascade: the cascade never waits on a load, and a parked load holds no
  // document lock while awaiting settlement.
  beginStageDeletionCascade(stageId);
  // Then drop any still-queued persistence work for this stage: a mutation
  // sitting in the debounce window must not even start a flush after the
  // delete.
  discardPendingStageChanges(stageId);
  // Media allocations parked for slides this stage will never build now have
  // no possible destination. Their bytes are the server's to expire: an
  // allocation no document ever commits is released once its pending TTL runs
  // out, so dropping the record here loses nothing but the record.
  clearPendingMediaAllocations(stageId);
  let documentDeleted = false;
  try {
    // storageSharedLockHeld: the cascade below holds the EXCLUSIVE epoch, which
    // subsumes the shared one — the generation-guarded store must not re-acquire
    // shared inside it (self-deadlock against our own exclusive hold).
    await mutateDocument(
      stageId,
      async (document, store) =>
        // Lock order: per-stage document lock, then the exclusive runtime epoch.
        withRuntimeStorageExclusiveLockUntilSettled(async (releaseCaller) => {
          try {
            // Collect scene ids before deletion so we can sweep per-scene localStorage
            // keys (quiz draft / submitted answers / graded results).
            const sceneIds = [...new Set(document?.scenes.map((s) => s.id) ?? [])];

            await store.deleteDocument(stageId);
            documentDeleted = true;

            // Local cache only, and intentionally after the authoritative
            // delete: liveness for the globally keyed audio rows is proved
            // against the documents that survive, which requires this one to
            // already be gone. The registry entries the document named are
            // released by the server's own pass once the grace elapses.
            await clearStageMediaCache(stageId);

            // What this device keeps of the learner's position. Runtime rows of
            // every kind are removed by the all-kind cascade below.
            try {
              await forgetPosition(stageId);
            } catch (error) {
              log.warn(`Failed to clear the position in stage ${stageId}:`, error);
            }

            // Sweep quiz persistence keys for each deleted scene.
            for (const sceneId of sceneIds) {
              clearAllForScene(stageId, sceneId);
            }

            // Learner-runtime data is a separate store, so it is cascaded after
            // the document: a runtime failure must not undo the deletion (the
            // helper warns instead of throwing).
            const runtimeDeletion = beginStageRuntimeDeletionSafely(stageId);
            await runtimeDeletion.completion;
            try {
              await clearStageDrainWatermarks(stageId);
            } catch (error) {
              log.warn(`Failed to clear PBL drain watermarks for stage ${stageId}:`, error);
            }

            log.info(`Deleted stage: ${stageId}`);
            releaseCaller(undefined);
            // The public deletion remains bounded, but this callback deliberately
            // retains the exclusive lock until a late runtime cascade can no longer
            // delete data written after the caller was released.
            await runtimeDeletion.settlement;
          } catch (error) {
            log.error('Failed to delete stage:', error);
            throw error;
          }
        }),
      { storageSharedLockHeld: true },
    );
  } catch (error) {
    // If the deletion failed before the document was removed, the stage still
    // exists — lift the deleted flag so subsequent edits persist normally,
    // and put the discarded dirt back on the retry path (it was only dropped
    // to prevent a resurrection that now cannot happen). The restore also
    // re-marks the FULL aggregate: an in-flight direct aggregate save this
    // deletion fenced has no descriptor in the snapshot, and only a flush
    // that recaptures the whole current store state can carry its content to
    // disk. The deletion epoch
    // stays bumped, which is safe for the restored dirt: restore re-QUEUES
    // change descriptors, so the eventual flush captures a fresh snapshot of
    // the CURRENT store state under the CURRENT epoch — it does not replay
    // the pre-delete capture, so nothing it writes can be epoch-stale. Once
    // the document is gone, the deleted flag stays even on a partial cascade
    // failure: dropping later writes is exactly what prevents resurrection.
    if (!documentDeleted) {
      unmarkStageDeleted(stageId);
      restorePendingStageChanges(stageId, discardedChanges);
    }
    throw error;
  } finally {
    // Settlement: whichever way the cascade ended, its outcome is now
    // recorded — document removed (deleted flag kept) or deletion failed
    // before removal (flag lifted above). The read side may act on the flag.
    settleStageDeletionCascade(stageId);
  }
  // Success: evict the deleted classroom from the in-memory store. A warm
  // store would otherwise keep rendering the deleted classroom from memory —
  // loadFromStorage short-circuits on it, the server-restore path never runs,
  // and every edit is silently dropped. Done here (not at the UI call site)
  // because this module already owns the deletion cascade's store-side
  // bookkeeping through the same dynamic-import seam, so every caller of
  // deleteStageData gets the invariant, not just the home page.
  //
  // Ordering with settlement waiters: the settle above releases any load
  // parked in loadFromStorage's mid-deletion branch, but that waiter resumes
  // as a microtask — this synchronous eviction runs first. The eviction
  // deliberately keeps the current load token (see clearStoreForDeletedStage)
  // so that resumed load stays current and performs the cold reload that
  // hands the emptied route to the server-restore path.
  clearStoreForDeletedStage(stageId);
}

/**
 * List the owner's courses, newest first.
 *
 * The generic `GET /api/persistence/documents` listing is deliberately refused
 * server-side (`403 FORBIDDEN_DOCUMENTS`): the capability model serves reads by
 * id and listings owner-only, so the course list must not ask for an unscoped
 * listing at all. The Runtime's course list IS the owner listing — the web
 * server resolves the owner from the same cookie the workbench uses — and each
 * course carries the folder it is filed in. It comes in pages and is read
 * whole: the search and the folder counts need every course.
 */
export async function listStages(): Promise<StageListItem[]> {
  try {
    return (await courseLibrary.listCourses())
      .map((item) => {
        const base: StageListItem = {
          id: item.id,
          name: item.name,
          sceneCount: item.sceneCount,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          ...(item.description !== undefined ? { description: item.description } : {}),
          ...(item.interactiveMode !== undefined ? { interactiveMode: item.interactiveMode } : {}),
          ...(item.taskEngineMode !== undefined ? { taskEngineMode: item.taskEngineMode } : {}),
          ...(item.owned === false ? { isOwner: false } : {}),
        };
        return item.folderId ? { ...base, folderId: item.folderId } : base;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (error) {
    log.error('Failed to list stages:', error);
    throw error;
  }
}

type ThumbnailMediaElement = {
  id: string;
  type: string;
  src?: string;
  mediaRef?: string;
  poster?: string;
};

type ThumbnailSlide = import('@openmaic/dsl').Slide;

function isResolvableThumbnailMediaRef(value: unknown): value is string {
  return typeof value === 'string' && !!value && !isConcreteMediaAddress(value);
}

function getThumbnailMediaRef(element: ThumbnailMediaElement): string | undefined {
  if (element.type === 'image' && isResolvableThumbnailMediaRef(element.src)) {
    return element.src;
  }
  return undefined;
}

function getMediaRecordElementId(recordId: string): string {
  return recordId.includes(':') ? recordId.split(':').slice(1).join(':') : recordId;
}

function blobWithType(blob: Blob, mimeType: string): Blob {
  return blob.type ? blob : new Blob([blob], { type: mimeType });
}

export async function resolveThumbnailMediaValue(
  ref: string,
  task: MediaTaskState | undefined,
  storedBlob: Blob | undefined,
  mimeType: string,
  mediaGenerationDisabled = false,
  signal?: AbortSignal,
  onPoolReadError?: () => void,
): Promise<string | undefined> {
  return (
    await resolveThumbnailMedia(
      ref,
      task,
      storedBlob,
      mimeType,
      mediaGenerationDisabled,
      signal,
      onPoolReadError,
    )
  ).value;
}

/** {@link resolveThumbnailMediaValue}, also returning the bytes behind an object URL it minted. */
async function resolveThumbnailMedia(
  ref: string,
  task: MediaTaskState | undefined,
  storedBlob: Blob | undefined,
  mimeType: string,
  mediaGenerationDisabled = false,
  signal?: AbortSignal,
  onPoolReadError?: () => void,
): Promise<{ value: string | undefined; blob?: Blob }> {
  if (isConcreteMediaAddress(ref)) {
    return { value: renderableMediaUrl(resolveMediaRef(ref, undefined, MISSING_ASSET_LEASE)) };
  }
  let blob: Blob | undefined;
  try {
    // A generation placeholder is not a pool id: leasing it is a guaranteed
    // miss, and a thumbnail grid asks once per slide per load.
    blob = mayNameAPoolAsset(ref)
      ? await withAssetUrl(ref, async (url) => {
          if (!url) return undefined;
          const response = await fetch(url, { signal });
          const fetched = response.ok ? await response.blob() : undefined;
          // Zero-byte pool answers are not usable bytes: fall back to the
          // stored row (or no thumbnail) rather than minting an empty image.
          return fetched && fetched.size > 0 ? fetched : undefined;
        })
      : undefined;
  } catch {
    // Pool access is optional for the home-page compatibility thumbnail, but
    // the caller learns the media may be incomplete only for now.
    onPoolReadError?.();
  }
  blob ??= storedBlob && storedBlob.size > 0 ? blobWithType(storedBlob, mimeType) : undefined;
  if (blob) {
    const typed = blobWithType(blob, mimeType);
    const url = URL.createObjectURL(typed);
    return {
      value: renderableMediaUrl(
        resolveMediaRef(ref, task, { status: 'resolved', url }, mediaGenerationDisabled),
      ),
      blob: typed,
    };
  }
  return {
    value: renderableMediaUrl(
      resolveMediaRef(ref, task, MISSING_ASSET_LEASE, mediaGenerationDisabled),
    ),
  };
}

function revokeObjectUrl(url: string | undefined) {
  if (url?.startsWith('blob:')) {
    URL.revokeObjectURL(url);
  }
}

/** Release the object URLs a {@link getFirstSlideForStage} thumbnail minted. */
export function revokeThumbnailSlideMediaUrls(slide: ThumbnailSlide) {
  for (const slot of slideMediaReferenceSlots(slide)) {
    if (slot.kind !== 'video-media-ref') revokeObjectUrl(slot.read());
  }
}

/**
 * Get one stage's first slide canvas (for its home-page thumbnail), or null
 * when the course has no slide scene. Also resolves generated image/video refs
 * from mediaFiles so the thumbnail shows real media; the caller owns the
 * returned object URLs ({@link revokeThumbnailSlideMediaUrls}).
 *
 * `signal` cancels the media byte fetches. An aborted load still settles
 * (with whatever it resolved); the caller discards and revokes it.
 */
export async function getFirstSlideForStage(
  stageId: string,
  signal?: AbortSignal,
): Promise<ThumbnailSlide | null> {
  return (await loadFirstSlideThumbnail(stageId, signal)).slide;
}

/**
 * {@link getFirstSlideForStage}, also telling whether the thumbnail is
 * complete: `false` when reading a media asset failed (a transient error, not
 * a missing asset), so the thumbnail shows less than the course holds and must
 * not be kept beyond this page.
 */
export async function loadFirstSlideThumbnail(
  stageId: string,
  signal?: AbortSignal,
): Promise<{ slide: ThumbnailSlide | null; complete: boolean }> {
  const document = (await accessDocument(stageId)).document;
  signal?.throwIfAborted();
  return slideCoverFromDocument(stageId, document, signal);
}

/**
 * {@link loadFirstSlideThumbnail}'s slide pipeline over an already-loaded
 * document, so {@link loadCourseCover} reads a course only once.
 */
async function slideCoverFromDocument(
  stageId: string,
  document: AppDocument | null,
  signal?: AbortSignal,
): Promise<{ slide: ThumbnailSlide | null; complete: boolean }> {
  const firstSlide = document?.scenes.find((s) => s.content?.type === 'slide');
  if (!firstSlide || firstSlide.content.type !== 'slide') return { slide: null, complete: true };
  const slide = structuredClone(firstSlide.content.canvas);
  let complete = true;
  const onPoolReadError = () => {
    complete = false;
  };

  const mediaSlots = [...slideMediaReferenceSlots(slide)];
  const mediaElements = new Set<ThumbnailMediaElement>();
  for (const slot of mediaSlots) {
    if (
      slot.element &&
      (slot.element.type === 'video' ||
        !!getThumbnailMediaRef(slot.element as ThumbnailMediaElement))
    ) {
      mediaElements.add(slot.element as ThumbnailMediaElement);
    }
  }
  const backgroundSlot = mediaSlots.find((slot) => slot.kind === 'background-image');
  const backgroundRef = backgroundSlot?.read();
  if (mediaElements.size > 0 || (backgroundRef && isResolvableThumbnailMediaRef(backgroundRef))) {
    const capabilities = currentModelCapabilities();
    const imageDisabled = mediaGenerationDisabled(capabilities, 'image');
    const videoDisabled = mediaGenerationDisabled(capabilities, 'video');
    const mediaRecords = await db.mediaFiles.where('stageId').equals(stageId).toArray();
    const mediaMap = new Map(
      mediaRecords.map((record) => [getMediaRecordElementId(record.id), record] as const),
    );
    type ThumbnailTaskEntry = MediaTaskLookupEntry & {
      readonly record: (typeof mediaRecords)[number];
    };
    const taskEntries = Object.fromEntries(
      mediaRecords.map((record) => [
        getMediaRecordElementId(record.id),
        {
          stageId: record.stageId,
          type: record.type,
          status: record.error ? 'failed' : 'done',
          placeholderRef: record.placeholderRef,
          poster: record.poster ? `${record.id}:poster` : undefined,
          record,
        } satisfies ThumbnailTaskEntry,
      ]),
    );
    const documentElements = collectDocumentMediaElements(document?.stage, document?.scenes ?? []);

    if (backgroundSlot && backgroundRef && isResolvableThumbnailMediaRef(backgroundRef)) {
      const selectedRecord = mediaMap.get(backgroundRef);
      const task = selectedRecord?.error
        ? ({
            status: 'failed',
            errorCode: selectedRecord.errorCode,
            retryCount: 0,
          } satisfies MediaTaskState)
        : undefined;
      const record = selectedRecord && !selectedRecord.error ? selectedRecord : undefined;
      backgroundSlot.write(
        (await resolveThumbnailMediaValue(
          backgroundRef,
          task,
          record?.type === 'image' ? record.blob : undefined,
          record?.mimeType || 'image/png',
          imageDisabled,
          signal,
          onPoolReadError,
        )) ?? '',
      );
    }

    for (const el of mediaElements) {
      const videoBinding =
        el.type === 'video'
          ? resolveVideoMediaForElement(
              taskEntries,
              el as import('@openmaic/dsl').PPTVideoElement,
              stageId,
              documentElements,
            )
          : undefined;
      const mediaRef = videoBinding?.sourceRef ?? getThumbnailMediaRef(el);
      if (!mediaRef) continue;
      const selected =
        el.type === 'video'
          ? videoBinding?.task
          : resolveMediaTaskForElement(
              taskEntries,
              el as import('@openmaic/dsl').PPTElement,
              stageId,
            );
      const selectedRecord = selected?.record;
      const task = selectedRecord?.error
        ? ({
            status: 'failed',
            errorCode: selectedRecord.errorCode,
            retryCount: 0,
          } satisfies MediaTaskState)
        : undefined;
      const record = selectedRecord && !selectedRecord.error ? selectedRecord : undefined;

      if (el.type === 'image') {
        el.src =
          (await resolveThumbnailMediaValue(
            mediaRef,
            task,
            record?.type === 'image' ? record.blob : undefined,
            record?.mimeType || 'image/png',
            imageDisabled,
            signal,
            onPoolReadError,
          )) ?? '';
      } else if (el.type === 'video') {
        const video = await resolveThumbnailMedia(
          mediaRef,
          task,
          record?.type === 'video' ? record.blob : undefined,
          record?.mimeType || 'video/mp4',
          videoDisabled,
          signal,
          onPoolReadError,
        );
        el.src = video.value ?? '';
        const posterRef = videoBinding?.posterRef;
        const posterRecord =
          posterRef && isResolvableThumbnailMediaRef(posterRef)
            ? mediaMap.get(posterRef)
            : undefined;
        const posterBlob =
          posterRecord && !posterRecord.error && posterRecord.type === 'image'
            ? blobWithType(posterRecord.blob, posterRecord.mimeType)
            : record?.poster
              ? blobWithType(record.poster, 'image/jpeg')
              : undefined;
        if (posterRef) {
          const posterTask = posterRecord?.error
            ? ({
                status: 'failed',
                errorCode: posterRecord.errorCode,
                retryCount: 0,
              } satisfies MediaTaskState)
            : undefined;
          el.poster = await resolveThumbnailMediaValue(
            posterRef,
            posterTask,
            posterBlob,
            posterRecord?.mimeType || 'image/jpeg',
            undefined,
            signal,
            onPoolReadError,
          );
        } else if (posterBlob) {
          el.poster = URL.createObjectURL(posterBlob);
        }
        // A thumbnail shows a video by its poster (SlideThumbnail): a <video>
        // that loads its bytes leaves aborted requests behind on every page
        // load. Generated videos usually come without one, so the opening
        // frame stands in, and is cached with the rest of the thumbnail.
        if (!el.poster && el.src && video.blob) {
          const frame = await captureVideoFirstFrame(video.blob, signal);
          if (frame) el.poster = URL.createObjectURL(frame);
        }
      }
    }
  }

  return { slide, complete };
}

/**
 * A course's cover: its first slide ({@link loadFirstSlideThumbnail}), or —
 * only when the course has no slide at all — its first interactive scene,
 * which the surfaces render live in a sandboxed thumbnail iframe. A course
 * with neither has no cover (`null`).
 *
 * Interactive covers read only the already-loaded document, so they are
 * always complete.
 */
export async function loadCourseCover(
  stageId: string,
  signal?: AbortSignal,
): Promise<{ cover: CourseThumbnail | null; complete: boolean }> {
  const document = (await accessDocument(stageId)).document;
  signal?.throwIfAborted();
  const slideCover = await slideCoverFromDocument(stageId, document, signal);
  if (slideCover.slide) {
    return { cover: { kind: 'slide', slide: slideCover.slide }, complete: slideCover.complete };
  }
  const interactive = document?.scenes.find((scene) => scene.content?.type === 'interactive');
  return {
    cover: interactive ? { kind: 'interactive', scene: interactive } : null,
    complete: true,
  };
}

/**
 * Check if stage exists
 */
export async function stageExists(stageId: string): Promise<boolean> {
  try {
    return (await getDocumentStore().loadDocument(stageId)) !== null;
  } catch (error) {
    log.error('Failed to check stage existence:', error);
    return false;
  }
}

// ==================== Course Folders ====================
//
// Folders are course-grouping metadata owned by the same owner as the courses.
// The list and every folder change go through the course library of the Runtime
// (`lib/course-library-client.ts`) — the same store the agent's `create_folder`
// tool writes to. A course with no folder is unfiled.

/**
 * List the owner's folders, ordered by their `order` field (ascending).
 */
export function listFolders(): Promise<FolderRecord[]> {
  return courseLibrary.listFolders();
}

/**
 * Create a folder. The server validates the name (width + uniqueness) and the
 * count limit in the transaction that creates it; its refusals are a
 * `FolderNameError`.
 */
export async function createFolder(name: string): Promise<FolderRecord> {
  const id = await courseLibrary.createFolder(name);
  log.info(`Created folder "${name}" (${id})`);
  // A command answers a receipt, not the folder. The folder exists by now, so
  // failing to read it back must not be reported as failing to create it.
  const folders = await courseLibrary.listFolders().catch((error: unknown) => {
    log.warn('Failed to read the created folder back:', error);
    return [];
  });
  const now = Date.now();
  return (
    folders.find((folder) => folder.id === id) ?? {
      id,
      name: name.trim(),
      order: now, // after every other folder
      createdAt: now,
      updatedAt: now,
    }
  );
}

/** Rename a folder; a refused name is a `FolderNameError`. */
export async function renameFolder(id: string, name: string): Promise<void> {
  await courseLibrary.renameFolder(id, name);
  log.info(`Renamed folder ${id} to "${name}"`);
}

export type DeleteFolderMode = 'ungroup' | 'remove';

/**
 * A folder was to be deleted with its courses, and one of them could not be.
 * The folder is still there, with every course that was not deleted in it.
 */
export class FolderCoursesNotDeletedError extends Error {
  constructor(
    /** How many of the courses were deleted before that. */
    readonly deleted: number,
    readonly total: number,
    cause: unknown,
  ) {
    super(`Deleted ${deleted} of ${total} courses of the folder`, { cause });
    this.name = 'FolderCoursesNotDeletedError';
  }
}

/**
 * Delete a folder.
 *
 * - `'ungroup'` (default): drop the folder; its courses become unfiled.
 * - `'remove'`: delete every course filed in it, then the folder. Each course
 *   runs through {@link deleteStageData} so the full deletion cascade
 *   (document, runtime, device-local caches) applies. The first one that
 *   cannot be deleted ends it with a {@link FolderCoursesNotDeletedError}.
 */
export async function deleteFolder(id: string, mode: DeleteFolderMode = 'ungroup'): Promise<void> {
  if (mode === 'remove') {
    const courses = (await courseLibrary.listCourses()).filter((course) => course.folderId === id);
    for (const [deleted, course] of courses.entries()) {
      try {
        await deleteStageData(course.id);
      } catch (error) {
        throw new FolderCoursesNotDeletedError(deleted, courses.length, error);
      }
    }
  }
  await courseLibrary.deleteFolder(id);
  log.info(`Deleted folder ${id} (mode=${mode})`);
}

/**
 * Move a course into a folder, or out of all folders when `folderId` is
 * `undefined`. Idempotent. The server checks that the folder exists and
 * belongs to the owner; a missing folder is refused.
 */
export async function setStageFolder(stageId: string, folderId: string | undefined): Promise<void> {
  try {
    await courseLibrary.moveCourse(stageId, folderId ?? null);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'FOLDER_NOT_FOUND') {
      throw new Error(`Folder not found: ${folderId}`, { cause: error });
    }
    throw error;
  }
  log.info(`Set stage ${stageId} folder -> ${folderId ?? '(unfiled)'}`);
}
