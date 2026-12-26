// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  download: vi.fn(),
  cancel: vi.fn(),
  render: vi.fn(),
  zip: vi.fn(),
  subtitles: vi.fn(),
  renderVideoOverride: null as null | Record<string, unknown>,
}));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en-US' }),
}));
vi.mock('@/lib/video-export-app/use-render-video', () => ({
  useRenderVideo: () => ({
    rendering: false,
    status: 'idle',
    percent: 0,
    etaMs: null,
    queuePosition: null,
    options: { resolution: '1080p', fps: 30, quality: 'standard', burnInSubtitles: false },
    setOptions: vi.fn(),
    renderVideo: mocks.render,
    refresh: mocks.refresh,
    ready: null,
    ...mocks.renderVideoOverride,
  }),
}));
vi.mock('@/lib/store/video-render', () => ({ downloadRender: mocks.download }));
vi.mock('@/lib/video-export-app/use-export-video', () => ({
  useExportVideo: () => ({ exporting: false, exportVideo: mocks.zip }),
}));
vi.mock('@/lib/video-export-app/use-download-subtitles', () => ({
  useDownloadSubtitles: () => ({ downloading: false, downloadSubtitles: mocks.subtitles }),
}));
import { useStageStore } from '@/lib/store/stage';
import { VideoExportDialog } from '@/components/stage/video-export-dialog';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
const onOpenChange = vi.fn();
async function show(open: boolean) {
  await act(async () => root.render(createElement(VideoExportDialog, { open, onOpenChange })));
}
function button(key: string) {
  const found = [...document.querySelectorAll('button')].find((node) => node.textContent === key);
  expect(found, key).toBeDefined();
  return found!;
}
async function click(key: string) {
  await act(async () => button(key).click());
}
const response = (accepting: boolean, available = true) => ({ available, accepting });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.renderVideoOverride = null;
  useStageStore.setState({ stage: { id: 'course-1' } as never });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('video export queue preflight', () => {
  it('blocks MP4 while busy, leaves other exports usable, and recovers on manual recheck', async () => {
    mocks.refresh.mockResolvedValueOnce(response(false)).mockResolvedValueOnce(response(true));
    await show(true);
    expect(button('export.videoRenderMp4').disabled).toBe(true);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('export.videoQueueBusy');
    await click('export.videoDownloadZip');
    await click('export.videoDownloadSubtitles');
    expect(mocks.zip).toHaveBeenCalledWith('1080p', false);
    expect(mocks.subtitles).toHaveBeenCalledWith('srt');
    await click('export.videoRenderMp4');
    expect(mocks.render).not.toHaveBeenCalled();
    await click('export.videoRecheckQueue');
    expect(button('export.videoRenderMp4').disabled).toBe(false);
    expect(document.querySelector('[role="status"]')).toBeNull();
    await click('export.videoRenderMp4');
    expect(mocks.render).toHaveBeenCalledOnce();
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it('disables duplicate checks and MP4 while a recheck is pending', async () => {
    let resolve!: (value: ReturnType<typeof response>) => void;
    mocks.refresh.mockResolvedValueOnce(response(false)).mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
    await show(true);
    await click('export.videoRecheckQueue');
    expect(button('export.videoCheckingQueue').disabled).toBe(true);
    expect(button('export.videoRenderMp4').disabled).toBe(true);
    await click('export.videoCheckingQueue');
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    await act(async () => resolve(response(true)));
    expect(button('export.videoRenderMp4').disabled).toBe(false);
  });

  it('ignores a late response from an earlier opening', async () => {
    let resolve!: (value: ReturnType<typeof response>) => void;
    mocks.refresh
      .mockReturnValueOnce(
        new Promise((r) => {
          resolve = r;
        }),
      )
      .mockResolvedValueOnce(response(false));
    await show(true);
    await show(false);
    await show(true);
    await act(async () => resolve(response(true)));
    expect(button('export.videoRenderMp4').disabled).toBe(true);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(mocks.refresh.mock.calls[0][0].aborted).toBe(true);
  });

  it('preserves the ZIP-only UI when the service is disabled', async () => {
    mocks.refresh.mockResolvedValue(response(false, false));
    await show(true);
    expect(document.body.textContent).not.toContain('export.videoRenderMp4');
    expect(document.body.textContent).toContain('export.videoServiceHint');
    expect(button('export.videoDownloadZip').disabled).toBe(false);
  });
});

describe('video export queued state display', () => {
  function queuedOverride(queuePosition: number | null) {
    return { rendering: true, status: 'queued', queuePosition, cancel: mocks.cancel };
  }

  afterEach(() => {
    mocks.renderVideoOverride = null;
  });

  it('shows queue position text and no progress bar when queued with known position', async () => {
    mocks.renderVideoOverride = queuedOverride(2);
    mocks.refresh.mockResolvedValue(response(true));
    await show(true);
    expect(document.body.textContent).toContain('export.videoQueuePosition');
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
  });

  it('shows generic queued text when position is unknown', async () => {
    mocks.renderVideoOverride = queuedOverride(null);
    mocks.refresh.mockResolvedValue(response(true));
    await show(true);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('export.videoQueued');
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
  });

  it('says that the page may be closed, and cancels', async () => {
    mocks.renderVideoOverride = queuedOverride(0);
    mocks.refresh.mockResolvedValue(response(true));
    await show(true);
    // Enter right after opening must not cancel.
    expect(document.activeElement?.getAttribute('role')).toBe('dialog');
    expect(document.body.textContent).toContain('export.videoKeepsRendering');
    await click('common.cancel');
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });

  it('offers no cancel, nor promises anything, before the server has the job', async () => {
    mocks.renderVideoOverride = { rendering: true, status: 'compiling' };
    mocks.refresh.mockResolvedValue(response(true));
    await show(true);
    expect(document.body.textContent).toContain('export.videoCompiling');
    expect(document.body.textContent).not.toContain('export.videoKeepsRendering');
    expect(document.body.textContent).not.toContain('common.cancel');
  });
});

describe('a finished video', () => {
  const ready = { id: 'render-1', courseId: 'course-1', name: 'Tides.mp4', expiresAt: 1 };

  it('can be downloaded while the server keeps it, whatever the service says now', async () => {
    mocks.renderVideoOverride = { ready };
    mocks.refresh.mockResolvedValue(response(false, false));
    await show(true);
    expect(document.body.textContent).toContain('Tides.mp4');
    expect(document.body.textContent).toContain('export.videoAvailableUntil');
    await click('export.videoDownloadMp4');
    expect(mocks.download).toHaveBeenCalledWith(ready);
  });

  it('is not shown in another course', async () => {
    mocks.renderVideoOverride = { ready: { ...ready, courseId: 'course-2' } };
    mocks.refresh.mockResolvedValue(response(true));
    await show(true);
    expect(document.body.textContent).not.toContain('Tides.mp4');
  });
});
