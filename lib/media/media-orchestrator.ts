/**
 * Media Retry
 *
 * Retries one failed image or video. The server generates it: the open
 * classroom hands the element to a generation run. Only media this browser
 * already holds is handled here, because no server can: bytes a full asset
 * store refused, or the only copy of an old course's own media. A Retry
 * uploads those instead of buying them again.
 *
 * The document outlives this browser, so the bytes go to the asset pool first
 * and the id the pool allocated is written back into the document. Only then
 * is the task done. The local `mediaFiles` table is a device cache (and the
 * keeper of bytes a full store refused), never the source of truth.
 */

import { useMediaGenerationStore, type MediaTask } from '@/lib/store/media-generation';
import { mayGenerateForStage } from '@/lib/classroom/generation-permission';
import { db, mediaFileKey, type MediaFileRecord } from '@/lib/device-storage/database';
import { commitToPool, type PoolCommitOutcome } from '@/lib/media/commit-to-pool';
import { isRetryableMediaFailure } from '@/lib/media/media-failure';
import {
  MediaReferenceWriteBackError,
  persistGeneratedMediaReference,
  type MediaReferenceWriteBackResult,
} from '@/lib/media/persist-media-reference';
import {
  forgetMediaAllocation,
  pendingMediaAllocation,
  takePendingMediaAllocations,
  type PendingMediaAllocation,
} from '@/lib/media/pending-media-allocations';
import { createLogger } from '@/lib/logger';
import { RunApiError } from '@/lib/generation-run-client/api';
import { runMediaRetryFor } from '@/lib/generation-run-client/run-media';

const log = createLogger('MediaOrchestrator');

/** Media this browser holds for an element whose document still waits for it. */
interface KeptMediaBytes {
  readonly blob: Blob;
  readonly mimeType: string;
  readonly poster?: Blob;
  readonly posterMimeType?: string;
}

/**
 * Retry a single failed media task.
 */
export async function retryMediaTask(
  elementId: string,
  _target?: { readonly elementId: string; readonly sceneId?: string; readonly slideId?: string },
): Promise<void> {
  const task = useMediaGenerationStore.getState().getTask(elementId);
  if (!task || task.status !== 'failed') return;

  // The affordance that calls this is already hidden for a refusal of the
  // content or the configuration, and where generation is not permitted.
  // Refusing here too is what makes the render condition and the action
  // precondition the same rule rather than two that can drift.
  if (!(task.retryable ?? isRetryableMediaFailure(task))) return;
  if (!mayGenerateForStage(task.stageId)) return;

  // Bytes that reached the pool but whose reference never reached the document.
  //
  // A write-back that fails with the allocation retained parks it, and nothing
  // is written to the local media table, because that write only happens after
  // a successful write-back. So the bytes are in the pool, the document still
  // carries the placeholder, and this browser holds no cached copy -- a Retry
  // that generated it again would pay for the media a second time and allocate a
  // second asset for bytes the pool already has, with the first
  // one left for server-side reclamation.
  const parked = pendingMediaAllocation(task.stageId, elementId);
  if (parked) {
    useMediaGenerationStore.getState().markPendingForRetry(elementId);
    let outcome: MediaReferenceWriteBackResult;
    try {
      outcome = await persistGeneratedMediaReference(parked);
    } catch (error) {
      // Still parked, still retryable, and still nothing generated: the next
      // Retry comes back through here.
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`Write-back retry failed for ${elementId}:`, message);
      useMediaGenerationStore.getState().markFailed(elementId, message);
      return;
    }
    // The object URL is minted by the commit that parked this, so it is present
    // in practice; an allocation without one degrades to resolving the
    // allocated id through the asset lease, which is what a fresh browser does.
    const objectUrl = parked.objectUrl ?? '';
    if (outcome === 'held') {
      // The slide this belongs to still has not been built. The allocation
      // stays parked and the task stays keyed by the placeholder the document
      // carries, so the request reads as answered and nothing asks again.
      useMediaGenerationStore.getState().markDone(elementId, objectUrl, parked.posterObjectUrl);
      return;
    }
    // Placed. Taking the entry is what keeps a later rewrite of an
    // already-rewritten slot from looking possible; the non-draining record
    // stays, because a snapshot captured before this rewrite still has to be
    // corrected at the write boundary.
    takePendingMediaAllocations(task.stageId, [elementId]);
    useMediaGenerationStore
      .getState()
      .rekeyDone(
        elementId,
        parked.assetId,
        objectUrl,
        parked.posterObjectUrl,
        parked.posterAssetId,
      );
    return;
  }

  // Bytes this browser already holds for the element, whatever put them there:
  // a store that refused the upload and kept them, or a course generated before
  // this application stored media server-side. The condition is the bytes, not
  // the error code: an upload refused for room and then retried into a network
  // failure has lost its code but not its bytes.
  const kept = await keptMediaBytes(task);
  // Re-read after the await: only a still-failed task may be retried, and the
  // check has to come BEFORE the state is destroyed, or a recoverable failure
  // becomes a slide stuck at `pending` with no affordance left to recover it.
  if (useMediaGenerationStore.getState().getTask(elementId)?.status !== 'failed') return;
  if (kept) {
    useMediaGenerationStore.getState().markPendingForRetry(elementId);
    await uploadKeptMedia(task, kept);
    return;
  }

  // No open classroom to follow the generation: the element stays as it is.
  const generate = runMediaRetryFor(task.stageId);
  if (!generate) return;
  useMediaGenerationStore.getState().markPendingForRetry(elementId);
  try {
    await generate(elementId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`Media retry for ${elementId} was refused:`, message);
    const refusal = error instanceof RunApiError ? error.errorCode : undefined;
    useMediaGenerationStore
      .getState()
      .markFailed(elementId, task.error ?? message, refusal ?? task.errorCode);
    return;
  }
  // The run keeps the element's state from here on; a failure recorded in this
  // browser would come back over it after a reload.
  await db.mediaFiles.delete(mediaFileKey(task.stageId, elementId)).catch(() => {});
}

/**
 * The bytes kept for an element, under either key this application has used.
 *
 * Bytes a full store refused, and media from before server-backed storage, are
 * keyed by the placeholder itself (`${stageId}:gen_img_3`). Media stored since
 * is cached under the allocated id (`${stageId}:ast_…`) with the placeholder it
 * replaced in `placeholderRef`, and a document that carries the placeholder
 * again (a rollback, a restored backup) adopts that. A row may carry the error
 * its bytes were refused with; one without bytes (a failure record, or only a
 * hosted URL) is nothing to upload.
 */
async function keptMediaBytes(task: MediaTask): Promise<KeptMediaBytes | undefined> {
  const { stageId, elementId, type } = task;
  const holdsBytes = (row: MediaFileRecord | undefined) => !!row?.blob && row.blob.size > 0;
  let row = await db.mediaFiles.get(mediaFileKey(stageId, elementId)).catch(() => undefined);
  if (!holdsBytes(row)) {
    // `placeholderRef` is not indexed, so this is a stage-scoped scan.
    const rows = await db.mediaFiles
      .where('stageId')
      .equals(stageId)
      .toArray()
      .catch(() => [] as MediaFileRecord[]);
    // The newest: a superseded image's row may name the same placeholder.
    row = rows
      .filter((candidate) => candidate.placeholderRef === elementId && holdsBytes(candidate))
      .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))[0];
  }
  if (!row) return undefined;
  const poster = row.poster && row.poster.size > 0 ? row.poster : undefined;
  return {
    blob: row.blob,
    mimeType: storedMediaType(row.blob, type === 'video' ? 'video/mp4' : 'image/png'),
    ...(poster ? { poster, posterMimeType: storedMediaType(poster, 'image/jpeg') } : {}),
  };
}

// ==================== Internal ====================

/** What the media write-back leaves behind for the task to read. */
interface MediaPlacement {
  readonly result: MediaReferenceWriteBackResult;
  readonly objectUrl: string;
  readonly posterObjectUrl?: string;
  readonly posterAssetId?: string;
}

/**
 * Allocate a video's poster, and never let it cost the video.
 *
 * A poster is decorative: it is written only into a slot that has none of its
 * own. Letting its upload fail the commit would discard a stored video and send
 * the retry to submit the most expensive job in the system a second time, so a
 * poster failure costs the poster and nothing else.
 *
 * It goes through the same primitive as everything else this browser puts in
 * the pool, with both later steps empty, because a poster is a bare allocation:
 * it holds no reference of its own in the document (it rides in the slot its
 * video fills) and no row of its own in the cache (it rides in its video's
 * row). It retains nothing on a refusal for the same reason — there is no key a
 * later attempt would look for it under, and its video's row already carries
 * the bytes.
 */
async function allocatePoster(args: {
  elementId: string;
  stageId: string;
  posterBlob: Blob;
  posterMimeType?: string;
}): Promise<string | undefined> {
  const outcome = await commitToPool<void>({
    slot: args.elementId,
    bytes: args.posterBlob,
    mimeType: args.posterMimeType ?? args.posterBlob.type,
    writeBack: async () => undefined,
    mirror: async () => undefined,
  });
  if (outcome.status === 'stored') return outcome.assetId;
  log.warn(`Poster allocation failed for ${args.elementId}; keeping the video:`, outcome.error);
  return undefined;
}

/**
 * Upload kept bytes: pool first, then the document, then the local cache, and
 * only then the task.
 *
 * Order is the contract, and `commitToPool` holds it. A reference reaches the
 * document only after `put` returned an id, so the document can never name
 * bytes that were not stored; a failure anywhere before the write-back leaves
 * the placeholder in place. The row holding the bytes is NOT removed first: it
 * may be the only copy until an upload succeeds.
 */
async function uploadKeptMedia(task: MediaTask, kept: KeptMediaBytes): Promise<void> {
  const { stageId, elementId, type } = task;
  const { blob, mimeType, poster: posterBlob, posterMimeType } = kept;
  const params = JSON.stringify({
    aspectRatio: task.params.aspectRatio,
    style: task.params.style,
  });
  useMediaGenerationStore.getState().markGenerating(elementId);

  const commit = commitToPool<MediaPlacement>({
    slot: elementId,
    bytes: blob,
    mimeType,
    writeBack: async (assetId) => {
      const posterAssetId = posterBlob
        ? await allocatePoster({
            elementId,
            stageId,
            posterBlob,
            ...(posterMimeType ? { posterMimeType } : {}),
          })
        : undefined;

      // Minted before the write-back, not after it, so the allocation the
      // funnel may park in the same turn as its decision is complete: an entry
      // drained a microtask later must carry the bytes this tab can already
      // render.
      const objectUrl = URL.createObjectURL(blob);
      const posterObjectUrl = posterBlob ? URL.createObjectURL(posterBlob) : undefined;
      const allocation: PendingMediaAllocation = {
        stageId,
        placeholderRef: elementId,
        assetId,
        posterAssetId,
        objectUrl,
        posterObjectUrl,
      };

      try {
        const result = await persistGeneratedMediaReference(allocation);
        return { result, objectUrl, posterObjectUrl, posterAssetId };
      } catch (error) {
        // The funnel places or parks the allocation whenever the ids could be
        // referenced, and says so. Reclaiming is for the one case where nothing
        // can possibly hold them — otherwise a lost response would take an
        // asset the persisted document already names.
        if (error instanceof MediaReferenceWriteBackError && error.allocationRetained) throw error;
        URL.revokeObjectURL(objectUrl);
        if (posterObjectUrl) URL.revokeObjectURL(posterObjectUrl);
        // Forgetting is all a browser does here. The record outlives the parked
        // queue, so leaving it behind would let a later save stamp an id whose
        // bytes nothing references — and the placeholder it replaced would be
        // gone with it, which reads as "already generated" and stops any retry.
        //
        // The bytes themselves are NOT deleted. Asset deletion is refused to
        // every browser, because the principal it scopes to is shared and would
        // let any caller destroy another author's media. The entry does not
        // need a browser to release it: no document write ever commits this
        // allocation, so it stays pending and the collector's entry pass takes
        // it once ASSET_PENDING_TTL_MS has elapsed.
        forgetMediaAllocation(stageId, elementId);
        throw error;
      }
    },
    // Local cache for this tab only. The document already points at the pool,
    // so a failed cache write costs a re-download, never the media.
    mirror: async (assetId) => {
      await db.mediaFiles
        .put({
          id: mediaFileKey(stageId, assetId),
          stageId,
          type,
          blob,
          mimeType,
          size: blob.size,
          poster: posterBlob,
          placeholderRef: elementId,
          prompt: task.prompt,
          params,
          createdAt: Date.now(),
        })
        .catch((error: unknown) => {
          log.warn(`Local media cache write failed for ${assetId}:`, error);
        });
    },
  });

  // A write-back that fails throws; the bytes are kept for it all the same.
  const outcome = await commit.catch(
    (error: unknown): PoolCommitOutcome<MediaPlacement> => ({ status: 'failed', error }),
  );
  if (outcome.status !== 'stored') {
    const { error } = outcome;
    const message = error instanceof Error ? error.message : String(error);
    const errorCode = outcome.status === 'refused-retained' ? outcome.code : undefined;
    log.error(`Failed ${elementId}:`, message);
    useMediaGenerationStore.getState().markFailed(elementId, message, errorCode);
    // The failure survives a reload, and is recorded around the bytes rather
    // than over them, so the next Retry uploads them again.
    await db.mediaFiles
      .put({
        id: mediaFileKey(stageId, elementId),
        stageId,
        type,
        blob,
        mimeType,
        size: blob.size,
        ...(posterBlob ? { poster: posterBlob } : {}),
        placeholderRef: elementId,
        prompt: task.prompt,
        params,
        error: message,
        errorCode,
        createdAt: Date.now(),
      })
      .catch(() => {}); // best-effort
    return;
  }

  const { result, objectUrl, posterObjectUrl, posterAssetId } = outcome.placement;
  const store = useMediaGenerationStore.getState();
  if (result === 'held') {
    // The slide this media belongs to has not been built yet. The funnel holds
    // the allocation; the task stays keyed by the placeholder the document
    // still carries, so the request reads as answered.
    store.markDone(elementId, objectUrl, posterObjectUrl);
  } else {
    store.rekeyDone(elementId, outcome.assetId, objectUrl, posterObjectUrl, posterAssetId);
  }
  // The bytes live under the allocated id now, so the row kept under the
  // placeholder is a stale duplicate.
  await db.mediaFiles.delete(mediaFileKey(stageId, elementId)).catch(() => {});
}

/**
 * The content type to record for stored bytes.
 *
 * A generic or empty type carries no information and must not become the
 * asset's recorded type: the pool mints its object URL from it, and `<video>`
 * will not play a source it is told is an octet stream.
 */
function storedMediaType(blob: Blob, fallback: string): string {
  const declared = blob.type.trim();
  return declared && declared !== 'application/octet-stream' ? declared : fallback;
}
