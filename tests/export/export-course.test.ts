// @vitest-environment jsdom
/** What the page does for an export: save the course, ask for the file, and hand it over. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runtime: { startExport: vi.fn(), getExportSnapshot: vi.fn(), cancelExport: vi.fn() },
  flushStageSave: vi.fn(),
  hasUnsavedCourseEdit: vi.fn(),
  saveAs: vi.fn(),
  toast: {
    loading: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  },
}));
vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('file-saver', () => ({ saveAs: mocks.saveAs }));
vi.mock('@/lib/store/stage', () => ({
  flushStageSave: mocks.flushStageSave,
  hasUnsavedCourseEdit: mocks.hasUnsavedCourseEdit,
}));
vi.mock('@/runtime/contract/generated/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/runtime/contract/generated/sdk')>()),
  createRuntimeClient: () => mocks.runtime,
}));
vi.mock('@/lib/utils/resumable-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/resumable-upload')>()),
  pause: async () => {},
}));

import { exportCourse, resumeExports } from '@/lib/export/export-course';
import { isExportBusy } from '@/lib/store/export-busy';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

const { runtime, toast, saveAs } = mocks;
const t = (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key);
const DONE = {
  id: 'export-1',
  name: 'Tides.maic.zip',
  status: 'succeeded',
  notices: { missingMedia: 0, unavailableHosts: [] },
};
const file = ['/api/v1/exports/export-1/content', 'Tides.maic.zip'];

/** What the snapshot answers, one after the other; the last one stays. */
const answers = (...jobs: object[]) => {
  runtime.getExportSnapshot.mockReset();
  for (const job of jobs.slice(0, -1)) runtime.getExportSnapshot.mockResolvedValueOnce(job);
  runtime.getExportSnapshot.mockResolvedValue(jobs.at(-1));
};
const untold = () => JSON.parse(localStorage.getItem('openmaic.exports') ?? '[]');
const start = () => exportCourse('course-1', { format: 'course-package' }, t);

describe('exporting a course in the browser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    toast.loading.mockReturnValue('toast');
    mocks.flushStageSave.mockReset().mockResolvedValue(undefined);
    mocks.hasUnsavedCourseEdit.mockReset().mockReturnValue(false);
    runtime.startExport.mockReset().mockResolvedValue({ resource: { id: 'export-1' } });
    runtime.cancelExport.mockReset().mockResolvedValue({});
  });

  it('saves the course, follows its export and saves the file', async () => {
    answers({ ...DONE, status: 'queued' }, { ...DONE, status: 'exporting' }, DONE);
    runtime.startExport.mockImplementation(async () => {
      expect(mocks.flushStageSave).toHaveBeenCalledOnce();
      return { resource: { id: 'export-1' } };
    });
    const exporting = start();
    expect(isExportBusy()).toBe(true);
    await exporting;
    expect(runtime.startExport.mock.calls[0]![0]).toMatchObject({
      id: 'course-1',
      body: { format: 'course-package' },
    });
    expect(saveAs.mock.calls).toEqual([file]);
    expect(toast.success.mock.calls[0]).toMatchObject([
      'export.exportSuccess',
      { id: 'toast', action: { label: 'export.download' }, description: undefined },
    ]);
    expect(untold()).toEqual(['export-1']);
    toast.success.mock.calls[0]![1].onDismiss();
    expect(untold()).toEqual([]);
    expect(isExportBusy()).toBe(false);
  });

  it.each([
    ['fails', () => mocks.flushStageSave.mockRejectedValue(new Error('offline'))],
    ['leaves something unsaved', () => mocks.hasUnsavedCourseEdit.mockReturnValue(true)],
  ])('exports nothing when saving the course %s', async (_, arrange) => {
    arrange();
    await start();
    expect(runtime.startExport).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('export.error.unsaved', { id: 'toast' });
    expect(isExportBusy()).toBe(false);
  });

  it('allows another download until the automatic confirmation times out', async () => {
    answers(DONE);
    await start();
    const confirmation = toast.success.mock.calls[0]![1];
    expect(confirmation.duration).toBeUndefined();
    confirmation.action.onClick(new MouseEvent('click', { cancelable: true }));
    expect(saveAs.mock.calls).toEqual([file, file]);
    expect(untold()).toEqual(['export-1']);
    confirmation.onAutoClose();
    expect(untold()).toEqual([]);
    resumeExports(t);
    expect(runtime.getExportSnapshot).toHaveBeenCalledOnce();
  });

  it('offers a native download again after a disconnect and reload', async () => {
    answers(DONE);
    await start();
    expect(saveAs).toHaveBeenCalledOnce();
    resumeExports(t);
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    expect(toast.success.mock.calls[1]![1].action.label).toBe('export.download');
  });

  it('says what the file lacks', async () => {
    answers({ ...DONE, notices: { missingMedia: 2, unavailableHosts: ['cdn.example'] } });
    await start();
    expect(saveAs).toHaveBeenCalledOnce();
    expect(toast.warning.mock.calls[0]).toMatchObject([
      'export.exportSuccess',
      { description: 'export.mediaMissing export.needsNetwork' },
    ]);
  });

  it.each([
    ['EXPORT_TOO_LARGE', 'export.error.tooLarge'],
    ['EXPORT_PROJECT_UNAVAILABLE', 'export.error.projectUnavailable'],
    ['SOMETHING_NEW', 'export.exportFailed'],
  ])('says in its own words that an export failed with %s', async (errorCode, text) => {
    answers({ ...DONE, status: 'failed', errorCode });
    await start();
    expect(toast.error.mock.calls[0]![0]).toBe(text);
    expect(saveAs).not.toHaveBeenCalled();
    expect(untold()).toEqual([]);
  });

  it.each([
    ['pptx', 'EXPORT_TOO_LARGE', 'export.error.slidesTooLarge'],
    ['pptx', 'EXPORT_EMPTY', 'export.noSlides'],
    ['html', 'EXPORT_TOO_LARGE', 'export.error.htmlTooLarge'],
    ['script-md', 'EXPORT_EMPTY', 'export.nothingToExport'],
  ] as const)('says it for the format: %s, %s', async (format, errorCode, text) => {
    answers({ ...DONE, format, status: 'failed', errorCode });
    await exportCourse('course-1', { format, language: 'en-US' }, t);
    expect(toast.error.mock.calls[0]![0]).toBe(text);
  });

  it.each([
    ['Tides.html', 3, undefined],
    ['Tides.html', 200 * 1024 * 1024, 'export.htmlLarge'],
    ['Tides.zip', 200 * 1024 * 1024, 'export.htmlZipFallback export.htmlZipFallbackDesc'],
  ])('says what an offline page has become: %s, %i bytes', async (name, bytes, description) => {
    answers({ ...DONE, format: 'html', name, bytes });
    await exportCourse('course-1', { format: 'html', language: 'en-US' }, t);
    const [shown] = [...toast.success.mock.calls, ...toast.warning.mock.calls];
    expect(shown![1].description).toBe(description);
  });

  it('says why an export cannot start', async () => {
    runtime.startExport.mockRejectedValue(
      new RuntimeApiError(429, 'ACTIVE_EXPORT_LIMIT', 'internal words'),
    );
    await start();
    expect(toast.error).toHaveBeenCalledWith('export.error.active', { id: 'toast' });
  });

  it('cancels from the message, and then says nothing', async () => {
    runtime.startExport.mockResolvedValue({ resource: { id: 'export-cancelled' } });
    runtime.getExportSnapshot.mockReset().mockResolvedValueOnce({ ...DONE, status: 'exporting' });
    runtime.getExportSnapshot.mockImplementation(async () => {
      toast.loading.mock.calls.at(-1)![1].action.onClick();
      return { ...DONE, status: 'cancelled' };
    });
    await start();
    expect(runtime.cancelExport.mock.calls[0]![0]).toMatchObject({ id: 'export-cancelled' });
    expect(toast.dismiss).toHaveBeenCalledWith('toast');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('downloads nothing when the file was ready before the cancellation arrived', async () => {
    runtime.startExport.mockResolvedValue({ resource: { id: 'export-late' } });
    runtime.getExportSnapshot.mockReset().mockImplementation(async () => {
      if (runtime.getExportSnapshot.mock.calls.length === 1)
        return { ...DONE, status: 'exporting' };
      toast.loading.mock.calls.at(-1)![1].action.onClick();
      return { ...DONE, id: 'export-late' };
    });
    await start();
    expect(runtime.cancelExport).toHaveBeenCalledOnce();
    expect(saveAs).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.dismiss).toHaveBeenCalledWith('toast');
    expect(untold()).toEqual([]);
  });

  it('offers the file of an export an earlier page asked for, until dismissed', async () => {
    localStorage.setItem('openmaic.exports', '["export-1"]');
    answers({ ...DONE, status: 'exporting' }, DONE);
    resumeExports(t);
    resumeExports(t);
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(saveAs).not.toHaveBeenCalled();
    expect(untold()).toEqual(['export-1']);
    expect(toast.success.mock.calls[0]![1].duration).toBe(Infinity);
    const event = new MouseEvent('click', { cancelable: true });
    toast.success.mock.calls[0]![1].action.onClick(event);
    expect(event.defaultPrevented).toBe(true);
    expect(untold()).toEqual(['export-1']);
    toast.success.mock.calls[0]![1].onDismiss();
    expect(saveAs.mock.calls).toEqual([file]);
    expect(untold()).toEqual([]);
  });

  it('forgets an export that is not there any more', async () => {
    localStorage.setItem('openmaic.exports', '["export-1"]');
    runtime.getExportSnapshot
      .mockReset()
      .mockRejectedValue(new RuntimeApiError(404, 'NOT_FOUND', 'internal words'));
    resumeExports(t);
    await vi.waitFor(() => expect(untold()).toEqual([]));
    expect(toast.error).not.toHaveBeenCalled();
  });
});
