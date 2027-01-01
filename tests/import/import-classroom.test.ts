// @vitest-environment jsdom
/** What the page does for an import: send the package, and say how the import ends. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runtime: {
    registerImport: vi.fn(),
    putImportPart: vi.fn(),
    completeImport: vi.fn(),
    cancelImport: vi.fn(),
    getImportSnapshot: vi.fn(),
  },
  sendParts: vi.fn(),
  toast: { loading: vi.fn(), success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}));
vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('@/runtime/contract/generated/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/runtime/contract/generated/sdk')>()),
  createRuntimeClient: () => mocks.runtime,
}));
vi.mock('@/lib/utils/resumable-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/resumable-upload')>()),
  sendParts: mocks.sendParts,
  pause: async () => {},
}));
vi.mock('@/lib/utils/stage-storage', () => ({ LIBRARY_CHANGED_EVENT: 'library-changed' }));

import { importClassroom, resumeImports } from '@/lib/import/import-classroom';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

const { runtime, toast } = mocks;
const t = (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key);
const file = new File(['zip'], 'Tides.maic.zip');
const receipt = { resource: { type: 'import', id: 'import-1' } };
const UPLOADING = { name: file.name, status: 'uploading', upload: { partBytes: 8 } };
const IMPORTING = { name: file.name, status: 'importing' };
const refused = (status: number, code: string) =>
  new RuntimeApiError(status, code, 'internal words');

/** What the snapshot answers, one after the other; the last one stays. */
const answers = (...jobs: object[]) => {
  runtime.getImportSnapshot.mockReset();
  for (const job of jobs.slice(0, -1)) runtime.getImportSnapshot.mockResolvedValueOnce(job);
  runtime.getImportSnapshot.mockResolvedValue(jobs.at(-1));
};
/** The cancel button of the last toast shown. */
const pressCancel = () => toast.loading.mock.calls.at(-1)![1].action.onClick();
const untold = () => JSON.parse(localStorage.getItem('openmaic.imports') ?? '[]');

describe('importing a course package in the browser', () => {
  const changed = vi.fn();
  window.addEventListener('library-changed', changed);

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    toast.loading.mockReturnValue('toast');
    runtime.registerImport.mockReset().mockResolvedValue(receipt);
    runtime.completeImport.mockReset().mockResolvedValue(receipt);
    runtime.cancelImport.mockReset().mockResolvedValue(receipt);
    mocks.sendParts.mockReset().mockResolvedValue(undefined);
  });

  it('sends the package, follows the import and refreshes the library', async () => {
    answers(UPLOADING, IMPORTING, { ...IMPORTING, status: 'succeeded', courseId: 'c' });
    await importClassroom(file, 'folder-1', t);
    expect(runtime.registerImport.mock.calls[0]![0].body).toEqual({
      name: 'Tides.maic.zip',
      bytes: 3,
      folderId: 'folder-1',
    });
    expect(mocks.sendParts.mock.calls[0]![0]).toMatchObject({ file, partBytes: 8 });
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(toast.success.mock.calls[0]).toEqual([
      'import.success',
      { id: 'toast', action: undefined, description: undefined },
    ]);
    expect(changed).toHaveBeenCalledOnce();
    expect(untold()).toEqual([]);
  });

  it.each([
    ['Tides.MAIC.ZIP', 'import.error.damaged'],
    ['Tides.zip', 'import.error.invalidZip'],
  ])('uses the saved name of an unreadable file after a reload: %s', async (name, sentence) => {
    localStorage.setItem('openmaic.imports', '["import-7"]');
    answers({ name, status: 'failed', errorCode: 'IMPORT_INVALID_PACKAGE' });
    resumeImports(t);
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(toast.error.mock.calls[0]![0]).toBe(sentence);
  });

  it.each([
    ['IMPORT_INVALID_PACKAGE', 'import.error.damaged'],
    ['IMPORT_INVALID_COURSE', 'import.error.damaged'],
    ['IMPORT_UNSUPPORTED_VERSION', 'import.error.newerVersion'],
    ['IMPORT_TOO_LARGE', 'import.error.tooLarge'],
    ['IMPORT_INVALID_PPTX', 'import.error.invalidPptx'],
    ['IMPORT_PPTX_TOO_LARGE', 'import.error.pptxTooLarge'],
    ['ASSET_QUOTA_EXCEEDED', 'import.error.storageFull'],
    ['SOMETHING_NEW', 'import.error.failed'],
  ])('says in its own words that an import failed with %s', async (errorCode, sentence) => {
    answers(UPLOADING, { ...IMPORTING, status: 'failed', errorCode });
    await importClassroom(file, undefined, t);
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(toast.error.mock.calls[0]![0]).toBe(sentence);
    expect(changed).not.toHaveBeenCalled();
  });

  it.each([
    [refused(413, 'INVALID_SIZE'), 'import.error.tooLarge'],
    [refused(413, 'ANYTHING_OF_A_PROXY'), 'import.error.tooLarge'],
    [refused(429, 'ACTIVE_IMPORT_LIMIT'), 'import.error.busy'],
    [refused(400, 'INVALID_REQUEST'), 'import.error.failed'],
  ])('says why an import cannot start', async (error, sentence) => {
    runtime.registerImport.mockRejectedValue(error);
    await importClassroom(file, undefined, t);
    expect(toast.error.mock.calls).toEqual([[sentence, { id: 'toast', action: undefined }]]);
    expect(runtime.cancelImport).not.toHaveBeenCalled();
    expect(untold()).toEqual([]);
  });

  it('says that a PowerPoint file is too large in the words for one', async () => {
    runtime.registerImport.mockRejectedValue(refused(413, 'INVALID_SIZE'));
    await importClassroom(new File(['zip'], 'Tides.PPTX'), undefined, t);
    expect(toast.error.mock.calls[0]![0]).toBe('import.error.pptxTooLarge');
  });

  it('gives the upload up when it is cancelled', async () => {
    answers(UPLOADING);
    mocks.sendParts.mockImplementation(async ({ signal }) => {
      pressCancel();
      signal.throwIfAborted();
    });
    await importClassroom(file, undefined, t);
    expect(runtime.cancelImport).toHaveBeenCalledOnce();
    expect(runtime.completeImport).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.dismiss).toHaveBeenCalledWith('toast');
  });

  it('cancels the import once it is uploaded', async () => {
    answers(UPLOADING, IMPORTING);
    runtime.cancelImport.mockImplementation(async () => {
      answers({ ...IMPORTING, status: 'cancelled' });
      return receipt;
    });
    toast.loading.mockImplementation((text: string, options?: { action?: unknown }) => {
      if (text === 'import.importing' && options?.action) queueMicrotask(pressCancel);
      return 'toast';
    });
    await importClassroom(file, undefined, t);
    await vi.waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith('toast'));
    expect(runtime.cancelImport).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(untold()).toEqual([]);
  });

  it('says after a reload how an import ended, once', async () => {
    localStorage.setItem('openmaic.imports', '["import-7","import-8"]');
    runtime.getImportSnapshot.mockReset().mockImplementation(async ({ id }) => {
      if (id === 'import-8') throw refused(404, 'NOT_FOUND');
      return { ...IMPORTING, status: 'succeeded' };
    });
    resumeImports(t);
    resumeImports(t);
    await vi.waitFor(() => expect(untold()).toEqual([]));
    expect(toast.success).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
    resumeImports(t);
    expect(runtime.getImportSnapshot).toHaveBeenCalledTimes(2);
  });

  it('keeps an import to tell about while the server refuses to answer', async () => {
    localStorage.setItem('openmaic.imports', '["import-9"]');
    runtime.getImportSnapshot.mockReset().mockRejectedValue(refused(401, 'UNAUTHENTICATED'));
    resumeImports(t);
    await vi.waitFor(() => expect(toast.dismiss).toHaveBeenCalled());
    expect(untold()).toEqual(['import-9']);
  });
});
