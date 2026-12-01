// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatBytes, uploadMaterial } from '@/lib/generation-run-client/api';
import i18next from 'i18next';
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
  it.each([
    'ar-SA',
    'de-DE',
    'en-US',
    'es-MX',
    'fr-FR',
    'ja-JP',
    'ko-KR',
    'pt-BR',
    'ru-RU',
    'vi-VN',
    'zh-CN',
    'zh-TW',
  ])('keeps an unknown upload limit out of the %s refusal', async (locale) => {
    const resource = (await import(`../../lib/i18n/locales/${locale}.json`)).default;
    const i18n = i18next.createInstance();
    await i18n.init({ lng: locale, resources: { [locale]: { translation: resource } } });
    const text = i18n.t('upload.fileTooLarge');
    expect(text).not.toBe('upload.fileTooLarge');
    expect(text).not.toMatch(/[0-9]/);
  });

  it.each([
    [512 * 1024, 'en-US', '512 kB'],
    [12.5 * MiB, 'en-US', '12.5 MB'],
    [12.5 * MiB, 'fr-FR', '12,5 Mo'],
    [12.5 * MiB, 'de-DE', '12,5 MB'],
    [10, 'en-US', '10 byte'],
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
  it.each([512 * 1024, MiB, 50 * MiB])(
    'accepts the exact %i document boundary and keeps the independent media cap',
    (maxDocumentBytes) => {
      const configured = { ...policy, maxDocumentBytes, maxMediaBytes: 100 * MiB };
      for (const [size, type] of [
        [maxDocumentBytes, 'text/plain'],
        [100 * MiB, 'audio/mpeg'],
      ] as const) {
        expect(policyRefusal(configured, [], [file(size, type)])).toBeNull();
        expect(policyRefusal(configured, [], [file(size + 1, type)])?.key).toBe(
          'upload.materialTooLarge',
        );
      }
    },
  );
  it('retains course count and total limits when a deployment raises the per-file cap', () => {
    const raised = { ...policy, maxDocumentBytes: 200 * MiB };
    expect(policyRefusal(raised, [], [file(150 * MiB)])).toBeNull();
    expect(policyRefusal(raised, [], [file(150 * MiB + 1)])?.key).toBe(
      'upload.courseMaterialTotalSizeLimit',
    );
    expect(policyRefusal(raised, [{ size: 40 * MiB }], [file(110 * MiB)])).toBeNull();
    expect(policyRefusal(raised, [{ size: 40 * MiB }], [file(110 * MiB + 1)])?.key).toBe(
      'upload.courseMaterialTotalSizeLimit',
    );
    expect(
      policyRefusal(
        raised,
        Array.from({ length: 5 }, () => ({ size: 1 })),
        [file(1)],
      )?.key,
    ).toBe('upload.courseMaterialCountLimit');
  });
  it.each(['<html>Too large</html>', '{}', JSON.stringify({ maxBytes: 12.5 * MiB })])(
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
          fallbackValues: { size: formatBytes(12.5 * MiB, 'fr-FR') },
        });
      } else {
        expect(error).toMatchObject({ fallbackKey: 'upload.fileTooLarge' });
        expect(error).not.toHaveProperty('fallbackValues.size');
      }
    },
  );
});
