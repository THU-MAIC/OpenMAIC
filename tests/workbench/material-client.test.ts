import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const upload = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workbench/material-upload', () => ({ uploadMaterialFile: upload }));

import { RuntimeApiError } from '@/runtime/contract/generated/sdk';
import {
  uploadWorkbenchMaterial,
  WorkbenchMaterialUploadError,
} from '@/lib/workbench/session-store';
import { WORKBENCH_MATERIAL_ACCEPT } from '@/lib/workbench/material-upload-policy';
import {
  createWorkbenchTranslator,
  workbenchResourceFor,
  type WorkbenchTranslator,
} from '@/lib/i18n/workbench';

const material = {
  materialId: 'mat_00000000000000000000000000',
  name: '讲义.pdf',
  bytes: 5,
  mimeType: 'application/pdf',
  extractionStatus: 'pending' as const,
};
const stored = {
  id: material.materialId,
  originalName: material.name,
  bytes: material.bytes,
  mimeType: material.mimeType,
  processing: 'pending',
};
/** What the user is told when the upload is refused. */
async function refusal(status: number, message = 'raw server failure') {
  upload.mockRejectedValue(new RuntimeApiError(status, 'REFUSED', message));
  return uploadWorkbenchMaterial(new File(['x'], material.name)).catch((error) => error);
}

beforeEach(() => {
  upload.mockReset().mockResolvedValue(stored);
  // The size policy cannot be read; the server's own limits hold.
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('workbench material client', () => {
  it('offers the document, image, audio, and video material surface', () => {
    expect(WORKBENCH_MATERIAL_ACCEPT).toContain('application/pdf');
    expect(WORKBENCH_MATERIAL_ACCEPT).toContain('text/csv');
    expect(WORKBENCH_MATERIAL_ACCEPT).toContain('audio/mpeg');
    expect(WORKBENCH_MATERIAL_ACCEPT).toContain('video/mp4');
    expect(WORKBENCH_MATERIAL_ACCEPT).toContain('.m4a');
    expect(WORKBENCH_MATERIAL_ACCEPT).toContain('.mov');
    expect(WORKBENCH_MATERIAL_ACCEPT).toContain('audio/x-m4a');
  });

  it('resolves a generic browser MIME to the concrete type before upload', async () => {
    // Older Linux XDG mime databases report OOXML files as the generic
    // `application/vnd.ms-office` container (#1497); the request must carry
    // the concrete type or the server gate answers 415.
    const file = new File(['hello'], 'slides.pptx', { type: 'application/vnd.ms-office' });
    await uploadWorkbenchMaterial(file);
    expect(upload).toHaveBeenCalledExactlyOnceWith(
      file,
      expect.objectContaining({
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      }),
    );
  });

  it('answers the material the file became, and passes its progress on', async () => {
    const file = new File(['hello'], material.name, { type: material.mimeType });
    const onProgress = vi.fn();
    await expect(uploadWorkbenchMaterial(file, { onProgress })).resolves.toEqual(material);
    expect(upload).toHaveBeenCalledWith(file, expect.objectContaining({ onProgress }));
  });

  it.each([
    [413, '文件过大，请压缩或拆分后重试。', undefined],
    [415, '不支持此文件类型，请选择受支持的文件。', '不支持此文件类型'],
    [429, '已达到材料上传限额。', '已达上传限额'],
    [507, '存储空间已达上限，无法上传这份资料。', undefined],
  ])('says a %s refusal in the words of the reader', async (status, sentence, brief) => {
    const error = await refusal(status);
    expect(error).toBeInstanceOf(WorkbenchMaterialUploadError);
    expect(error).toMatchObject({ status, message: 'raw server failure' });
    const t = createWorkbenchTranslator('zh-CN');
    expect(error.userMessage(t, 'zh-CN')).toBe(sentence);
    // The few-word form a card's popover falls back to where the sentence would wrap.
    if (brief) expect(error.briefMessage(t, 'zh-CN')).toBe(brief);
  });

  it.each([50, 100, 12.5])('names a limit of %s MB', (mb) => {
    const error = new WorkbenchMaterialUploadError('too large', 413, mb * 1024 * 1024);
    expect(error.userMessage(createWorkbenchTranslator('zh-CN'), 'zh-CN')).toBe(
      `文件过大，请选择不超过 ${mb}MB 的文件。`,
    );
    expect(error.briefMessage(createWorkbenchTranslator('en-US'), 'en-US')).toBe(
      `Over the ${mb} MB limit`,
    );
    expect(error.briefMessage(createWorkbenchTranslator('zh-CN'), 'zh-CN')).toBe(
      `超过 ${mb}MB 上限`,
    );
  });

  it.each([
    ['en-US', 'File too large. Please select a file no larger than 95.3 MB.'],
    ['zh-CN', '文件过大，请选择不超过 95.3MB 的文件。'],
    ['de-DE', 'Die Datei ist zu groß. Wähle eine Datei mit höchstens 95,3 MB aus.'],
    ['fr-FR', 'Fichier trop volumineux. Sélectionnez un fichier de 95,3 Mo maximum.'],
    ['ar-SA', 'الملف كبير جدًا. اختر ملفًا لا يتجاوز حجمه 95.3 ميجابايت.'],
  ] as const)('rounds a non-MiB limit down for %s', (locale, expected) => {
    const error = new WorkbenchMaterialUploadError(
      'upload exceeds 100000000 bytes',
      413,
      100_000_000,
    );
    expect(error.maxBytes).toBe(100_000_000);
    expect(error.userMessage(createWorkbenchTranslator(locale), locale)).toBe(expected);
    expect(error.userMessage(createWorkbenchTranslator(locale), locale)).not.toContain('95.4');
  });

  it.each([1, 104_857])(
    'uses the generic message for a positive limit below 0.1 MiB (%s bytes)',
    (maxBytes) => {
      const error = new WorkbenchMaterialUploadError('upload exceeds 1 bytes', 413, maxBytes);
      expect(error.maxBytes).toBe(maxBytes);
      expect(error.userMessage(createWorkbenchTranslator('en-US'), 'en-US')).toBe(
        'File too large. Compress or split the file and try again.',
      );
      expect(error.userMessage(createWorkbenchTranslator('zh-CN'), 'zh-CN')).toBe(
        '文件过大，请压缩或拆分后重试。',
      );
    },
  );

  it.each([
    ['en-US', 'File too large. Please select a file no larger than 0.1 MB.'],
    ['de-DE', 'Die Datei ist zu groß. Wähle eine Datei mit höchstens 0,1 MB aus.'],
  ] as const)(
    'shows 0.1 for the first integer-byte limit above 0.1 MiB in %s',
    (locale, expected) => {
      const error = new WorkbenchMaterialUploadError('upload exceeds 104858 bytes', 413, 104_858);
      expect(error.userMessage(createWorkbenchTranslator(locale), locale)).toBe(expected);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'uses the generic message for non-finite limit %s without dropping it from the error',
    (maxBytes) => {
      const error = new WorkbenchMaterialUploadError('upload too large', 413, maxBytes);
      expect(error.maxBytes).toBe(maxBytes);
      expect(error.userMessage(createWorkbenchTranslator('en-US'), 'en-US')).toBe(
        'File too large. Compress or split the file and try again.',
      );
    },
  );

  it('uses the generic message when floor rounding is unavailable', () => {
    const RealNumberFormat = Intl.NumberFormat;
    let resolvedCalls = 0;
    vi.spyOn(Intl, 'NumberFormat').mockImplementation(function NumberFormat(
      locales?: Intl.LocalesArgument,
      options?: Intl.NumberFormatOptions,
    ) {
      const rest = { ...options };
      delete rest.roundingMode;
      const formatter = new RealNumberFormat(locales, rest);
      const resolved = formatter.resolvedOptions();
      vi.spyOn(formatter, 'resolvedOptions').mockImplementation(() => {
        resolvedCalls += 1;
        return { ...resolved, roundingMode: 'halfExpand' };
      });
      return formatter;
    });
    const error = new WorkbenchMaterialUploadError(
      'upload exceeds 100000000 bytes',
      413,
      100_000_000,
    );
    expect(error.userMessage(createWorkbenchTranslator('en-US'), 'en-US')).toBe(
      'File too large. Compress or split the file and try again.',
    );
    expect(error.userMessage(createWorkbenchTranslator('en-US'), 'en-US')).not.toContain('95.4');
    expect(resolvedCalls).toBe(2);
  });

  it('uses the generic message when the number formatter cannot be constructed', () => {
    vi.spyOn(Intl, 'NumberFormat').mockImplementation(function NumberFormat() {
      throw new TypeError('formatter unavailable');
    });
    const error = new WorkbenchMaterialUploadError(
      'upload exceeds 100000000 bytes',
      413,
      100_000_000,
    );
    expect(error.userMessage(createWorkbenchTranslator('en-US'), 'en-US')).toBe(
      'File too large. Compress or split the file and try again.',
    );
  });

  it('does not insert grouping separators into a four-digit limit', () => {
    const error = new WorkbenchMaterialUploadError(
      'upload exceeds 1073741824 bytes',
      413,
      1024 * 1024 * 1024,
    );
    expect(error.userMessage(createWorkbenchTranslator('en-US'), 'en-US')).toBe(
      'File too large. Please select a file no larger than 1024 MB.',
    );
    expect(error.userMessage(createWorkbenchTranslator('de-DE'), 'de-DE')).toBe(
      'Die Datei ist zu groß. Wähle eine Datei mit höchstens 1024 MB aus.',
    );
  });

  it('produces the same localized limit through i18next and the hook-free translator', async () => {
    const i18next = (await import('i18next')).default;
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'de-DE',
      fallbackLng: false,
      interpolation: { escapeValue: false },
      resources: {
        'de-DE': { translation: { workbench: workbenchResourceFor('de-DE') } },
      },
    });
    const expected = 'Die Datei ist zu groß. Wähle eine Datei mit höchstens 95,3 MB aus.';
    const error = new WorkbenchMaterialUploadError(
      'upload exceeds 100000000 bytes',
      413,
      100_000_000,
    );
    const i18nextTranslator: WorkbenchTranslator = (key, options) => instance.t(key, options);
    expect(error.userMessage(createWorkbenchTranslator('de-DE'), 'de-DE')).toBe(expected);
    expect(error.userMessage(i18nextTranslator, 'de-DE')).toBe(expected);
  });

  it.each([400, 500])('never shows the message of a %s', (status) => {
    const t = createWorkbenchTranslator('zh-CN');
    const error = new WorkbenchMaterialUploadError('slow down', status);
    expect(error.userMessage(t, 'zh-CN')).toBe('上传失败');
    expect(error.briefMessage(t, 'zh-CN')).toBe('上传失败');
  });
});
