/**
 * Narration caption chunking and weighted-progress selection for the
 * standalone player.
 *
 * Long speech lines are split into chunks that fit comfortably inside the
 * fixed-height (~2-line) caption strip below the scene:
 * 1. at sentence ends (`.!?` before whitespace/end, `。！？`);
 * 2. at clause punctuation (`，、；：—…`, `;` before whitespace/end, and ASCII
 *    `,` / `:` only before whitespace so tokens like `std::map` stay whole);
 * 3. at whitespace; and finally
 * 4. between Unicode code points when a single run still exceeds the budget.
 *
 * Short neighbours are merged back together up to the budget (~42 CJK chars
 * or ~110 Latin chars, scaled linearly for mixed text).
 */

/** Maximum CJK-only characters per caption chunk. */
export const MAX_CAPTION_CJK_CHARS = 42;
/** Maximum Latin/ASCII-only characters per caption chunk. */
export const MAX_CAPTION_LATIN_CHARS = 110;

// Exact integer weights avoid floating-point drift at the boundary:
// 42 CJK chars = 42 * 110 = 4620; 110 Latin chars = 110 * 42 = 4620.
const CJK_WEIGHT = MAX_CAPTION_LATIN_CHARS;
const LATIN_WEIGHT = MAX_CAPTION_CJK_CHARS;
const MAX_CHUNK_WEIGHT = MAX_CAPTION_CJK_CHARS * MAX_CAPTION_LATIN_CHARS;

/**
 * Wide CJK / fullwidth characters that occupy roughly one fullwidth glyph.
 * Matches the CJK ranges in `lib/choreography/timing.ts` plus CJK symbols
 * and fullwidth punctuation.
 */
const WIDE_CHAR_RE =
  /[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/;

function charWeight(char: string): number {
  return WIDE_CHAR_RE.test(char) ? CJK_WEIGHT : LATIN_WEIGHT;
}

/** Weighted display/speaking length of a caption string. */
export function captionWeight(text: string): number {
  let total = 0;
  for (const char of text) {
    total += charWeight(char);
  }
  return total;
}

/** Sentence-ending split: fullwidth terminators anywhere, ASCII before whitespace or end. */
const SENTENCE_SPLIT_RE = /(?<=[。！？])|(?<=[.!?])(?=\s|$)/;

/**
 * Clause split: fullwidth punctuation anywhere, `;` before whitespace or end,
 * and ASCII `,` / `:` only before whitespace so tokens like `std::map` stay intact.
 */
const CLAUSE_SPLIT_RE = /(?<=[，、；：—…])|(?<=;)(?=\s|$)|(?<=[,:])(?=\s)/;

/** Whitespace boundary split (keeps leading space attached to the following piece). */
const SPACE_SPLIT_RE = /(?=\s+)/;

function splitByCodePoints(text: string, maxWeight: number): string[] {
  const parts: string[] = [];
  let current = '';
  let weight = 0;
  for (const char of text) {
    const w = charWeight(char);
    if (current && weight + w > maxWeight) {
      parts.push(current);
      current = char;
      weight = w;
    } else {
      current += char;
      weight += w;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function splitAtBoundaries(text: string, boundary: RegExp): string[] {
  return text.split(boundary).filter((part) => part.length > 0);
}

function fitSegment(segment: string, maxWeight: number): string[] {
  if (captionWeight(segment.trim()) <= maxWeight) return [segment];

  const byClause = splitAtBoundaries(segment, CLAUSE_SPLIT_RE);
  if (byClause.length > 1) {
    return byClause.flatMap((part) => fitSegmentClause(part, maxWeight));
  }
  return fitSegmentClause(segment, maxWeight);
}

function fitSegmentClause(segment: string, maxWeight: number): string[] {
  if (captionWeight(segment.trim()) <= maxWeight) return [segment];

  const bySpace = splitAtBoundaries(segment, SPACE_SPLIT_RE);
  if (bySpace.length > 1) {
    const result: string[] = [];
    for (const part of bySpace) {
      if (captionWeight(part.trim()) <= maxWeight) {
        result.push(part);
      } else {
        result.push(...splitByCodePoints(part, maxWeight));
      }
    }
    return result;
  }
  return splitByCodePoints(segment, maxWeight);
}

/**
 * Split a narration line into display-sized chunks.
 * Returns an empty array for blank input.
 */
export function splitCaptionChunks(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (captionWeight(trimmed) <= MAX_CHUNK_WEIGHT) return [trimmed];

  const sentences = splitAtBoundaries(trimmed, SENTENCE_SPLIT_RE);
  const pieces = sentences.flatMap((sentence) => fitSegment(sentence, MAX_CHUNK_WEIGHT));

  const chunks: string[] = [];
  let current = '';
  for (const piece of pieces) {
    const candidate = current ? current + piece : piece;
    if (!current || captionWeight(candidate.trim()) <= MAX_CHUNK_WEIGHT) {
      current = candidate;
    } else {
      const finalized = current.trim();
      if (finalized) chunks.push(finalized);
      current = piece.trimStart();
    }
  }
  const last = current.trim();
  if (last) chunks.push(last);
  return chunks;
}

/**
 * Pick the active chunk for an audio playback progress fraction in `[0, 1]`,
 * weighted by each chunk's speaking/display length.
 */
export function chunkAtProgress(chunks: readonly string[], fraction: number): string {
  if (chunks.length === 0) return '';
  if (chunks.length === 1 || !Number.isFinite(fraction) || fraction <= 0) return chunks[0];
  if (fraction >= 1) return chunks[chunks.length - 1];

  const weights = chunks.map(captionWeight);
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (total <= 0) return chunks[0];

  const target = fraction * total;
  let cumulative = 0;
  for (let i = 0; i < chunks.length; i++) {
    cumulative += weights[i];
    if (target < cumulative) return chunks[i];
  }
  return chunks[chunks.length - 1];
}
