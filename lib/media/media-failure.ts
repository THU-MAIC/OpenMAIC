/**
 * What a failed media task means, and whether asking again could change it.
 *
 * A media task fails for three different reasons, and the difference has to be
 * visible in one place rather than re-derived at every affordance.
 *
 * A transient failure — a timed-out provider, a dropped connection — is worth a
 * Retry, and says nothing to the user beyond that.
 *
 * A refusal of the content or the configuration is not retryable at all: the
 * provider declined the content, or generation is switched off. Nothing the
 * user does changes either, so the element says why instead of offering a
 * button that would spend a provider call to fail identically.
 *
 * A full asset store is a third thing, and it took a review round to separate
 * it from the second. It is neither the content's fault nor the
 * configuration's: it is an environmental condition an operator clears in one
 * environment variable. So it says why — a Retry with no explanation would look
 * like an ordinary failure — and it still offers the Retry, because after the
 * ceiling is raised that Retry is the only way back, and it costs nothing: the
 * bytes were kept, so it re-attempts the upload rather than the generation. It
 * is never retried automatically, by a reload or otherwise, so nothing about
 * this re-bills anyone.
 *
 * Every code here is written to the local media table, so it survives a reload
 * as a `failed` task instead of being paid for again.
 */

import { hostErrorText } from '@/lib/i18n/error-text';
import { ERROR_CODES } from '@/runtime/contract/schema/error-codes';

/** The store is full. Raised by the asset layer, not by a generation route. */
export const ASSET_QUOTA_EXCEEDED = 'ASSET_QUOTA_EXCEEDED';

/**
 * The store refused these bytes for good (too large, an unsupported type) and
 * nothing can produce them again: media the user inserted or imported, which
 * has no generation request to retry. Written by the one-way import of
 * pre-server browser data; the element shows as failed, without a Retry.
 */
export const ASSET_REFUSED = 'ASSET_REFUSED';

/**
 * Codes no retry can change.
 *
 * `CONTENT_SENSITIVE` is the provider's refusal of this content and
 * `GENERATION_DISABLED` is the deployment's refusal of this kind of media;
 * asking again produces the same answer and another provider call.
 * `ASSET_QUOTA_EXCEEDED` is deliberately NOT here — see the module comment.
 *
 * Anything else, including an absent code, stays retryable: an unknown failure
 * is treated as transient, because the cost of one extra attempt is much
 * smaller than the cost of a slide that can never be recovered.
 */
export const PERMANENT_MEDIA_FAILURE_CODES: ReadonlySet<string> = new Set([
  'CONTENT_SENSITIVE',
  'GENERATION_DISABLED',
  ASSET_REFUSED,
]);

/** Whether a failed task may be tried again, by a person asking for it. */
export function isRetryableMediaFailure(task: { readonly errorCode?: string }): boolean {
  return task.errorCode === undefined || !PERMANENT_MEDIA_FAILURE_CODES.has(task.errorCode);
}

/**
 * Whether this failure means the asset store had no room for THIS write.
 *
 * The ceiling is deployment-wide but the check is per write -- the store asks
 * whether the bytes in hand fit in the headroom that is left -- so a refusal is
 * evidence about one blob, and only weak evidence about the next one.
 *
 * A path whose refusals are free acts on that -- narration adoption attempts
 * every clip smaller than the smallest one already refused in the same run,
 * because one clip that does not fit says nothing about a shorter one behind
 * it, while saying everything about one at least as long.
 */
export function isStorageFullFailure(errorCode: string | undefined): boolean {
  return errorCode === ASSET_QUOTA_EXCEEDED;
}

/**
 * The message to show above the Retry affordance, for a failure that has one.
 *
 * `GENERATION_DISABLED` is absent on purpose: a disabled generation setting has
 * its own state in the renderer, painted before any failure is considered.
 */
export function mediaFailureNotice(
  t: (key: string, options?: Record<string, unknown>) => string,
  errorCode: string | undefined,
  type: 'image' | 'video',
): string | undefined {
  const host = hostErrorText(t, errorCode);
  if (host) return host;
  if (errorCode === 'CONTENT_SENSITIVE') return t('settings.mediaContentSensitive');
  if (errorCode === ASSET_QUOTA_EXCEEDED) return t('settings.mediaStorageFull');
  const codes: Record<string, string> = ERROR_CODES;
  if (!errorCode || codes[errorCode] !== 'copy') return undefined;
  if (type === 'image') {
    const image = t(`imageErrors.${errorCode}`, { defaultValue: '', fallbackLng: false });
    if (image) return image;
  }
  return t(`errors.${errorCode}`);
}
