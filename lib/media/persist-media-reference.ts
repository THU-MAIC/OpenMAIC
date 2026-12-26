'use client';

/**
 * Write an allocated asset id back into the document that asked for the media.
 *
 * Under server-backed persistence the document outlives the browser, so a
 * generation placeholder left in place is a permanent instruction to every
 * later reader to generate the same media again. This is the single write-back
 * funnel: it reads the current document and saves the rewrite as the editor
 * does (`lib/course-saving`): only the fields of a page it changed are set, so
 * what another writer left in the others stays.
 *
 * The live stage store is updated with the same rewrite and the rewritten units
 * are marked dirty. Marking matters: an autosave round captures its snapshot
 * synchronously and writes that snapshot, so a round already in flight when the
 * rewrite lands will write the placeholder back over the allocated id. Marking
 * the same units dirty again after the rewrite leaves a corrective flush queued
 * behind it, and re-saving a scene that already holds the id is idempotent — a
 * lost write-back is not.
 *
 * An allocation this funnel cannot place is parked, never dropped, and never
 * silently reclaimed: the id may already be referenced by a write whose
 * response was lost, and the bytes are paid for either way. The one case that
 * reclaims is the one where nothing could possibly hold the id — no store write
 * was ever issued and no live scene took it.
 */
import { createLogger } from '@/lib/logger';
import { storedCourses, type StoredCourses } from '@/lib/course-saving/stored-course';
import { flushStageSave, markStagePersistenceDirty, useStageStore } from '@/lib/store/stage';
import type { Scene } from '@/lib/types/stage';
import type { PendingChange } from '@/lib/utils/stage-storage';

import {
  rewriteSceneMediaReference,
  rewriteStageMediaReference,
  sceneCarriesMediaReference,
  stageCarriesMediaReference,
  type GeneratedMediaReferenceRewrite,
} from './generated-media-references';
import {
  recordMediaAllocation,
  recordPendingMediaAllocation,
  type PendingMediaAllocation,
} from './pending-media-allocations';

const log = createLogger('MediaReferenceWriteBack');

/**
 * `written` — at least one slot now holds the allocated id.
 * `held` — no surface of this course references the placeholder yet, so the
 * allocation is parked under it until the slide that wants it is committed.
 *
 * Either way the allocation is recorded for the course's session, so a snapshot
 * captured before this call cannot write the placeholder back later.
 */
export type MediaReferenceWriteBackResult = 'written' | 'held';

/**
 * A write-back that could not complete.
 *
 * `allocationRetained` is the caller's whole decision: `true` means the ids may
 * already be referenced by the document, or are parked for a later attempt, and
 * deleting them would destroy media something points at. Only `false` — no
 * store write was ever issued and nothing took the ids — permits reclamation.
 */
export class MediaReferenceWriteBackError extends Error {
  override readonly name = 'MediaReferenceWriteBackError';

  constructor(
    override readonly cause: unknown,
    readonly allocationRetained: boolean,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

function rewriteOf(allocation: PendingMediaAllocation): GeneratedMediaReferenceRewrite {
  return {
    placeholderRef: allocation.placeholderRef,
    assetId: allocation.assetId,
    ...(allocation.posterAssetId ? { posterAssetId: allocation.posterAssetId } : {}),
  };
}

/** Clone a scene deeply enough that a rewrite cannot mutate store state. */
function cloneScene(scene: Scene): Scene {
  return structuredClone(scene);
}

function applyToLiveStage(stageId: string, rewrite: GeneratedMediaReferenceRewrite): boolean {
  const state = useStageStore.getState();
  if (state.stage?.id !== stageId) return false;

  const dirty: PendingChange[] = [];
  const scenes = state.scenes.map((scene) => {
    if (!sceneCarriesMediaReference(scene, rewrite.placeholderRef)) return scene;
    const next = cloneScene(scene);
    if (!rewriteSceneMediaReference(next, rewrite)) return scene;
    dirty.push({ kind: 'scene', sceneId: next.id });
    return next;
  });

  let stage = state.stage;
  if (stageCarriesMediaReference(stage, rewrite.placeholderRef)) {
    const nextStage = structuredClone(stage);
    if (rewriteStageMediaReference(nextStage, rewrite)) {
      stage = nextStage;
      dirty.push({ kind: 'stage' });
    }
  }

  if (dirty.length === 0) return false;
  // Order matters: the store must already hold the rewrite when the mark
  // schedules the next flush, so the snapshot that flush captures carries it.
  useStageStore.setState({ scenes, stage });
  markStagePersistenceDirty(dirty);
  return true;
}

/**
 * Point the document at stored bytes.
 *
 * Throws {@link MediaReferenceWriteBackError} if the document store refuses the
 * write. The allocation is placed or parked before the throw whenever the ids
 * could be referenced; the caller reclaims only when `allocationRetained` is
 * false.
 */
export async function persistGeneratedMediaReference(
  allocation: PendingMediaAllocation,
  /** Courses reached some other way than the app does (the one-way importer's fenced ones). */
  courses?: StoredCourses,
): Promise<MediaReferenceWriteBackResult> {
  const { stageId } = allocation;
  const rewrite = rewriteOf(allocation);
  // The course on screen is saved as any edit of it is.
  if (!courses && applyToLiveStage(stageId, rewrite)) {
    recordMediaAllocation(allocation);
    await flushStageSave().catch((error: unknown) => {
      throw new MediaReferenceWriteBackError(error, true);
    });
    return 'written';
  }
  // Set before the write is sent, never after it succeeds: a rejected request
  // does not prove the server did not apply it, so an attempted write is enough
  // to make the ids possibly-referenced.
  let changing = false;
  try {
    const written = await (courses ?? storedCourses).change(stageId, ({ stage, scenes }) => {
      const changed = [
        ...scenes.map((scene) => rewriteSceneMediaReference(scene, rewrite)),
        rewriteStageMediaReference(stage, rewrite),
      ].some(Boolean);
      if (changed) {
        changing = true;
        // Visible while the write is on its way: a save that flushes meanwhile
        // carries a snapshot taken before the rewrite, and is corrected from
        // this record.
        recordMediaAllocation(allocation);
      }
      return changed;
    });
    // Looked at again after the read: the slide may have come on screen since.
    // No await may come between this and the parking below: a scene committed in
    // between would look for an entry that is not there yet.
    if (applyToLiveStage(stageId, rewrite) || written) {
      recordMediaAllocation(allocation);
      return 'written';
    }
  } catch (error) {
    // What the server did or did not take, the page on screen must not stay
    // behind it. A record is kept only where the bytes are: one for bytes the
    // caller is about to reclaim would let a later save name a deleted id.
    const placedLive = applyToLiveStage(stageId, rewrite);
    if (placedLive) recordMediaAllocation(allocation);
    else if (changing) recordPendingMediaAllocation(allocation);
    throw new MediaReferenceWriteBackError(error, placedLive || changing);
  }
  recordPendingMediaAllocation(allocation);
  log.info(
    `No slot of stage ${stageId} references ${allocation.placeholderRef} yet; holding the allocation until its scene arrives.`,
  );
  return 'held';
}
