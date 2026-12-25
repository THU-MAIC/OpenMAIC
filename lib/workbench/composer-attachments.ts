/**
 * The composer's attachments as one ordered list.
 *
 * Every file the teacher adds -- picked, pasted, dropped, or handed over from
 * the knowledge base -- is one entry with an id fixed when it is added. The
 * entry changes state in place (uploading -> staged, or -> failed), so a card
 * never moves because another upload finished first, and the count against the
 * per-message cap is simply the length of the list.
 *
 * Pure functions only: `useComposerMaterials` owns the list and the uploads,
 * and these decide what each event does to it.
 */
import { materialContentUrl, type MaterialExtractionState } from './material-library-client';
import type { WorkbenchMaterial } from './session-store';
import { MAX_COMPOSER_MATERIALS } from './material-upload-scheduling';

interface AttachmentBase {
  /** Fixed when the entry is added; never reused within a composer. */
  readonly id: string;
  readonly name: string;
  /** Resolved MIME (may be empty for a library material without one). */
  readonly mime: string;
  readonly size: number;
  /** A local object URL for an image picked on this device (revoked on removal or send). */
  readonly previewUrl?: string;
}

export interface UploadingAttachment extends AttachmentBase {
  readonly status: 'uploading';
  readonly file: File;
  /** Share of the bytes sent, 0 to 1. */
  readonly progress: number;
}

export interface FailedAttachment extends AttachmentBase {
  readonly status: 'failed';
  readonly file: File;
  /** Why, in the user's language. */
  readonly reason: string;
  /** The same in a few words, for where `reason` would not fit on one line. */
  readonly brief?: string;
  /** Sending the same file again can help (a network or server failure). */
  readonly retryable: boolean;
}

export interface StagedAttachment extends AttachmentBase {
  readonly status: 'staged';
  readonly material: WorkbenchMaterial;
}

export type ComposerAttachment = UploadingAttachment | FailedAttachment | StagedAttachment;

/** The cards the attachment area shows: a staged material the draft names inline (`@`) has none. */
export function visibleAttachments(
  list: readonly ComposerAttachment[],
  hidden?: (materialId: string) => boolean,
): ComposerAttachment[] {
  return list.filter(
    (entry) => !(entry.status === 'staged' && hidden?.(entry.material.materialId)),
  );
}

/** Slots left under the per-message cap. Failed entries still hold theirs. */
export function attachmentRoom(list: readonly ComposerAttachment[]): number {
  return Math.max(0, MAX_COMPOSER_MATERIALS - list.length);
}

/**
 * Upload statuses whose cause sending the same file again cannot fix: too
 * large (413), a type the workbench does not accept (415), the owner's
 * material quota (429) or storage (507). Anything else -- a dropped
 * connection, a server error -- may work the next time.
 */
const FINAL_UPLOAD_STATUSES: ReadonlySet<number> = new Set([413, 415, 429, 507]);

export function isRetryableUploadFailure(status: number | undefined): boolean {
  return status === undefined || !FINAL_UPLOAD_STATUSES.has(status);
}

/**
 * Settle the upload with this id, if it is still uploading. An entry that
 * was removed meanwhile is not brought back: the answer is dropped and the
 * list returned as it was. One id has at most one upload in flight: a retry
 * starts from `failed`, after the earlier request has settled, and ids are
 * never reused.
 */
function settleUpload(
  list: readonly ComposerAttachment[],
  id: string,
  next: (entry: UploadingAttachment) => ComposerAttachment,
): readonly ComposerAttachment[] {
  const at = list.findIndex((entry) => entry.id === id && entry.status === 'uploading');
  if (at < 0) return list;
  const copy = list.slice();
  copy[at] = next(list[at] as UploadingAttachment);
  return copy;
}

export function withUploadProgress(
  list: readonly ComposerAttachment[],
  id: string,
  progress: number,
): readonly ComposerAttachment[] {
  return settleUpload(list, id, (entry) => ({ ...entry, progress }));
}

/** A finished upload takes its entry's place, keeping its local preview. */
export function withUploadStaged(
  list: readonly ComposerAttachment[],
  id: string,
  material: WorkbenchMaterial,
): readonly ComposerAttachment[] {
  return settleUpload(list, id, ({ file: _file, progress: _progress, ...entry }) => ({
    ...entry,
    status: 'staged',
    name: material.name || entry.name,
    mime: material.mimeType || entry.mime,
    size: material.bytes || entry.size,
    material,
  }));
}

export function withUploadFailed(
  list: readonly ComposerAttachment[],
  id: string,
  failure: { reason: string; brief?: string; retryable: boolean },
): readonly ComposerAttachment[] {
  return settleUpload(list, id, ({ progress: _progress, ...entry }) => ({
    ...entry,
    status: 'failed',
    ...failure,
  }));
}

/** A failed entry, back to uploading; undefined if it cannot be retried. */
export function retryingEntry(
  list: readonly ComposerAttachment[],
  id: string,
): UploadingAttachment | undefined {
  const entry = list.find((item) => item.id === id);
  if (entry?.status !== 'failed' || !entry.retryable) return undefined;
  const { reason: _reason, brief: _brief, retryable: _retryable, ...rest } = entry;
  return { ...rest, status: 'uploading', progress: 0 };
}

/**
 * What stops a send, if anything: a failed upload (the teacher must retry or
 * remove it, or the message would leave without it), a file the host refused,
 * then an upload still on its way. A material still being parsed or
 * transcribed does not: it is already in the library and goes with the message.
 * `extraction` is by material id.
 */
export type AttachmentSendBlock =
  | { readonly kind: 'failed'; readonly count: number }
  | { readonly kind: 'refused'; readonly errorCode?: string }
  | { readonly kind: 'uploading'; readonly count: number };

export function attachmentSendBlock(
  list: readonly ComposerAttachment[],
  extraction: Readonly<
    Record<string, Pick<MaterialExtractionState, 'reasonCode' | 'errorCode'>>
  > = {},
): AttachmentSendBlock | null {
  const failed = list.filter((entry) => entry.status === 'failed').length;
  if (failed > 0) return { kind: 'failed', count: failed };
  for (const entry of list) {
    const state = entry.status === 'staged' ? extraction[entry.material.materialId] : undefined;
    if (state?.reasonCode === 'refused') return { kind: 'refused', errorCode: state.errorCode };
  }
  const uploading = list.filter((entry) => entry.status === 'uploading').length;
  if (uploading > 0) return { kind: 'uploading', count: uploading };
  return null;
}

/** Image types every browser shows from a local object URL. */
const PREVIEWABLE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export function isPreviewableImage(mime: string | undefined): boolean {
  return !!mime && PREVIEWABLE_IMAGE_TYPES.has(mime.toLowerCase());
}

/** Where a card's thumbnail comes from: the local copy, else the library's original. */
export function attachmentImageSrc(entry: ComposerAttachment): string | undefined {
  if (entry.previewUrl) return entry.previewUrl;
  if (entry.status === 'staged' && isPreviewableImage(entry.mime)) {
    return materialContentUrl(entry.material.materialId);
  }
  return undefined;
}
