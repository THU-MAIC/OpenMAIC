// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatBytes, uploadMaterial } from '@/lib/generation-run-client/api';
import { supportedLocales } from '@/lib/i18n/locales';
import { policyRefusal } from '@/lib/generation-run-client/use-course-materials';

const MiB = 1024 * 1024;
const policy = {
  formats: [{ mime: 'text/plain' }, { mime: 'audio/mpeg' }],
  maxCount: 5,
  maxTotalBytes: 150 * MiB,
  maxDocumentBytes: MiB,
  maxMediaBytes: 2 * MiB,
};
const file = (size: number, type = 'text/plain') =>
  ({ name: type === 'text/plain' ? 'notes.txt' : 'talk.mp3', type, size }) as File;

afterEach(() => vi.unstubAllGlobals());

describe('Classic upload limits and localized refusals', () => {
  it.each(supportedLocales)(
    'keeps an unknown upload limit out of the $code refusal',
    async ({ code }) => {
      const { default: strings } = await import(`../../lib/i18n/locales/${code}.json`);
      expect(strings.upload.fileTooLarge).toBeTruthy();
      expect(strings.upload.fileTooLarge).not.toMatch(/\p{Nd}/u);
    },
  );

  it.each([
    [512 * 1024, 'en-US', '512 kB'],
    [12.5 * MiB, 'en-US', '12.5 MB'],
    [12.5 * MiB, 'fr-FR', '12,5 Mo'],
    [12.5 * MiB, 'de-DE', '12,5 MB'],
    [MiB + 1, 'en-US', '1 MB'],
    [100_000_000, 'en-US', '95.3 MB'],
    [1024 * MiB, 'de-DE', '1024 MB'],
    [150 * MiB, 'ar-SA', '150 م.ب'],
    [10, 'en-US', '10 bytes'],
  ])('formats %i bytes in %s', (bytes, locale, expected) => {
    expect(formatBytes(bytes, locale).replace(/\s/g, ' ')).toBe(expected);
    const refusal = policyRefusal(
      { ...policy, maxDocumentBytes: bytes },
      [],
      [file(bytes + 1)],
      locale,
    );
    expect(refusal?.values?.size?.toString().replace(/\s/g, ' ')).toBe(expected);
  });
  it.each([512 * 1024, MiB, 50 * MiB, 50 * MiB + 1])(
    'accepts the exact %i document boundary and keeps the independent media cap',
    (maxDocumentBytes) => {
      const configured = { ...policy, maxDocumentBytes, maxMediaBytes: 100 * MiB };
      for (const [size, type] of [
        [maxDocumentBytes, 'text/plain'],
        [100 * MiB, 'audio/mpeg'],
      ] as const) {
        expect(policyRefusal(configured, [], [file(size, type)], 'en-US')).toBeNull();
        expect(policyRefusal(configured, [], [file(size + 1, type)], 'en-US')?.key).toBe(
          'upload.materialTooLarge',
        );
      }
    },
  );
  it('retains course count and total limits when a deployment raises the per-file cap', () => {
    const raised = { ...policy, maxDocumentBytes: 200 * MiB };
    expect(policyRefusal(raised, [], [file(150 * MiB)], 'en-US')).toBeNull();
    expect(policyRefusal(raised, [], [file(150 * MiB + 1)], 'en-US')?.key).toBe(
      'upload.courseMaterialTotalSizeLimit',
    );
    expect(policyRefusal(raised, [{ size: 40 * MiB }], [file(110 * MiB)], 'en-US')).toBeNull();
    expect(policyRefusal(raised, [{ size: 40 * MiB }], [file(110 * MiB + 1)], 'en-US')?.key).toBe(
      'upload.courseMaterialTotalSizeLimit',
    );
    expect(
      policyRefusal(
        raised,
        Array.from({ length: 5 }, () => ({ size: 1 })),
        [file(1)],
        'en-US',
      )?.key,
    ).toBe('upload.courseMaterialCountLimit');
  });
  it.each(['<html>Too large</html>', '{}', JSON.stringify({ maxBytes: 100_000_000 })])(
    'handles a 413 response %s',
    async (responseText) => {
      class Xhr {
        upload = { onprogress: null };
        status = 413;
        responseText = responseText;
        onload?: () => void;
        open() {}
        setRequestHeader() {}
        send() {
          this.onload?.();
        }
      }
      vi.stubGlobal('XMLHttpRequest', Xhr);
      const error = await uploadMaterial(file(MiB), { locale: 'fr-FR' }).catch(
        (error: unknown) => error,
      );
      if (responseText.includes('maxBytes')) {
        expect(error).toMatchObject({
          fallbackKey: 'upload.materialTooLarge',
          fallbackValues: { size: expect.stringMatching(/^95,3\sMo$/u) },
        });
      } else {
        expect(error).toMatchObject({ fallbackKey: 'upload.fileTooLarge' });
        expect(error).not.toHaveProperty('fallbackValues.size');
      }
    },
  );
});
