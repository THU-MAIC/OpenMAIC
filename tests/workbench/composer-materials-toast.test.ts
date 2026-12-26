// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ComponentProps } from 'react';
import type { ComposerMaterials } from '@/components/workbench/compose-extras';
import { refusedUpload, storedMaterial } from './_material-upload';

const library = vi.hoisted(() => ({ changed: (_id: string): void => undefined }));
vi.mock('@/lib/owner-notifications-client', () => ({
  watchOwnerNotifications: (listen: {
    onCaughtUp: () => void;
    onChange: (resource: object) => void;
  }) => {
    queueMicrotask(listen.onCaughtUp);
    library.changed = (id) => listen.onChange({ type: 'material', id });
    return { live: () => true, close: () => undefined };
  },
}));
const upload = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workbench/material-upload', () => ({ uploadMaterialFile: upload }));

const LOCALE_STORAGE_KEY = 'locale';

const values = new Map<string, string>();
const localStorageStub = {
  get length() {
    return values.size;
  },
  clear: () => values.clear(),
  getItem: (key: string) => values.get(key) ?? null,
  key: (index: number) => [...values.keys()][index] ?? null,
  removeItem: (key: string) => void values.delete(key),
  setItem: (key: string, value: string) => void values.set(key, String(value)),
} as Storage;

const LIMIT_TOAST = {
  'en-US': 'File too large. Please select a file no larger than 95.3 MB.',
  'zh-CN': '文件过大，请选择不超过 95.3MB 的文件。',
  'de-DE': 'Die Datei ist zu groß. Wähle eine Datei mit höchstens 95,3 MB aus.',
} as const;

const GENERIC_TOAST = '文件过大，请压缩或拆分后重试。';

const STATUS_TOAST = {
  415: {
    'en-US': 'Unsupported file type. Please choose a supported file.',
    'zh-CN': '不支持此文件类型，请选择受支持的文件。',
    'de-DE': 'Dieser Dateityp wird nicht unterstützt. Wähle eine unterstützte Datei aus.',
  },
  429: {
    'en-US': 'Material upload limit reached.',
    'zh-CN': '已达到材料上传限额。',
    'de-DE': 'Upload-Limit für Materialien erreicht.',
  },
} as const;

/** The page's reads: the runtime is there, documents may have `maxDocumentBytes`. */
const pageReads = (maxDocumentBytes?: number) =>
  vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/agent/runtime')) return Response.json({ enabled: true });
    if (url === '/api/v1/generation-options')
      return Response.json({ materials: { maxDocumentBytes } });
    throw new Error(`unexpected fetch ${url}`);
  });

function pdfFile(): File {
  return new File(['stub'], 'notes.pdf', { type: 'application/pdf' });
}

async function loadModules() {
  vi.resetModules();
  const react = await import('react');
  const { createRoot } = await import('react-dom/client');
  const sonner = await import('sonner');
  const i18next = (await import('i18next')).default;
  const { I18nextProvider, initReactI18next } = await import('react-i18next');
  const { I18nProvider } = await import('@/lib/hooks/use-i18n');
  const { useComposerMaterials } = await import('@/components/workbench/compose-extras');
  const { workbenchResourceFor } = await import('@/lib/i18n/workbench');
  return {
    react,
    createRoot,
    sonner,
    i18next,
    I18nextProvider,
    initReactI18next,
    I18nProvider,
    useComposerMaterials,
    workbenchResourceFor,
  };
}

async function mountComposer(locale: string, fetchImpl: typeof fetch) {
  vi.stubGlobal('fetch', fetchImpl);
  vi.stubGlobal('localStorage', localStorageStub);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorageStub.setItem(LOCALE_STORAGE_KEY, locale);

  const modules = await loadModules();
  const errorSpy = vi.spyOn(modules.sonner.toast, 'error').mockReturnValue('toast-id');
  const instance = modules.i18next.createInstance();
  await instance.use(modules.initReactI18next).init({
    lng: locale,
    fallbackLng: false,
    interpolation: { escapeValue: false },
    resources: {
      [locale]: { translation: { workbench: modules.workbenchResourceFor(locale) } },
    },
  });

  const sink: { current: ComposerMaterials | null } = { current: null };
  function Harness() {
    sink.current = modules.useComposerMaterials();
    return null;
  }

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = modules.createRoot(container);
  await modules.react.act(async () => {
    root.render(
      modules.react.createElement(
        modules.I18nextProvider,
        { i18n: instance },
        modules.react.createElement(
          modules.I18nProvider,
          { initialLocale: locale } as ComponentProps<typeof modules.I18nProvider>,
          modules.react.createElement(Harness),
        ),
      ),
    );
  });

  return {
    sink,
    errorSpy,
    act: modules.react.act,
    async dispose() {
      await modules.react.act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/** The entries in one state, as the attachment list holds them. */
const inState = (sink: { current: ComposerMaterials | null }, status: 'uploading' | 'failed') =>
  (sink.current?.attachments ?? []).filter((entry) => entry.status === status);

/** Flush React (state set inside one `act` lands when it ends) until `check` holds. */
const until = (act: (fn: () => Promise<void>) => Promise<void>, check: () => void) =>
  vi.waitFor(
    async () => {
      await act(async () => {});
      check();
    },
    { timeout: 5000 },
  );

describe('composer material upload failures, said on the card (no toast)', () => {
  let dispose: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await dispose?.();
    dispose = null;
    localStorageStub.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    upload.mockReset();
  });

  it.each([
    [415, 'en-US'],
    [415, 'zh-CN'],
    [415, 'de-DE'],
    [429, 'en-US'],
    [429, 'zh-CN'],
    [429, 'de-DE'],
  ] as const)(
    'says localized %s in %s on the card without server details, toast or retry',
    async (status, locale) => {
      upload.mockImplementation(() => refusedUpload(status, 'raw server failure'));
      const mounted = await mountComposer(locale, pageReads());
      dispose = mounted.dispose;

      await mounted.act(async () => {
        await vi.waitFor(() => expect(mounted.sink.current?.enabled).toBe(true));
      });
      await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
      await until(mounted.act, () => expect(inState(mounted.sink, 'failed')).toHaveLength(1));

      const [entry] = mounted.sink.current!.attachments;
      expect(entry).toMatchObject({
        status: 'failed',
        reason: STATUS_TOAST[status][locale],
        // A refusal sending again cannot fix: remove only.
        retryable: false,
      });
      expect(JSON.stringify(entry)).not.toContain('raw server failure');
      expect(mounted.errorSpy).not.toHaveBeenCalled();
      expect(mounted.sink.current?.sendBlock).toEqual({ kind: 'failed', count: 1 });
      expect(upload).toHaveBeenCalledTimes(1);
    },
  );

  it('says in the language of the reader that the host refused a file, and offers no retry', async () => {
    upload.mockImplementation(async () => {
      const { UploadRefusedError } = await import('@/lib/workbench/upload-refused');
      throw new UploadRefusedError(429, 'PLAN_LIMIT', 'Your plan allows 10 MB');
    });
    const mounted = await mountComposer('zh-CN', pageReads());
    dispose = mounted.dispose;
    await until(mounted.act, () => expect(mounted.sink.current?.enabled).toBe(true));
    await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
    await until(mounted.act, () => expect(inState(mounted.sink, 'failed')).toHaveLength(1));
    expect(inState(mounted.sink, 'failed')[0]).toMatchObject({
      reason: '上传失败',
      retryable: false,
    });
  });

  it.each(['de-DE', 'zh-CN', 'en-US'] as const)(
    'says the localized effective limit on the card of a file over it (%s)',
    async (locale) => {
      const mounted = await mountComposer(locale, pageReads(100_000_000));
      dispose = mounted.dispose;

      await mounted.act(async () => {
        await vi.waitFor(() => {
          expect(mounted.sink.current?.enabled).toBe(true);
        });
      });

      const file = pdfFile();
      Object.defineProperty(file, 'size', { value: 100_000_001 });
      await mounted.act(async () => mounted.sink.current?.addFiles([file]));
      await until(mounted.act, () => expect(inState(mounted.sink, 'failed')).toHaveLength(1));

      expect(mounted.errorSpy).not.toHaveBeenCalled();
      expect(inState(mounted.sink, 'failed')).toEqual([
        expect.objectContaining({ name: 'notes.pdf', reason: LIMIT_TOAST[locale] }),
      ]);
      expect(mounted.sink.current?.materials).toEqual([]);
      expect(inState(mounted.sink, 'uploading')).toEqual([]);
      expect(upload).not.toHaveBeenCalled();
    },
  );

  it('says the generic localized reason for a 413 of the server', async () => {
    upload.mockImplementation(() => refusedUpload(413, 'upload too large'));
    const mounted = await mountComposer('zh-CN', pageReads());
    dispose = mounted.dispose;

    await mounted.act(async () => {
      await vi.waitFor(() => {
        expect(mounted.sink.current?.enabled).toBe(true);
      });
    });
    await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
    await until(mounted.act, () => expect(inState(mounted.sink, 'failed')).toHaveLength(1));

    expect(mounted.errorSpy).not.toHaveBeenCalled();
    expect(inState(mounted.sink, 'uploading')).toEqual([]);
    const [entry] = inState(mounted.sink, 'failed');
    const shown = String(entry?.status === 'failed' ? entry.reason : '');
    expect(shown).toBe(GENERIC_TOAST);
    expect(shown).not.toContain('upload too large');
  });

  it('does not upload before the runtime probe enables materials', async () => {
    let resolveRuntime: (response: Response) => void = () => undefined;
    const runtime = new Promise<Response>((resolve) => {
      resolveRuntime = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/agent/runtime')) return runtime;
      throw new Error(`unexpected fetch ${url}`);
    });
    const mounted = await mountComposer('en-US', fetchMock);
    dispose = mounted.dispose;

    await mounted.act(async () => {
      mounted.sink.current?.addFiles([pdfFile()]);
    });

    expect(mounted.sink.current?.enabled).toBe(false);
    expect(upload).not.toHaveBeenCalled();
    expect(mounted.errorSpy).not.toHaveBeenCalled();
    resolveRuntime(Response.json({ enabled: false }));
    await runtime;
  });
});

describe('composer material progress and recovery', () => {
  let dispose: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await dispose?.();
    dispose = null;
    localStorageStub.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    upload.mockReset();
  });

  const id = 'mat_00000000000000000000000001';
  const staged = storedMaterial(id, 'notes.pdf', { processing: 'pending' });

  it('keeps a failed upload with its reason and sends it again on retry', async () => {
    // A server failure (not a refusal): sending it again can help.
    upload
      .mockImplementationOnce(() => refusedUpload(500, 'raw'))
      .mockResolvedValue(storedMaterial(id, 'notes.pdf'));
    const mounted = await mountComposer('zh-CN', pageReads());
    dispose = mounted.dispose;
    await until(mounted.act, () => expect(mounted.sink.current?.enabled).toBe(true));
    await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
    await until(mounted.act, () => expect(inState(mounted.sink, 'failed')).toHaveLength(1));
    const failed = inState(mounted.sink, 'failed')[0]!;
    expect(failed).toMatchObject({ reason: '上传中断' });
    expect(mounted.sink.current?.attachments[0]).toMatchObject({ retryable: true });

    await mounted.act(async () => mounted.sink.current?.retryFailed(failed.id));
    await until(mounted.act, () => expect(mounted.sink.current?.materials).toHaveLength(1));
    expect(upload).toHaveBeenCalledTimes(2);
    expect(inState(mounted.sink, 'failed')).toEqual([]);
    // The same card, in the same place.
    expect(mounted.sink.current?.attachments.map((entry) => entry.id)).toEqual([failed.id]);
  });

  it('lets an upload be removed while it runs: its answer never brings the card back', async () => {
    let release: (stored: typeof staged) => void = () => undefined;
    upload.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const mounted = await mountComposer('en-US', pageReads());
    dispose = mounted.dispose;
    await until(mounted.act, () => expect(mounted.sink.current?.enabled).toBe(true));
    await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
    await until(mounted.act, () => expect(inState(mounted.sink, 'uploading')).toHaveLength(1));
    expect(mounted.sink.current?.sendBlock).toEqual({ kind: 'uploading', count: 1 });
    const entry = inState(mounted.sink, 'uploading')[0]!.id;

    await mounted.act(async () => mounted.sink.current?.removeAttachment(entry));
    expect(mounted.sink.current?.attachments).toEqual([]);
    expect(mounted.sink.current?.sendBlock).toBeNull();

    await vi.waitFor(() => expect(upload).toHaveBeenCalled());
    await mounted.act(async () => release(staged));
    await mounted.act(async () => {});
    expect(mounted.sink.current?.attachments).toEqual([]);
    expect(mounted.sink.current?.materials).toEqual([]);
  });

  it('refuses a batch over the cap whole and says how many more fit, without a toast', async () => {
    upload.mockReturnValue(new Promise(() => undefined));
    const mounted = await mountComposer('en-US', pageReads());
    dispose = mounted.dispose;
    await until(mounted.act, () => expect(mounted.sink.current?.enabled).toBe(true));
    await mounted.act(async () =>
      mounted.sink.current?.addFiles(Array.from({ length: 18 }, () => pdfFile())),
    );
    await mounted.act(async () =>
      mounted.sink.current?.addFiles(Array.from({ length: 3 }, () => pdfFile())),
    );
    expect(mounted.sink.current?.attachments).toHaveLength(18);
    expect(mounted.sink.current?.notice).toEqual({ kind: 'cap', attempted: 3, room: 2 });
    expect(mounted.errorSpy).not.toHaveBeenCalled();

    // Removing one makes room at once, an upload still running included.
    const first = mounted.sink.current!.attachments[0]!.id;
    await mounted.act(async () => mounted.sink.current?.removeAttachment(first));
    await mounted.act(async () =>
      mounted.sink.current?.addFiles(Array.from({ length: 3 }, () => pdfFile())),
    );
    expect(mounted.sink.current?.attachments).toHaveLength(20);
    expect(mounted.sink.current?.notice).toBeNull();
  });

  it('follows a staged upload while it is parsed, and parses a failed one again', async () => {
    upload.mockResolvedValue(staged);
    let reads = 0;
    let reparses = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/agent/runtime')) return Response.json({ enabled: true });
      if (url.endsWith(`/materials/${id}/process`) && init?.method === 'POST') {
        reparses += 1;
        return Response.json({ accepted: true, resource: { type: 'material', id } });
      }
      if (url.endsWith(`/materials/${id}/snapshot`)) {
        reads += 1;
        const state =
          reads === 1
            ? { processing: 'running' }
            : reads === 2
              ? { processing: 'failed', failure: { reasonCode: 'no_text_extracted' } }
              : { processing: 'done' };
        return Response.json({ ...staged, ...state });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const mounted = await mountComposer('en-US', fetchMock);
    dispose = mounted.dispose;
    await until(mounted.act, () => expect(mounted.sink.current?.enabled).toBe(true));
    await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
    await until(mounted.act, () => expect(reads).toBe(1));
    await mounted.act(async () => library.changed('another'));
    expect(reads).toBe(1);
    await mounted.act(async () => library.changed(id));
    await until(mounted.act, () =>
      expect(mounted.sink.current?.extraction[id]).toEqual({
        status: 'failed',
        reasonCode: 'no_text_extracted',
      }),
    );
    expect(reads).toBe(2);

    // A parse failure does not hold the message.
    expect(mounted.sink.current?.sendBlock).toBeNull();

    await mounted.act(async () => mounted.sink.current?.retryExtraction(id));
    expect(mounted.sink.current?.extraction[id]).toEqual({ status: 'pending' });
    await mounted.act(async () => library.changed(id));
    await until(mounted.act, () =>
      expect(mounted.sink.current?.extraction[id]).toEqual({ status: 'done' }),
    );
    expect(reparses).toBe(1);
    expect(reads).toBe(3);
    expect(mounted.errorSpy).not.toHaveBeenCalled();
  });
});
