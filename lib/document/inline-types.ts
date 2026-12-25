import { DEFAULT_RENDERABLE_TYPES } from '@openmaic/storage';

const INLINE_TYPES = new Set(DEFAULT_RENDERABLE_TYPES.map((type) => type.toLowerCase()));

/**
 * Whether an original of this type is served inline (opened in the tab)
 * rather than downloaded. The one decision behind both the response's
 * disposition and what the library page calls its link, so "Open" /
 * "Download original" says what the response does.
 */
export function opensInline(mime: string | null | undefined): boolean {
  return INLINE_TYPES.has((mime ?? '').toLowerCase());
}
