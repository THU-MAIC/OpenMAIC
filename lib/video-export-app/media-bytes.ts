/**
 * Byte resolution for the media a video export bundles.
 *
 * App-side / impure: reads the asset pool, Dexie records and the network.
 */
import type { MediaFileRecord } from '@/lib/device-storage/database';
import type { MediaTask } from '@/lib/store/media-generation';
import { allocatedMediaReference } from '@/lib/media/pending-media-allocations';
import { resolveStoredBytes } from '@/lib/media/resolve-stored-bytes';

/**
 * Resolve one media asset's bytes: pool first, then the Dexie compatibility
 * row (with its CDN `ossKey` as a byte source when the local blob is empty),
 * then the task's resolved URL -- every level gated on the media-resolution
 * state machine so an in-flight regeneration suppresses stale bytes.
 */
export async function resolveMediaBytesWithFallback(
  assetId: string,
  record: MediaFileRecord | undefined,
  stageId?: string,
): Promise<Blob | null> {
  return resolveStoredBytes(assetId, {
    stageId,
    record,
    resolutionGating: true,
    compatRowCdnFallback: true,
    taskUrlFallback: true,
    fetchPolicy: { requireOk: true, requireNonEmpty: true },
  });
}

/**
 * Resolve a `play_video` target's bytes, or `null` when there is no finished
 * video to export.
 *
 * `task` is the one that governs the element. A finished video can still be
 * named only by it: the document keeps the generation placeholder until the
 * write-back (or this tab's copy of it) catches up, and the canvas plays the
 * video through the task meanwhile. The export has to follow the same reference,
 * or it drops a video the learner can see. When the write-back failed outright
 * the task says so and the stored bytes are known only to the allocation record.
 */
export async function resolveVideoBytes(
  ref: string,
  record: MediaFileRecord | undefined,
  stageId: string,
  task: MediaTask | undefined,
): Promise<Blob | null> {
  if (task?.status === 'pending' || task?.status === 'generating') return null;
  let bytes = await resolveMediaBytesWithFallback(ref, record, stageId);
  if (!bytes) {
    const finishedRef =
      (task?.status === 'done' && task.objectUrl) || allocatedMediaReference(stageId, ref)?.assetId;
    if (finishedRef && finishedRef !== ref) {
      bytes = await resolveMediaBytesWithFallback(finishedRef, undefined, stageId);
    }
  }
  // Storage hosts often serve a generic type, which some browsers refuse to play.
  return bytes && !bytes.type.startsWith('video/')
    ? new Blob([bytes], { type: record?.mimeType || 'video/mp4' })
    : bytes;
}
