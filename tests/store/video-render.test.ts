import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  buildZip: vi.fn(),
  saveAs: vi.fn(),
  loading: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock('@/lib/video-export-app/build-export-zip', () => ({ buildExportZip: mocks.buildZip }));
vi.mock('file-saver', () => ({ saveAs: mocks.saveAs }));
vi.mock('sonner', () => ({ toast: mocks }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ error: vi.fn(), warn: vi.fn() }) }));

import { useStageStore } from '@/lib/store/stage';
import { useVideoRenderStore } from '@/lib/store/video-render';
import { NoScenesError } from '@/lib/video-export-app/export-options';
import {
  CONTENT_URL,
  createRendersApi,
  refusal,
  RENDER_ID,
  renderJob,
} from '../video-export/_renders-api';

const t = (key: string, options?: Record<string, unknown>) =>
  key === 'hostErrors:NO_CREDIT' ? 'Add credit to export.' : String(options?.defaultValue ?? key);
const store = () => useVideoRenderStore.getState();
const api = createRendersApi();
const TOAST = { id: 'render-toast' };

/** Start an export and go on until it is polled. */
async function startAndFollow() {
  const pending = store().startRender(t, 'en-US');
  await vi.waitFor(() => expect(api.count('complete')).toBe(1));
  await vi.advanceTimersByTimeAsync(0);
  return pending;
}
/** Start an export and let every pause of it pass. */
async function start() {
  let ended = false;
  const pending = store()
    .startRender(t, 'en-US')
    .finally(() => (ended = true));
  while (!ended) await vi.advanceTimersByTimeAsync(3000);
  await pending;
}

describe('the export of the open course as MP4', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    store().reset();
    useStageStore.setState({ stage: { id: 'stage-a', name: 'Example' } as never });
    mocks.loading.mockReturnValue('render-toast');
    mocks.buildZip.mockReset().mockResolvedValue({
      zipBlob: new Blob(['zip fixture']),
      stageName: 'Example',
      skippedVideoCount: 0,
      missingCount: 0,
      errorCount: 0,
    });
    api.reset();
    api.install();
  });

  afterEach(() => {
    store().cancel();
    store().reset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('registers the archive, sends it in parts and downloads the video by its address', async () => {
    await start();
    expect(api.bodies('register')).toEqual([
      { courseId: 'stage-a', name: 'Example.mp4', bytes: 11, fps: 30, quality: 'standard' },
    ]);
    expect(api.bodies('part')).toEqual(['zip ', 'fixt', 'ure']);
    expect(api.count('cancel')).toBe(0);
    // The browser fetches the file itself; the page never holds it.
    expect(mocks.saveAs).toHaveBeenCalledExactlyOnceWith(CONTENT_URL, 'Course.mp4');
    expect(mocks.success).toHaveBeenCalledWith('export.videoMp4Success', TOAST);
    expect(store()).toMatchObject({
      status: 'succeeded',
      error: null,
      jobId: null,
      ready: { id: RENDER_ID },
    });
  });

  it.each([
    [429, 'RENDER_QUEUE_FULL', 'export.videoQueueFull'],
    [429, 'ACTIVE_RENDER_LIMIT', 'export.videoRenderInProgress'],
    [413, 'INVALID_SIZE', 'export.videoTooLarge'],
    [413, 'HTTP_ERROR', 'export.videoTooLarge'],
    [429, 'FUTURE_LIMIT', 'export.videoFailed'],
    [500, 'INTERNAL_ERROR', 'export.videoFailed'],
  ])('tells a refusal %i %s by its code, never by its message', async (status, code, key) => {
    api.answers.register = () => refusal(status, code, 'at https://internal.example/render');
    await start();
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(key, TOAST);
    expect(store().status).toBe('failed');
    expect(mocks.saveAs).not.toHaveBeenCalled();
    expect(api.count('register')).toBe(1);
    expect(api.count('cancel')).toBe(0);
  });

  it.each([
    ['no render service', () => refusal(501, 'RENDER_UNAVAILABLE')],
    ['no connection', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('hands over the project ZIP with %s', async (_name, answer) => {
    api.answers.register = answer;
    await start();
    expect(mocks.saveAs).toHaveBeenCalledWith(expect.any(Blob), 'Example-video.zip');
    expect(store()).toMatchObject({ status: 'idle', error: null });
    expect(mocks.info).toHaveBeenCalledWith('export.videoServiceUnavailable', TOAST);
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('keeps the diagnosis of a failed compile out of the toast', async () => {
    mocks.buildZip.mockRejectedValueOnce(new Error('Unable to read narration audio'));
    await start();
    expect(store().error).toBe('Unable to read narration audio');
    expect(mocks.error).toHaveBeenCalledWith('export.videoFailed', TOAST);
    expect(api.calls).toEqual([]);
  });

  it('says when there is nothing to export', async () => {
    mocks.buildZip.mockRejectedValueOnce(new NoScenesError('No scenes to export'));
    await start();
    expect(mocks.error).toHaveBeenCalledWith('export.videoNoScenes', TOAST);
    expect(api.calls).toEqual([]);
  });

  it('gives up the place in the queue of an upload that cannot go on', async () => {
    api.answers.part = () => refusal(500, 'INTERNAL_ERROR');
    await start();
    expect(api.count('cancel')).toBe(1);
    expect(store()).toMatchObject({ status: 'failed', jobId: null });
  });

  it('sends a part again whose answer was lost', async () => {
    api.answers.part = () => {
      delete api.answers.part;
      throw new TypeError('Failed to fetch');
    };
    await start();
    expect(api.bodies('part')).toEqual(['zip ', 'zip ', 'fixt', 'ure']);
    expect(store().status).toBe('succeeded');
  });

  it('goes on following a queued job while the server is away', async () => {
    api.setJob({ status: 'rendering', progress: 0.5 });
    const pending = startAndFollow();
    await vi.waitFor(() => expect(store().percent).toBe(50));
    api.answers.snapshot = () => Promise.reject(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(store().status).toBe('rendering');
    delete api.answers.snapshot;
    api.setJob({});
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
    expect(store().status).toBe('succeeded');
    expect(api.count('cancel')).toBe(0);
  });

  it('says that a render failed, with its code for the diagnosis', async () => {
    api.setJob({ status: 'failed', errorCode: 'RENDER_LOST' });
    await start();
    expect(mocks.error).toHaveBeenCalledWith('export.videoFailed', TOAST);
    expect(store()).toMatchObject({ status: 'failed', error: 'RENDER_LOST', jobId: null });
    expect(mocks.saveAs).not.toHaveBeenCalled();
  });

  it('shows the place in the queue, then the progress, and ignores a second start', async () => {
    api.setJob({ status: 'queued', queuePosition: 2, progress: 0 });
    const pending = startAndFollow();
    await vi.waitFor(() => expect(store().status).toBe('queued'));
    expect(store()).toMatchObject({ queuePosition: 2, percent: 0, etaMs: null });
    expect(mocks.loading).toHaveBeenCalledWith('export.videoUploading', TOAST);
    expect(mocks.loading).toHaveBeenLastCalledWith('export.videoQueuePosition', TOAST);
    await store().startRender(t, 'en-US');
    expect(api.count('register')).toBe(1);

    api.setJob({ status: 'rendering', progress: 0.1 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(store()).toMatchObject({ status: 'rendering', percent: 10, queuePosition: null });
    expect(mocks.loading).toHaveBeenLastCalledWith('export.videoRendering', TOAST);
    api.setJob({});
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
  });

  it('cancels a job, and says nothing when another tab did', async () => {
    api.setJob({ status: 'rendering', progress: 0.1 });
    const pending = startAndFollow();
    await vi.waitFor(() => expect(store().status).toBe('rendering'));
    store().cancel();
    await pending;
    expect(api.count('cancel')).toBe(1);
    expect(store()).toMatchObject({ status: 'idle', jobId: null });

    api.setJob({ status: 'cancelled' });
    await start();
    expect(store()).toMatchObject({ status: 'idle', jobId: null });
    expect(api.count('cancel')).toBe(1);
    expect(mocks.dismiss).toHaveBeenCalledTimes(2);
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('shows the host sentence before uploading and allows a fresh attempt', async () => {
    api.answers.register = () => refusal(402, 'NO_CREDIT', 'Technical details');
    await start();
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith('Add credit to export.', TOAST);
    expect(api.count('part')).toBe(0);
    expect(store().status).toBe('failed');
    delete api.answers.register;
    await start();
    expect(store()).toMatchObject({ status: 'succeeded', error: null });
  });

  describe('when a page opens again', () => {
    /** The page has nothing of its own: the archive went up before the reload. */
    beforeEach(() => {
      api.answers.snapshot = () => Response.json(renderJob());
    });

    it('follows the job, then offers the video without downloading it', async () => {
      store().adopt([renderJob({ status: 'rendering', progress: 0.4 })], t);
      expect(store()).toMatchObject({ status: 'rendering', percent: 40, jobId: RENDER_ID });
      await vi.waitFor(() => expect(store().status).toBe('succeeded'));
      expect(store().ready).toMatchObject({ id: RENDER_ID });
      expect(mocks.saveAs).not.toHaveBeenCalled();
      const [, options] = mocks.success.mock.calls[0]!;
      options.action.onClick();
      expect(mocks.saveAs).toHaveBeenCalledWith(CONTENT_URL, 'Course.mp4');
    });

    it('offers the last video of the open course only', () => {
      store().adopt([renderJob({ id: 'other', courseId: 'stage-b' }), renderJob()], t);
      expect(store()).toMatchObject({ status: 'idle', ready: { id: RENDER_ID } });
      store().adopt([renderJob({ courseId: 'stage-b' })], t);
      expect(store().ready).toBeNull();
    });

    it('leaves an upload of another page and its own job alone', async () => {
      store().adopt([renderJob({ status: 'uploading', progress: 0 })], t);
      expect(store().status).toBe('idle');
      const following = renderJob({ status: 'rendering', progress: 0.4 });
      api.answers.snapshot = () => Response.json(following);
      store().adopt([following], t);
      store().adopt([following], t);
      await vi.advanceTimersByTimeAsync(0);
      expect(api.count('snapshot')).toBe(1);
    });
  });
});
