import type { Slide } from '@openmaic/dsl';
import type { PptxDeckEntry } from './pptx-types.js';

// ── Text truncation ──
// Placeholder text is cut by user-perceived characters (grapheme clusters), so
// a cut never splits an accented letter, a surrogate pair or an emoji
// sequence.

const graphemeSegmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/** `text` split into grapheme clusters (code points where Segmenter is missing). */
function graphemes(text: string): string[] {
  return graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(text), (part) => part.segment)
    : Array.from(text);
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Cut `text` to at most `max` characters, the last one being "…". */
export function truncate(text: string, max: number): string {
  const clusters = graphemes(oneLine(text));
  return clusters.length > max ? `${clusters.slice(0, max - 1).join('')}…` : clusters.join('');
}

/** East Asian Wide and Fullwidth characters (CJK, Hangul, full-width forms). */
const WIDE_CHAR = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3fffd}]/u;
/** Emoji shown as pictures: default emoji presentation, flags, keycaps. */
const EMOJI_CLUSTER = /\p{Emoji_Presentation}|\p{Regional_Indicator}|️/u;

/**
 * Display width of one grapheme cluster in Latin character widths: 2 for wide
 * characters and emoji (including ZWJ, skin-tone and flag sequences), else 1.
 * Combining marks, joiners and variation selectors add nothing of their own:
 * they are part of the cluster they modify.
 */
function clusterWidth(cluster: string): number {
  if (WIDE_CHAR.test(cluster) || EMOJI_CLUSTER.test(cluster)) return 2;
  if (cluster.includes('‍') && /\p{Extended_Pictographic}/u.test(cluster)) return 2;
  return 1;
}

/** Cut `text` to one line of about `maxWidth` Latin character widths. */
export function truncateToWidth(text: string, maxWidth: number): string {
  const clusters = graphemes(oneLine(text));
  const widths = clusters.map(clusterWidth);
  if (widths.reduce((sum, w) => sum + w, 0) <= maxWidth) return clusters.join('');
  // Room for the ellipsis (width 1) is reserved before taking clusters.
  let width = 0;
  let count = 0;
  while (count < clusters.length && width + widths[count] <= maxWidth - 1) {
    width += widths[count];
    count++;
  }
  return `${clusters.slice(0, count).join('')}…`;
}

export function slidesOnlyDeck(slideCount: number): PptxDeckEntry[] {
  return Array.from({ length: slideCount }, (_, slideIndex) => ({
    kind: 'slide' as const,
    slideIndex,
  }));
}

/**
 * 1-based PPTX slide number for each slide id, after placeholders are
 * inserted. Slide-to-slide links resolve through this map.
 */
export function pptxSlideNumbers(
  deck: readonly PptxDeckEntry[],
  slides: readonly Slide[],
): Map<string, number> {
  const numbers = new Map<string, number>();
  deck.forEach((entry, position) => {
    if (entry.kind === 'slide') {
      const slide = slides[entry.slideIndex];
      if (slide) numbers.set(slide.id, position + 1);
    }
  });
  return numbers;
}
