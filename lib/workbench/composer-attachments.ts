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
  /** Bumped by every retry: only the current attempt may settle the entry. */
  readonly attempt: number;
}

export interface FailedAttachment extends AttachmentBase {
  readonly status: 'failed';
  readonly file: File;
  /** Why, in the user's language. */
  readonly reason: string;
  /** Sending the same file again can help (a network or server failure). */
  readonly retryable: boolean;
  readonly attempt: number;
}

export interface StagedAttachment extends AttachmentBase {
  readonly status: 'staged';
  readonly material: WorkbenchMaterial;
}

export type ComposerAttachment = UploadingAttachment | FailedAttachment | StagedAttachment;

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

/** The entry an upload may still settle: present, uploading, and the same attempt. */
export function liveUpload(
  list: readonly ComposerAttachment[],
  id: string,
  attempt: number,
): UploadingAttachment | undefined {
  const entry = list.find((item) => item.id === id);
  return entry?.status === 'uploading' && entry.attempt === attempt ? entry : undefined;
}

function replaceEntry(
  list: readonly ComposerAttachment[],
  id: string,
  replace: (entry: ComposerAttachment) => ComposerAttachment,
): ComposerAttachment[] {
  return list.map((entry) => (entry.id === id ? replace(entry) : entry));
}

export function withUploadProgress(
  list: readonly ComposerAttachment[],
  id: string,
  attempt: number,
  progress: number,
): readonly ComposerAttachment[] {
  if (!liveUpload(list, id, attempt)) return list;
  return replaceEntry(list, id, (entry) => ({ ...(entry as UploadingAttachment), progress }));
}

/**
 * A finished upload takes its entry's place. An entry that was removed (or
 * retried) meanwhile is not brought back: the answer is dropped.
 */
export function withUploadStaged(
  list: readonly ComposerAttachment[],
  id: string,
  attempt: number,
  material: WorkbenchMaterial,
): readonly ComposerAttachment[] {
  const entry = liveUpload(list, id, attempt);
  if (!entry) return list;
  return replaceEntry(list, id, () => ({
    id,
    status: 'staged',
    name: material.name || entry.name,
    mime: material.mimeType || entry.mime,
    size: material.bytes || entry.size,
    ...(entry.previewUrl ? { previewUrl: entry.previewUrl } : {}),
    material,
  }));
}

export function withUploadFailed(
  list: readonly ComposerAttachment[],
  id: string,
  attempt: number,
  failure: { reason: string; retryable: boolean },
): readonly ComposerAttachment[] {
  const entry = liveUpload(list, id, attempt);
  if (!entry) return list;
  return replaceEntry(list, id, () => ({
    id,
    status: 'failed',
    name: entry.name,
    mime: entry.mime,
    size: entry.size,
    ...(entry.previewUrl ? { previewUrl: entry.previewUrl } : {}),
    file: entry.file,
    attempt: entry.attempt,
    reason: failure.reason,
    retryable: failure.retryable,
  }));
}

/** A failed entry, back to uploading under a new attempt; undefined if it cannot be retried. */
export function retryingEntry(
  list: readonly ComposerAttachment[],
  id: string,
): UploadingAttachment | undefined {
  const entry = list.find((item) => item.id === id);
  if (entry?.status !== 'failed' || !entry.retryable) return undefined;
  return {
    id,
    status: 'uploading',
    name: entry.name,
    mime: entry.mime,
    size: entry.size,
    ...(entry.previewUrl ? { previewUrl: entry.previewUrl } : {}),
    file: entry.file,
    progress: 0,
    attempt: entry.attempt + 1,
  };
}

/**
 * What stops a send, if anything: a failed upload (the teacher must retry or
 * remove it, or the message would leave without it), then an upload still on
 * its way. A material still being parsed or transcribed does not: it is
 * already in the library and goes with the message.
 */
export type AttachmentSendBlock =
  | { readonly kind: 'failed'; readonly count: number }
  | { readonly kind: 'uploading'; readonly count: number };

export function attachmentSendBlock(
  list: readonly ComposerAttachment[],
): AttachmentSendBlock | null {
  const failed = list.filter((entry) => entry.status === 'failed').length;
  if (failed > 0) return { kind: 'failed', count: failed };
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

/**
 * The original of a library material, as the browser can show it: images are
 * served inline by `GET /api/materials/[id]/original`.
 */
export function materialOriginalUrl(materialId: string): string {
  return `/api/materials/${encodeURIComponent(materialId)}/original`;
}

/** Where a card's thumbnail comes from: the local copy, else the library's original. */
export function attachmentImageSrc(entry: ComposerAttachment): string | undefined {
  if (entry.previewUrl) return entry.previewUrl;
  if (entry.status === 'staged' && isPreviewableImage(entry.mime)) {
    return materialOriginalUrl(entry.material.materialId);
  }
  return undefined;
}
