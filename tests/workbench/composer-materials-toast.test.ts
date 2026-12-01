// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ComponentProps } from 'react';
import type { ComposerMaterials } from '@/components/workbench/compose-extras';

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

function tooLargeResponse(): Response {
  return new Response(
    JSON.stringify({
      success: false,
      errorCode: 'INVALID_REQUEST',
      error: 'upload exceeds 100000000 bytes',
      maxBytes: 100_000_000,
    }),
    {
      status: 413,
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'upload-trace-123',
      },
    },
  );
}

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
  // Uploads report progress through XMLHttpRequest when the page has it; here
  // they go through the fetch mock instead.
  vi.stubGlobal('XMLHttpRequest', undefined);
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
      let materialPosts = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/agent/runtime')) return Response.json({ enabled: true });
        if (url.includes('/api/materials')) {
          materialPosts += 1;
          return Response.json(
            { error: 'raw server failure' },
            { status, headers: { 'x-request-id': 'upload-trace-123' } },
          );
        }
        throw new Error(`unexpected fetch ${url}`);
      });
      const mounted = await mountComposer(locale, fetchMock);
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
      expect(JSON.stringify(entry)).not.toContain('upload-trace-123');
      expect(mounted.errorSpy).not.toHaveBeenCalled();
      expect(mounted.sink.current?.sendBlock).toEqual({ kind: 'failed', count: 1 });
      expect(materialPosts).toBe(1);
    },
  );

  it.each(['de-DE', 'zh-CN', 'en-US'] as const)(
    'says the localized effective limit on the card after a 413 upload (%s)',
    async (locale) => {
      let materialPosts = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/agent/runtime')) return Response.json({ enabled: true });
        if (url.includes('/api/materials')) {
          materialPosts += 1;
          return tooLargeResponse();
        }
        throw new Error(`unexpected fetch ${url}`);
      });
      const mounted = await mountComposer(locale, fetchMock);
      dispose = mounted.dispose;

      await mounted.act(async () => {
        await vi.waitFor(() => {
          expect(mounted.sink.current?.enabled).toBe(true);
        });
      });

      await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
      await until(mounted.act, () => expect(inState(mounted.sink, 'failed')).toHaveLength(1));

      expect(mounted.errorSpy).not.toHaveBeenCalled();
      expect(inState(mounted.sink, 'failed')).toEqual([
        expect.objectContaining({ name: 'notes.pdf', reason: LIMIT_TOAST[locale] }),
      ]);
      expect(mounted.sink.current?.materials).toEqual([]);
      expect(inState(mounted.sink, 'uploading')).toEqual([]);
      expect(materialPosts).toBe(1);
    },
  );

  it.each([
    ['json', () => Response.json({ error: 'upload too large' }, { status: 413 })],
    [
      'html',
      () =>
        new Response('<html>Request Entity Too Large</html>', {
          status: 413,
          headers: { 'content-type': 'text/html' },
        }),
    ],
  ] as const)('says the generic localized reason for a 413 %s body', async (_kind, respond) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/agent/runtime')) return Response.json({ enabled: true });
      if (url.includes('/api/materials')) return respond();
      throw new Error(`unexpected fetch ${url}`);
    });
    const mounted = await mountComposer('zh-CN', fetchMock);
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
    expect(shown).not.toContain('Request Entity');
    expect(shown).not.toContain('requestId');
  });

  it('does not upload before the runtime probe enables materials', async () => {
    let materialPosts = 0;
    let resolveRuntime: (response: Response) => void = () => undefined;
    const runtime = new Promise<Response>((resolve) => {
      resolveRuntime = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/agent/runtime')) return runtime;
      if (url.includes('/api/materials')) {
        materialPosts += 1;
        return tooLargeResponse();
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const mounted = await mountComposer('en-US', fetchMock);
    dispose = mounted.dispose;

    await mounted.act(async () => {
      mounted.sink.current?.addFiles([pdfFile()]);
    });

    expect(mounted.sink.current?.enabled).toBe(false);
    expect(materialPosts).toBe(0);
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
  });

  const staged = {
    materialId: 'mat_00000000000000000000000001',
    originalName: 'notes.pdf',
    bytes: 4,
    mime: 'application/pdf',
    extraction: { status: 'pending' },
  };

  it('keeps a failed upload with its reason and sends it again on retry', async () => {
    // A server failure (not a refusal): sending it again can help.
    let posts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/agent/runtime')) return Response.json({ enabled: true });
      if (url.includes('/api/materials/mat_')) {
        return Response.json({ material: { ...staged, extraction: { status: 'done' } } });
      }
      if (url.includes('/api/materials')) {
        posts += 1;
        return posts === 1
          ? Response.json({ error: 'raw' }, { status: 500 })
          : Response.json(staged, { status: 201 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const mounted = await mountComposer('zh-CN', fetchMock);
    dispose = mounted.dispose;
    await until(mounted.act, () => expect(mounted.sink.current?.enabled).toBe(true));
    await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
    await until(mounted.act, () => expect(inState(mounted.sink, 'failed')).toHaveLength(1));
    const failed = inState(mounted.sink, 'failed')[0]!;
    expect(failed).toMatchObject({ reason: '上传中断' });
    expect(mounted.sink.current?.attachments[0]).toMatchObject({ retryable: true });

    await mounted.act(async () => mounted.sink.current?.retryFailed(failed.id));
    await until(mounted.act, () => expect(mounted.sink.current?.materials).toHaveLength(1));
    expect(posts).toBe(2);
    expect(inState(mounted.sink, 'failed')).toEqual([]);
    // The same card, in the same place.
    expect(mounted.sink.current?.attachments.map((entry) => entry.id)).toEqual([failed.id]);
  });

  it('lets an upload be removed while it runs: its answer never brings the card back', async () => {
    let release: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/agent/runtime')) return Response.json({ enabled: true });
      if (url.includes('/api/materials/mat_')) {
        return Response.json({ material: { ...staged, extraction: { status: 'done' } } });
      }
      if (url.includes('/api/materials/policy')) return Response.json({});
      if (url.includes('/api/materials')) {
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const mounted = await mountComposer('en-US', fetchMock);
    dispose = mounted.dispose;
    await until(mounted.act, () => expect(mounted.sink.current?.enabled).toBe(true));
    await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
    await until(mounted.act, () => expect(inState(mounted.sink, 'uploading')).toHaveLength(1));
    expect(mounted.sink.current?.sendBlock).toEqual({ kind: 'uploading', count: 1 });
    const id = inState(mounted.sink, 'uploading')[0]!.id;

    await mounted.act(async () => mounted.sink.current?.removeAttachment(id));
    expect(mounted.sink.current?.attachments).toEqual([]);
    expect(mounted.sink.current?.sendBlock).toBeNull();

    await vi.waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => String(u).endsWith('/api/materials?scope=library')),
      ).toBe(true),
    );
    await mounted.act(async () => release(Response.json(staged, { status: 201 })));
    await mounted.act(async () => {});
    expect(mounted.sink.current?.attachments).toEqual([]);
    expect(mounted.sink.current?.materials).toEqual([]);
  });

  it('refuses a batch over the cap whole and says how many more fit, without a toast', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/agent/runtime')) return Response.json({ enabled: true });
      return new Promise<Response>(() => undefined);
    });
    const mounted = await mountComposer('en-US', fetchMock);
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
    let reads = 0;
    let reparses = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/agent/runtime')) return Response.json({ enabled: true });
      if (url.endsWith('/extraction') && init?.method === 'POST') {
        reparses += 1;
        return Response.json({ ok: true });
      }
      if (url.includes('/api/materials/mat_')) {
        reads += 1;
        const extraction =
          reads === 1
            ? { status: 'running' }
            : reads === 2
              ? { status: 'failed', reasonCode: 'no_text_extracted', error: 'raw' }
              : { status: 'done' };
        return Response.json({ material: { ...staged, extraction } });
      }
      if (url.includes('/api/materials')) return Response.json(staged, { status: 201 });
      throw new Error(`unexpected fetch ${url}`);
    });
    const mounted = await mountComposer('en-US', fetchMock);
    dispose = mounted.dispose;
    await until(mounted.act, () => expect(mounted.sink.current?.enabled).toBe(true));
    await mounted.act(async () => mounted.sink.current?.addFiles([pdfFile()]));
    await until(mounted.act, () => expect(mounted.sink.current?.materials).toHaveLength(1));
    const id = staged.materialId;
    await until(mounted.act, () =>
      expect(mounted.sink.current?.extraction[id]).toEqual({
        status: 'failed',
        reasonCode: 'no_text_extracted',
      }),
    );
    // A failure stops the polling until the teacher asks again.
    expect(reads).toBe(2);

    // A parse failure does not hold the message.
    expect(mounted.sink.current?.sendBlock).toBeNull();

    await mounted.act(async () => mounted.sink.current?.retryExtraction(id));
    await until(mounted.act, () =>
      expect(mounted.sink.current?.extraction[id]).toEqual({ status: 'done' }),
    );
    expect(reparses).toBe(1);
    expect(reads).toBe(3);
    expect(mounted.errorSpy).not.toHaveBeenCalled();
  }, 15_000);
});
