import { describe, expect, it } from 'vitest';
import {
  MAX_CAPTION_CJK_CHARS,
  MAX_CAPTION_LATIN_CHARS,
  captionWeight,
  chunkAtProgress,
  splitCaptionChunks,
} from '@/lib/standalone-player/playback/captions';

const MAX_WEIGHT = MAX_CAPTION_CJK_CHARS * MAX_CAPTION_LATIN_CHARS;

describe('splitCaptionChunks', () => {
  it('returns an empty array for blank input', () => {
    expect(splitCaptionChunks('')).toEqual([]);
    expect(splitCaptionChunks('   \n\t  ')).toEqual([]);
  });

  it('keeps short lines whole and trims surrounding whitespace', () => {
    expect(splitCaptionChunks('  Short narration line.  ')).toEqual(['Short narration line.']);
    expect(splitCaptionChunks(' 这是一段简短的讲解字幕。 ')).toEqual(['这是一段简短的讲解字幕。']);
  });

  it('respects the CJK and Latin character limits at the exact boundary', () => {
    const cjkExact = '字'.repeat(MAX_CAPTION_CJK_CHARS);
    expect(splitCaptionChunks(cjkExact)).toEqual([cjkExact]);

    const cjkOver = '字'.repeat(MAX_CAPTION_CJK_CHARS + 1);
    const cjkChunks = splitCaptionChunks(cjkOver);
    expect(cjkChunks).toHaveLength(2);
    expect(cjkChunks[0]).toHaveLength(MAX_CAPTION_CJK_CHARS);
    expect(cjkChunks[1]).toHaveLength(1);

    const latinExact = 'a'.repeat(MAX_CAPTION_LATIN_CHARS);
    expect(splitCaptionChunks(latinExact)).toEqual([latinExact]);

    const latinOver = 'a'.repeat(MAX_CAPTION_LATIN_CHARS + 1);
    const latinChunks = splitCaptionChunks(latinOver);
    expect(latinChunks).toHaveLength(2);
    expect(latinChunks[0]).toHaveLength(MAX_CAPTION_LATIN_CHARS);
    expect(latinChunks[1]).toHaveLength(1);
  });

  it('splits at sentence ends first and merges short neighbors up to the limit', () => {
    const text =
      'One. Two. Three. ' +
      'First long sentence explains how data flows cleanly through the pipeline. ' +
      'Second long sentence verifies that outputs match the expected schema.';
    const chunks = splitCaptionChunks(text);
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toBe(
      'One. Two. Three. First long sentence explains how data flows cleanly through the pipeline.',
    );
    expect(chunks[1]).toBe('Second long sentence verifies that outputs match the expected schema.');
    for (const chunk of chunks) {
      expect(captionWeight(chunk)).toBeLessThanOrEqual(MAX_WEIGHT);
    }
  });

  it('splits CJK lines at sentence and clause punctuation', () => {
    const text =
      '首先我们来看看光合作用的基本过程，植物利用光能将二氧化碳和水转化为有机物。然后这些有机物为整个生态系统提供能量，同时释放出人类和动物呼吸所需的氧气。';
    const chunks = splitCaptionChunks(text);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join('')).toBe(text);
    expect(chunks[0].endsWith('。') || chunks[0].endsWith('，')).toBe(true);
    for (const chunk of chunks) {
      expect(captionWeight(chunk)).toBeLessThanOrEqual(MAX_WEIGHT);
    }
  });

  it('keeps tokens containing ASCII colon or comma without trailing whitespace intact', () => {
    const text =
      'In modern C++, choosing the right associative container matters for performance: std::map stores keys in sorted order while std::unordered_map handles 1,000 lookups via https://example.com at 12:30.';
    const chunks = splitCaptionChunks(text);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.some((c) => c.includes('std::map'))).toBe(true);
    expect(chunks.some((c) => c.includes('std::unordered_map'))).toBe(true);
    expect(chunks.some((c) => c.includes('1,000'))).toBe(true);
    expect(chunks.some((c) => c.includes('https://example.com'))).toBe(true);
    expect(chunks.some((c) => c.includes('12:30'))).toBe(true);
    for (const chunk of chunks) {
      expect(captionWeight(chunk)).toBeLessThanOrEqual(MAX_WEIGHT);
    }
  });

  it('splits oversized single tokens without breaking surrogate pairs', () => {
    const text = 'x'.repeat(MAX_CAPTION_LATIN_CHARS - 1) + '😀' + 'y'.repeat(10);
    const chunks = splitCaptionChunks(text);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toBe('x'.repeat(MAX_CAPTION_LATIN_CHARS - 1) + '😀');
    expect(chunks[1]).toBe('y'.repeat(10));
    expect(chunks[0].isWellFormed()).toBe(true);
    expect(chunks[1].isWellFormed()).toBe(true);
  });
});

describe('chunkAtProgress', () => {
  it('handles empty, single, and out-of-range fractions', () => {
    expect(chunkAtProgress([], 0.5)).toBe('');
    expect(chunkAtProgress(['only'], 0)).toBe('only');
    expect(chunkAtProgress(['only'], 0.8)).toBe('only');
    expect(chunkAtProgress(['a', 'b'], -0.5)).toBe('a');
    expect(chunkAtProgress(['a', 'b'], Number.NaN)).toBe('a');
    expect(chunkAtProgress(['a', 'b'], 1)).toBe('b');
    expect(chunkAtProgress(['a', 'b'], 2)).toBe('b');
  });

  it('selects chunks by weighted length share for mixed CJK and Latin lines', () => {
    const cjk = '字'.repeat(21); // weight = 21 * 110 = 2310 (half of max)
    const latin = 'a'.repeat(55); // weight = 55 * 42 = 2310 (equal weight!)
    const chunks = [cjk, latin];
    expect(chunkAtProgress(chunks, 0)).toBe(cjk);
    expect(chunkAtProgress(chunks, 0.49)).toBe(cjk);
    expect(chunkAtProgress(chunks, 0.5)).toBe(latin);
    expect(chunkAtProgress(chunks, 0.99)).toBe(latin);

    // Unequal weights: 10 CJK (1100) vs 10 Latin (420) => split at ~0.7237
    const mixed = ['字'.repeat(10), 'a'.repeat(10)];
    expect(chunkAtProgress(mixed, 0.7)).toBe(mixed[0]);
    expect(chunkAtProgress(mixed, 0.75)).toBe(mixed[1]);
  });
});
