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
import { mutateDocument, type DocumentMigrationDeps } from '@/lib/document-store';
import { createLogger } from '@/lib/logger';
import { changeStoredCourse } from '@/lib/course-saving/stored-course';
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
  /** A document store other than the app's (the one-way importer's fenced one). */
  deps: Pick<DocumentMigrationDeps, 'store'> = {},
): Promise<MediaReferenceWriteBackResult> {
  const { stageId } = allocation;
  const rewrite = rewriteOf(allocation);
  let documentMatched = false;
  // Set immediately BEFORE handing a write to the store, never after it
  // resolves: a rejected request does not prove the server did not apply it,
  // so an attempted write is enough to make the ids possibly-referenced.
  let writeIssued = false;
  const issuingWrite = () => {
    if (writeIssued) return;
    writeIssued = true;
    // Visible from the moment a write is on the wire, not once the round trip
    // ends. A save that flushes during that trip carries a snapshot taken
    // before the rewrite, and the write boundary can only reconcile it against
    // a record that already exists — and a departing-course flush gets no
    // corrective pass afterwards, because the live store has moved on.
    recordMediaAllocation(allocation);
  };

  if (!deps.store) {
    // The course on screen is saved as any edit of it is.
    if (applyToLiveStage(stageId, rewrite)) {
      recordMediaAllocation(allocation);
      await flushStageSave().catch((error: unknown) => {
        throw new MediaReferenceWriteBackError(error, true);
      });
      return 'written';
    }
    let changing = false;
    try {
      const written = await changeStoredCourse(stageId, ({ stage, scenes }) => {
        const changed = [
          ...scenes.map((scene) => rewriteSceneMediaReference(scene, rewrite)),
          rewriteStageMediaReference(stage, rewrite),
        ].some(Boolean);
        if (changed) {
          changing = true;
          recordMediaAllocation(allocation);
        }
        return changed;
      });
      // Looked at again after the read: the slide may have come on screen since.
      if (applyToLiveStage(stageId, rewrite) || written) {
        recordMediaAllocation(allocation);
        return 'written';
      }
    } catch (error) {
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
  try {
    await mutateDocument(
      stageId,
      async (document, store) => {
        if (!document) return;
        const now = Date.now();
        for (const scene of document.scenes) {
          if (!rewriteSceneMediaReference(scene, rewrite)) continue;
          issuingWrite();
          await store.putScene(stageId, { ...scene, updatedAt: now });
          documentMatched = true;
        }
        if (rewriteStageMediaReference(document.stage, rewrite)) {
          issuingWrite();
          await store.putStage(stageId, { ...document.stage, updatedAt: now });
          documentMatched = true;
        }
      },
      deps,
    );
  } catch (error) {
    // Whatever the document did or did not receive, the live store must not be
    // left behind it: the next ordinary flush writes the live snapshot, and a
    // snapshot still holding the placeholder would undo the half that landed.
    const placedLive = applyToLiveStage(stageId, rewrite);
    const retained = placedLive || writeIssued;
    // Recorded only where the allocation survives — a record for bytes the
    // caller is about to reclaim would outlive them and let a later save stamp
    // a deleted id into the document, where it reads as "already generated" and
    // stops anything from retrying. A write that was issued already recorded
    // it above; this covers the branch where the live store took the rewrite
    // without any write having gone out.
    if (placedLive) recordMediaAllocation(allocation);
    else if (writeIssued) recordPendingMediaAllocation(allocation);
    throw new MediaReferenceWriteBackError(error, retained);
  }

  // No await may be introduced between this live check and the park below. The
  // two are one decision: a scene committed between them would reconcile
  // against a registry that does not hold the entry yet, and the entry it then
  // finds nothing to give would sit there answering the skip test forever. That
  // gap is exactly the defect this ordering exists to remove.
  const liveMatched = applyToLiveStage(stageId, rewrite);
  if (documentMatched || liveMatched) {
    // Placed. Every later snapshot that still carries this placeholder — a
    // queued save, an editor-history entry, a departing-course flush — is
    // rewritten from this record at the persistence write boundary.
    recordMediaAllocation(allocation);
    return 'written';
  }
  {
    recordPendingMediaAllocation(allocation);
    log.info(
      `No slot of stage ${stageId} references ${allocation.placeholderRef} yet; holding the allocation until its scene arrives.`,
    );
    return 'held';
  }
}
