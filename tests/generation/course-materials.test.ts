// @vitest-environment jsdom
/**
 * The composer's course materials: each attached file uploads and is
 * extracted before Generate (the chip shows uploading, parsing or
 * transcribing, ready, or failed with its reason and Retry), Generate waits
 * for every one, and what a course leaves out of a material is said on its
 * chip (the preview lists no material step: see preview-material-step).
 */
import { act, createElement, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next, { type i18n as I18n } from 'i18next';

import enUS from '@/lib/i18n/locales/en-US.json';

let i18n: I18n;
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) => i18n.t(key, options ?? {}),
    locale: 'en-US',
  }),
}));

const api = vi.hoisted(() => ({
  uploadMaterialFile: vi.fn(),
  fetchMaterialSnapshot: vi.fn(),
  parseLibraryMaterial: vi.fn(),
  fetchMaterialPolicy: vi.fn(),
}));
vi.mock('@/lib/generation-run-client/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/generation-run-client/api')>()),
  fetchMaterialPolicy: api.fetchMaterialPolicy,
}));
vi.mock('@/lib/workbench/material-upload', () => ({ uploadMaterialFile: api.uploadMaterialFile }));
vi.mock('@/lib/workbench/material-library-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workbench/material-library-client')>()),
  fetchMaterialSnapshot: api.fetchMaterialSnapshot,
  parseLibraryMaterial: api.parseLibraryMaterial,
}));
const library = vi.hoisted(() => ({ changed: (_id: string): void => undefined }));
vi.mock('@/lib/owner-notifications-client', () => ({
  watchOwnerNotifications: (listen: { onChange: (resource: object) => void }) => {
    library.changed = (id) => listen.onChange({ type: 'material', id });
    return { live: () => true, close: () => undefined };
  },
}));

import { CourseMaterialChip } from '@/components/generation/generation-toolbar';
import type { MaterialPolicy } from '@/lib/generation-run-client/api';
import { RuntimeApiError, type MaterialSnapshot } from '@/runtime/contract/generated/sdk';
import {
  combinedTruncation,
  policyRefusal,
  useCourseMaterials,
  type CourseMaterialEntry,
  type CourseMaterials,
} from '@/lib/generation-run-client/use-course-materials';

const POLICY: MaterialPolicy = {
  formats: [{ mime: 'application/pdf' }, { mime: 'text/plain' }, { mime: 'audio/mpeg' }],
  maxCount: 2,
  maxTotalBytes: 100,
  maxDocumentBytes: 40,
  maxMediaBytes: 90,
};

beforeAll(async () => {
  i18n = i18next.createInstance();
  await i18n.init({
    lng: 'en-US',
    resources: { 'en-US': { translation: enUS } },
    interpolation: { escapeValue: false },
  });
});

function entry(overrides: Partial<CourseMaterialEntry> = {}): CourseMaterialEntry {
  const file = new File(['x'], 'notes.pdf', { type: 'application/pdf' });
  return {
    id: 'a',
    file,
    name: 'notes.pdf',
    size: 2 * 1024 * 1024,
    lastModified: 1,
    type: 'application/pdf',
    order: 1,
    status: 'ready',
    progress: 1,
    mediaKind: 'document',
    ...overrides,
  };
}

const chip = (material: CourseMaterialEntry) =>
  renderToStaticMarkup(
    createElement(CourseMaterialChip, {
      material,
      locked: false,
      onRemove: () => {},
      onRetry: () => {},
    }),
  );

describe('the material chip', () => {
  it('shows the upload progress as a bar along its edge', () => {
    const markup = chip(entry({ status: 'uploading', progress: 0.42 }));
    expect(markup).toContain('Uploading 42%');
    expect(markup).toContain('width:42%');
    expect(markup).toContain('data-status="uploading"');
    expect(markup).not.toContain('Retry');
  });

  it('says parsing for a document and transcribing for audio or video', () => {
    const document = chip(entry({ status: 'extracting' }));
    expect(document).toContain('Parsing…');
    expect(document).toContain('lucide-file-text');
    const media = chip(
      entry({
        status: 'extracting',
        mediaKind: 'media',
        name: 'talk.mp4',
        type: 'video/mp4',
      }),
    );
    expect(media).toContain('Transcribing…');
    expect(media).toContain('Audio/video');
    expect(media).toContain('lucide-file-play');
  });

  it('shows ready with the size, and the type of file by its icon', () => {
    const markup = chip(entry());
    expect(markup).toContain('Ready');
    expect(markup).toContain('2.0 MB');
    expect(markup).not.toContain('width:');
    expect(chip(entry({ name: 'deck.pptx', size: 300 * 1024 }))).toContain('lucide-presentation');
    expect(chip(entry({ name: 'deck.pptx', size: 300 * 1024 }))).toContain('300 KB');
    expect(chip(entry({ name: 'sheet.xlsx' }))).toContain('lucide-file-spreadsheet');
    expect(chip(entry({ name: 'photo.png', type: 'image/png' }))).toContain('lucide-file-image');
  });

  it('shows what a course leaves out of a ready material', () => {
    const markup = chip(
      entry({
        content: { textChars: 60_000, imageCount: 30 },
      }),
    );
    expect(markup).toContain('Ready');
    expect(markup).toMatch(/using first 49\d{3} characters/);
    expect(markup).toContain('30 images found');
  });

  it('says when the parsing service was unavailable and the file was parsed locally', () => {
    const notice = 'Parsed locally; scanned pages and formulas may be missing';
    expect(chip(entry({ content: { imageCount: 0 } }))).not.toContain(notice);
    expect(chip(entry({ content: { imageCount: 0, parsedLocally: true } }))).toContain(notice);
  });

  it('shows a failure with its reason, Retry and Remove', () => {
    const markup = chip(
      entry({
        status: 'failed',
        failure: {
          stage: 'extraction',
          key: 'workspace.knowledgeBase.failure.file_unreadable.description',
        },
      }),
    );
    expect(markup).toContain('Failed · File damaged or protected. Upload another copy');
    expect(markup).toContain('text-destructive');
    expect(markup).toContain('aria-label="Retry"');
    expect(markup).toContain('aria-label="Remove file"');
    // A failure without a reason of its own just says it failed.
    expect(
      chip(
        entry({
          status: 'failed',
          failure: { stage: 'extraction', key: 'toolbar.materialFailed' },
        }),
      ),
    ).not.toContain('Failed · ');
  });

  it('disables Retry and Remove while the materials are locked', () => {
    const markup = renderToStaticMarkup(
      createElement(CourseMaterialChip, {
        material: entry({ status: 'failed', failure: { stage: 'upload', text: 'x' } }),
        locked: true,
        onRemove: () => {},
        onRetry: () => {},
      }),
    );
    expect(markup.match(/disabled=""/g)).toHaveLength(2);
  });
});

describe('what the materials leave out together', () => {
  const ready = (id: string, textChars: number, imageCount = 0) =>
    entry({ id, name: `${id}.pdf`, content: { textChars, imageCount } });

  it('is nothing for one material (its chip says it) or when they fit', () => {
    expect(combinedTruncation([ready('a', 90_000)])).toBeNull();
    expect(combinedTruncation([ready('a', 100), ready('b', 100)])).toBeNull();
  });

  it('is the shared budget when they only overflow together', () => {
    const together = combinedTruncation([ready('a', 30_000, 12), ready('b', 30_000, 12)]);
    expect(together?.textChars).toBeGreaterThan(0);
    expect(together?.textChars).toBeLessThan(60_000);
    expect(together?.images).toEqual({ total: 24, max: 20 });
  });
});

describe('the attach-time policy', () => {
  const file = (name: string, type: string, size: number) =>
    new File([new Uint8Array(size)], name, { type });

  it('uses the configured count across successive selections', () => {
    const policy = { ...POLICY, maxCount: 12 };
    const existing = Array.from({ length: 11 }, () => ({ size: 1 }));
    const next = file('lesson.txt', 'text/plain', 1);
    expect(policyRefusal(policy, existing, [next], 'en-US')).toBeNull();
    expect(policyRefusal(policy, [...existing, { size: 1 }], [next], 'en-US')).toEqual({
      key: 'upload.courseMaterialCountLimit',
      values: { n: 12 },
    });
  });

  it('refuses unsupported types, oversize files, too many and too much', () => {
    expect(
      policyRefusal(POLICY, [], [file('a.exe', 'application/x-msdownload', 1)], 'en-US'),
    ).toEqual({
      key: 'upload.unsupportedMaterialFormat',
    });
    expect(policyRefusal(POLICY, [], [file('a.pdf', 'application/pdf', 41)], 'en-US')?.key).toBe(
      'upload.materialTooLarge',
    );
    // Audio has the media cap.
    expect(policyRefusal(POLICY, [], [file('a.mp3', 'audio/mpeg', 60)], 'en-US')).toBeNull();
    expect(
      policyRefusal(
        POLICY,
        [{ size: 1 }, { size: 1 }],
        [file('a.pdf', 'application/pdf', 1)],
        'en-US',
      ),
    ).toEqual({ key: 'upload.courseMaterialCountLimit', values: { n: 2 } });
    expect(
      policyRefusal(POLICY, [{ size: 70 }], [file('a.pdf', 'application/pdf', 35)], 'en-US')?.key,
    ).toBe('upload.courseMaterialTotalSizeLimit');
  });
});

describe('the composer materials', () => {
  let root: Root;
  const probe: { current?: CourseMaterials } = {};
  function Probe(): ReactNode {
    const materials = useCourseMaterials('en-US');
    useEffect(() => {
      probe.current = materials;
    });
    return null;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    for (const mock of Object.values(api)) mock.mockReset();
    api.fetchMaterialPolicy.mockResolvedValue(POLICY);
    api.parseLibraryMaterial.mockResolvedValue(undefined);
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe)));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
  });

  const pdf = () => new File(['%PDF'], 'notes.pdf', { type: 'application/pdf' });
  const flush = async (ms = 0) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  const stored = (
    processing: MaterialSnapshot['processing'],
    more: Partial<MaterialSnapshot> = {},
  ) => ({ id: 'mat_1', bytes: 4, mimeType: 'application/pdf', processing, images: [], ...more });
  /** Attach a file that the server answers with this. */
  const attach = async (material: ReturnType<typeof stored>) => {
    api.uploadMaterialFile.mockResolvedValueOnce(material);
    await act(async () => {
      expect(await probe.current!.add([pdf()])).toBeNull();
    });
    await flush();
  };
  const only = () => probe.current!.materials[0]!;

  it('uploads on attach, follows the extraction, and is ready for Generate', async () => {
    api.uploadMaterialFile.mockImplementationOnce(async (_file, { onProgress }) => {
      onProgress(0.5);
      return stored('pending');
    });
    await act(async () => {
      expect(await probe.current!.add([pdf()])).toBeNull();
    });
    await flush();
    expect(only()).toMatchObject({ status: 'extracting', materialId: 'mat_1' });
    expect(probe.current!.allReady).toBe(false);
    api.fetchMaterialSnapshot.mockResolvedValue(stored('done', { textChars: 4 }));
    await act(async () => library.changed('mat_other'));
    expect(api.fetchMaterialSnapshot).not.toHaveBeenCalled();
    await act(async () => library.changed('mat_1'));
    expect(only()).toMatchObject({ status: 'ready', content: { textChars: 4, imageCount: 0 } });
    expect(probe.current!.allReady).toBe(true);
    expect(probe.current!.readyIds()).toEqual(['mat_1']);
  });

  it('does not count the frames of a video, which a course is not given', async () => {
    const images = [{ id: 'f1', mimeType: 'image/jpeg', bytes: 1 }];
    await attach(stored('done', { images }));
    expect(only().content).toMatchObject({ imageCount: 1 });
    api.fetchMaterialSnapshot.mockResolvedValue(stored('done', { mimeType: 'video/mp4', images }));
    await act(async () => library.changed('mat_1'));
    expect(only()).toMatchObject({ mediaKind: 'media', content: { imageCount: 0 } });
  });

  it('refuses what the policy refuses, uploading nothing', async () => {
    await act(async () => {
      expect(
        await probe.current!.add([
          new File([new Uint8Array(50)], 'big.pdf', { type: 'application/pdf' }),
        ]),
      ).toMatchObject({ key: 'upload.materialTooLarge' });
    });
    expect(api.uploadMaterialFile).not.toHaveBeenCalled();
    expect(probe.current!.materials).toEqual([]);
  });

  it('retries a failed upload and a failed extraction', async () => {
    api.uploadMaterialFile.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await act(async () => {
      await probe.current!.add([pdf()]);
    });
    await flush();
    expect(only()).toMatchObject({
      status: 'failed',
      failure: {
        stage: 'upload',
        key: 'upload.materialUploadFailed',
        values: { name: 'notes.pdf' },
      },
    });

    api.uploadMaterialFile.mockResolvedValueOnce(stored('failed'));
    await act(async () => probe.current!.retry(only().id));
    await flush();
    expect(only()).toMatchObject({ status: 'failed', failure: { stage: 'extraction' } });

    await act(async () => probe.current!.retry(only().id));
    expect(api.parseLibraryMaterial).toHaveBeenCalledWith('mat_1');
    expect(only()).toMatchObject({ status: 'extracting' });

    await act(async () => library.changed('none'));
    api.parseLibraryMaterial.mockRejectedValueOnce(new RuntimeApiError(500, 'INTERNAL', 'raw'));
    api.fetchMaterialSnapshot.mockResolvedValue(stored('failed'));
    await act(async () => library.changed('mat_1'));
    await act(async () => probe.current!.retry(only().id));
    expect(only().failure).toEqual({ stage: 'extraction', key: 'toolbar.materialFailed' });

    await act(async () => probe.current!.remove(only().id));
    expect(probe.current!.materials).toEqual([]);
    expect(probe.current!.allReady).toBe(true);
  });

  it('passes on the code of an upload the host refused, not its words', async () => {
    const { UploadRefusedError } = await import('@/lib/workbench/upload-refused');
    api.uploadMaterialFile.mockRejectedValueOnce(
      new UploadRefusedError(429, 'PLAN_LIMIT', 'Your plan allows 10 MB'),
    );
    await act(async () => {
      await probe.current!.add([pdf()]);
    });
    await flush();
    expect(only().failure).toEqual({
      stage: 'upload',
      code: 'PLAN_LIMIT',
      key: 'upload.materialUploadFailed',
      values: { name: 'notes.pdf' },
    });
  });

  it.each([
    [413, 'upload.fileTooLarge'],
    [415, 'upload.unsupportedMaterialFormat'],
    [429, 'upload.materialQuotaExceeded'],
    [507, 'upload.materialQuotaExceeded'],
    [500, 'upload.materialUploadFailed'],
  ])('says a %i of the upload in the words the reader needs', async (status, key) => {
    api.uploadMaterialFile.mockRejectedValueOnce(new RuntimeApiError(status, 'X', 'raw'));
    await act(async () => {
      await probe.current!.add([pdf()]);
    });
    await flush();
    expect(only().failure).toEqual({ stage: 'upload', key, values: { name: 'notes.pdf' } });
  });

  it.each([
    [
      { reasonCode: 'service_unreachable' },
      { key: 'workspace.knowledgeBase.failure.service_unreachable.description' },
    ],
    [
      { reasonCode: 'pages_failed', reasonValues: { firstPage: 3, lastPage: 4 } },
      {
        key: 'workspace.knowledgeBase.failure.pages_failed.description',
        values: { firstPage: 3, lastPage: 4 },
      },
    ],
    [{ reasonCode: 'of_a_later_version' }, { key: 'toolbar.materialFailed' }],
    [{}, { key: 'toolbar.materialFailed' }],
  ])('explains the failure %j, never in the words of the server', async (reason, failure) => {
    await attach(stored('failed', { failure: { message: 'raw server text', ...reason } }));
    expect(only().failure).toMatchObject({ stage: 'extraction', ...failure });
    expect(JSON.stringify(only().failure)).not.toContain('raw');
  });

  it('stops the upload of a file that is removed, and of all when the composer goes away', async () => {
    const signals: AbortSignal[] = [];
    api.uploadMaterialFile.mockImplementation((_file, { signal }) => {
      signals.push(signal);
      return new Promise(() => undefined);
    });
    await act(async () => {
      await probe.current!.add([pdf(), new File(['x'], 'b.txt', { type: 'text/plain' })]);
    });
    await act(async () => probe.current!.remove(only().id));
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    await act(async () => root.unmount());
    expect(signals[1]!.aborted).toBe(true);
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe)));
  });

  it('shows the chip (and holds Generate) before the policy is read, and withdraws it on a refusal', async () => {
    let answer!: (policy: MaterialPolicy) => void;
    api.fetchMaterialPolicy.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    let adding!: Promise<unknown>;
    await act(async () => {
      adding = probe.current!.add([
        new File([new Uint8Array(50)], 'big.pdf', { type: 'application/pdf' }),
      ]);
    });
    expect(probe.current!.materials).toHaveLength(1);
    expect(probe.current!.allReady).toBe(false);
    await act(async () => {
      answer(POLICY);
      await adding;
    });
    expect(await adding).toMatchObject({ key: 'upload.materialTooLarge' });
    expect(probe.current!.materials).toEqual([]);
    expect(probe.current!.allReady).toBe(true);
    expect(api.uploadMaterialFile).not.toHaveBeenCalled();
  });

  it('reads its materials every 30 seconds, and Generate checks they still exist', async () => {
    await attach(stored('pending'));
    api.fetchMaterialSnapshot.mockResolvedValue(stored('done'));
    await flush(30_000);
    expect(only()).toMatchObject({ status: 'ready' });

    // Gone meanwhile: the start is refused and the chip says so.
    api.fetchMaterialSnapshot.mockResolvedValue(null);
    let present: boolean | undefined;
    await act(async () => {
      present = await probe.current!.verify();
    });
    expect(present).toBe(false);
    expect(only()).toMatchObject({
      status: 'failed',
      failure: { key: 'toolbar.materialUnavailable' },
    });
    expect(probe.current!.allReady).toBe(false);

    // Its Retry uploads it again, and the material that is gone is forgotten.
    api.uploadMaterialFile.mockReturnValueOnce(new Promise(() => undefined));
    await act(async () => probe.current!.retry(only().id));
    await flush(30_000);
    expect(only()).toMatchObject({ status: 'uploading' });
  });

  it('keeps an upload going when the page goes into the back/forward cache', async () => {
    let signal!: AbortSignal;
    api.uploadMaterialFile.mockImplementation((_file, options) => {
      signal = options.signal;
      return new Promise(() => undefined);
    });
    await act(async () => {
      await probe.current!.add([pdf()]);
    });
    const hide = (persisted: boolean) =>
      act(async () => {
        const event = new Event('pagehide');
        Object.defineProperty(event, 'persisted', { value: persisted });
        window.dispatchEvent(event);
      });
    await hide(true);
    expect(signal.aborted).toBe(false);
    await hide(false);
    expect(signal.aborted).toBe(true);
  });
});
