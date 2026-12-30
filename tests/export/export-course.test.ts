// @vitest-environment jsdom
/** What the page does for an export: save the course, ask for the file, and hand it over. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runtime: {
    startExport: vi.fn(),
    getExportSnapshot: vi.fn(),
    cancelExport: vi.fn(),
    listExports: vi.fn(),
  },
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
import { useCourseExports } from '@/lib/store/course-exports';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

const { runtime, toast, saveAs } = mocks;
const t = (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key);
const DONE = {
  id: 'export-1',
  format: 'course-package',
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
    expect(useCourseExports.getState().busy).toBe(true);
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
    expect(useCourseExports.getState().busy).toBe(false);
  });

  it.each([
    ['fails', () => mocks.flushStageSave.mockRejectedValue(new Error('offline'))],
    ['leaves something unsaved', () => mocks.hasUnsavedCourseEdit.mockReturnValue(true)],
  ])('exports nothing when saving the course %s', async (_, arrange) => {
    arrange();
    await start();
    expect(runtime.startExport).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('export.error.unsaved', { id: 'toast' });
    expect(useCourseExports.getState().busy).toBe(false);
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
    resumeExports(t, { videos: false });
    expect(runtime.getExportSnapshot).toHaveBeenCalledOnce();
  });

  it('offers a native download again after a disconnect and reload', async () => {
    answers(DONE);
    await start();
    expect(saveAs).toHaveBeenCalledOnce();
    resumeExports(t, { videos: false });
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
    resumeExports(t, { videos: false });
    resumeExports(t, { videos: false });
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
    resumeExports(t, { videos: false });
    await vi.waitFor(() => expect(untold()).toEqual([]));
    expect(toast.error).not.toHaveBeenCalled();
  });

  describe('of a video', () => {
    const VIDEO = { ...DONE, format: 'video', name: 'Tides.mp4', courseId: 'course-1' };
    const list = (videoAvailable: boolean, ...exports: object[]) =>
      runtime.listExports.mockReset().mockResolvedValue({ videoAvailable, exports });
    const state = () => useCourseExports.getState();
    beforeEach(() =>
      useCourseExports.setState({ videoByCourse: new Map(), videos: [], videoAvailable: false }),
    );

    it('shows where it is, next to other exports, and keeps it for a second download', async () => {
      const seen: unknown[] = [];
      const stop = useCourseExports.subscribe(({ videoByCourse, busy }) => {
        const video = videoByCourse.get('course-1');
        seen.push(video && { status: video.job?.status, busy });
      });
      answers(
        { ...VIDEO, status: 'queued', queuePosition: 2 },
        { ...VIDEO, status: 'exporting', progress: 0.4 },
        VIDEO,
      );
      await exportCourse('course-1', { format: 'video' }, t);
      stop();
      expect(seen).toEqual([
        { status: undefined, busy: false },
        { status: 'queued', busy: false },
        { status: 'exporting', busy: false },
        // The video is there.
        { status: 'exporting', busy: false },
        undefined,
      ]);
      // The dialog shows this, so a toast would say it twice.
      expect(toast.loading).not.toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalledOnce();
      expect(saveAs.mock.calls).toEqual([['/api/v1/exports/export-1/content', 'Tides.mp4']]);
      expect(state().videos).toEqual([VIDEO]);
    });

    it.each([
      ['video', 'ACTIVE_EXPORT_LIMIT', 'export.error.active'],
      ['video-project', 'EXPORT_QUEUE_FULL', 'export.error.busy'],
    ] as const)(
      'keeps following the original video when another course gets %s refused',
      async (format, code, message) => {
        let finish!: (job: typeof VIDEO) => void;
        const pending = new Promise<typeof VIDEO>((resolve) => {
          finish = resolve;
        });
        runtime.getExportSnapshot
          .mockReset()
          .mockResolvedValueOnce({ ...VIDEO, status: 'exporting', progress: 0.4 })
          .mockReturnValueOnce(pending);
        const original = exportCourse('course-1', { format: 'video' }, t);
        await vi.waitFor(() => expect(runtime.getExportSnapshot).toHaveBeenCalledTimes(2));
        const running = state().videoByCourse.get('course-1');
        expect(running?.job?.progress).toBe(0.4);
        const seen: unknown[] = [];
        const stop = useCourseExports.subscribe(({ videoByCourse }) => {
          seen.push(videoByCourse.get('course-1'));
        });
        runtime.startExport.mockRejectedValueOnce(new RuntimeApiError(429, code, 'internal words'));
        const other = exportCourse('course-2', { format }, t);
        expect(state().videoByCourse.get('course-2')?.job).toBeNull();
        expect(toast.error).not.toHaveBeenCalled();
        await other;
        stop();
        expect(runtime.startExport).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: 'course-2', body: { format } }),
        );
        expect(toast.error).toHaveBeenCalledWith(message, expect.anything());
        expect(state().videoByCourse.has('course-2')).toBe(false);
        expect(seen.every((video) => video === running)).toBe(true);
        expect(state().videoByCourse.get('course-1')).toBe(running);
        finish(VIDEO);
        await original;
        expect(state().videoByCourse.size).toBe(0);
        expect(state().videos).toEqual([VIDEO]);
      },
    );

    it('says how many videos of the slides it lacks', async () => {
      answers({ ...VIDEO, notices: { ...DONE.notices, skippedVideos: 2 } });
      await exportCourse('course-1', { format: 'video' }, t);
      expect(toast.warning.mock.calls[0]![1].description).toBe('export.videoSkippedClips');
    });

    it.each([
      ['video', 'RENDER_UNAVAILABLE', 'export.error.videoUnavailable'],
      ['video-project', 'EXPORT_TOO_LARGE', 'export.error.videoTooLarge'],
      ['video', 'RENDER_FAILED', 'export.exportFailed'],
      ['subtitles-srt', 'EXPORT_EMPTY', 'export.subtitlesEmpty'],
    ] as const)('says why there is no %s: %s', async (format, errorCode, text) => {
      answers({ ...VIDEO, format, status: 'failed', errorCode });
      await exportCourse('course-1', { format }, t);
      expect(toast.error.mock.calls[0]![0]).toBe(text);
      expect(state().videoByCourse.size).toBe(0);
      expect(state().busy).toBe(false);
    });

    it('goes on with one that was asked for in another browser, and only with a video', async () => {
      const other = { ...DONE, id: 'export-2', format: 'pptx', status: 'exporting' };
      list(true, other, { ...VIDEO, status: 'exporting' }, { ...VIDEO, id: 'export-3' });
      answers({ ...VIDEO, status: 'exporting' }, VIDEO);
      resumeExports(t, { videos: true });
      await vi.waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(toast.success.mock.calls[0]![0]).toBe('export.ready');
      expect(saveAs).not.toHaveBeenCalled();
      expect(runtime.getExportSnapshot.mock.calls.every(([{ id }]) => id === 'export-1')).toBe(
        true,
      );
      expect(state().videoAvailable).toBe(true);
      expect(state().videos.map(({ id }) => id)).toEqual(['export-1', 'export-3']);
    });
  });
});
