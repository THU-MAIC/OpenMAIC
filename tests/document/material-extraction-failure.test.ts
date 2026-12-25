import { describe, expect, it } from 'vitest';
import { supportedLocales } from '@/lib/i18n/locales';
import { materialModelCopy } from '@/lib/server/agent-runtime/material-model-copy';
import { documentExtractionFailure } from '@/lib/server/material-extraction/extract';
import { MaterialExtractionError } from '@/lib/server/material-extraction/errors';
import {
  extractionReasonCodeOf,
  extractionReasonValuesOf,
  extractionFailureDescription,
} from '@/lib/types/material-extraction-failure';

describe('failed PDF page range', () => {
  it('allows only positive safe integer counts and strips unrelated fields', () => {
    expect(extractionReasonCodeOf('pages_failed')).toBe('pages_failed');
    expect(
      extractionReasonValuesOf('pages_failed', {
        firstPage: 101,
        lastPage: 150,
        pages: 999,
        note: 'private diagnostic',
      }),
    ).toEqual({ firstPage: 101, lastPage: 150 });
    for (const bad of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '101', null]) {
      expect(
        extractionReasonValuesOf('pages_failed', { firstPage: bad, lastPage: bad }),
      ).toBeUndefined();
      expect(extractionReasonValuesOf('pages_failed', { firstPage: 101, lastPage: bad })).toEqual({
        firstPage: 101,
      });
    }
    expect(
      extractionReasonValuesOf('too_many_pages', { pages: 461, maxPages: 200, firstPage: 101 }),
    ).toEqual({ pages: 461, maxPages: 200 });
    expect(extractionReasonValuesOf(undefined, { firstPage: 101, lastPage: 150 })).toBeUndefined();
  });

  it('uses wording without a range when stored counts are incomplete or reversed', () => {
    for (const values of [
      undefined,
      { firstPage: 101 },
      { lastPage: 150 },
      { firstPage: 150, lastPage: 101 },
    ]) {
      expect(extractionFailureDescription('pages_failed', values)).toEqual({
        key: 'descriptionWithoutCount',
        values: {},
      });
    }
    expect(extractionFailureDescription('pages_failed', { firstPage: 101, lastPage: 101 })).toEqual(
      { key: 'description', values: { firstPage: 101, lastPage: 101 } },
    );
  });

  it('keeps the existing aggregate retryability when a later fallback fails transiently', () => {
    const failed = new MaterialExtractionError('page failure', false, {
      reasonCode: 'pages_failed',
      reasonValues: { firstPage: 101, lastPage: 150 },
    });
    expect(documentExtractionFailure(['page failure'], [failed])).toMatchObject({
      retryable: false,
      reasonCode: 'pages_failed',
    });
    expect(
      documentExtractionFailure(['page failure', 'HTTP 503'], [failed, new Error('HTTP 503')]),
    ).toMatchObject({
      retryable: true,
      reasonCode: 'pages_failed',
      reasonValues: { firstPage: 101, lastPage: 150 },
    });
  });

  it('gives the agent localized page numbers and says the material cannot be read', async () => {
    for (const { code } of supportedLocales) {
      const copy = await materialModelCopy(code);
      const failure = copy.failure('pages_failed', 'library', {
        firstPage: 101,
        lastPage: 150,
        note: 'private diagnostic',
      });
      expect(failure.reasonCode).toBe('pages_failed');
      expect(failure.guidance).toContain('101');
      expect(failure.guidance).toContain('150');
      expect(failure.guidance).not.toMatch(/\{\{|private diagnostic/);
      expect(copy.failure('pages_failed').guidance).not.toContain('{{');
    }
    expect(
      (await materialModelCopy('zh-CN')).failure('pages_failed', 'library', {
        firstPage: 101,
        lastPage: 150,
      }).guidance,
    ).toBe('PDF 第 101–150 页解析失败，这份资料暂时无法读取，可以稍后重新解析。');
    expect(
      (await materialModelCopy('en-US')).failure('pages_failed', 'library', {
        firstPage: 101,
        lastPage: 150,
      }).guidance,
    ).toContain('this material cannot be read yet');
  });
});

describe('a file the local parser stops', () => {
  const stopped = new MaterialExtractionError('needs more than 1536 MB', false, {
    reasonCode: 'too_complex',
  });

  it('fails with its own reason, for good', () => {
    expect(
      documentExtractionFailure(['unpdf', 'mineru'], [stopped, new Error('no base URL')]),
    ).toMatchObject({ reasonCode: 'too_complex', retryable: false });
  });

  it('is tried again when the configured service failed for a moment', () => {
    expect(
      documentExtractionFailure(['mineru', 'unpdf'], [new Error('HTTP 503'), stopped]),
    ).toMatchObject({ reasonCode: undefined, retryable: true });
  });
});
