// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ saveExport: vi.fn(), cancelExport: vi.fn() }));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en-US' }),
}));
vi.mock('@/lib/export/export-course', () => ({ ...mocks, progressText: () => 'progress' }));

import { VideoExportDialog } from '@/components/stage/video-export-dialog';
import { useCourseExports } from '@/lib/store/course-exports';
import { useStageStore } from '@/lib/store/stage';
import type { ExportSnapshot } from '@/runtime/contract/generated/sdk';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
const onExport = vi.fn();
const job: ExportSnapshot = {
  id: 'export-1',
  seq: 1,
  courseId: 'course-1',
  format: 'video',
  name: 'Tides.mp4',
  status: 'exporting',
  progress: 0,
  createdAt: 1,
};
const show = (state: Partial<ReturnType<typeof useCourseExports.getState>>) =>
  act(async () => {
    useCourseExports.setState(state);
    root.render(createElement(VideoExportDialog, { open: true, onOpenChange: vi.fn(), onExport }));
  });
const text = () => document.body.textContent;
const button = (key: string) =>
  [...document.querySelectorAll('button')].find((node) => node.textContent === key);
const click = (key: string) => act(async () => button(key)!.click());

beforeEach(() => {
  vi.clearAllMocks();
  useStageStore.setState({ stage: { id: 'course-1' } as never });
  useCourseExports.setState({ videoAvailable: true, videoByCourse: new Map(), videos: [] });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it('asks for the video, or for its project, with the chosen settings', async () => {
  await show({});
  await click('720p');
  await click('60');
  await click('export.videoExportMp4');
  await click('export.videoExportProject');
  const settings = { resolution: '720p', fps: 60, quality: 'standard', burnInSubtitles: false };
  expect(onExport.mock.calls).toEqual([
    [{ format: 'video', ...settings }],
    [{ format: 'video-project', ...settings }],
  ]);
});

it('offers neither while the server cannot make videos, but a finished one still', async () => {
  await show({ videoAvailable: false, videos: [{ ...job, status: 'succeeded', expiresAt: 1 }] });
  expect(button('export.videoExportMp4')).toBeUndefined();
  expect(button('export.videoExportProject')).toBeUndefined();
  expect(text()).toContain('export.videoAvailableUntil');
  await click('export.videoDownloadMp4');
  expect(mocks.saveExport).toHaveBeenCalledWith(expect.objectContaining({ id: 'export-1' }));
});

it('does not offer the video of another course', async () => {
  await show({ videos: [{ ...job, status: 'succeeded', courseId: 'course-2' }] });
  expect(text()).not.toContain('Tides.mp4');
});

it('says that the page may be closed once the server has the job, and cancels it', async () => {
  await show({ videoByCourse: new Map([['course-1', { job: null, etaMs: null }]]) });
  expect(button('export.videoExportMp4')!.disabled).toBe(true);
  expect(text()).not.toContain('export.videoKeepsRendering');
  expect(button('common.cancel')).toBeUndefined();

  await show({
    videoByCourse: new Map([
      ['course-1', { job: { ...job, status: 'queued', queuePosition: 2 }, etaMs: null }],
    ]),
  });
  // Enter right after opening must not cancel.
  expect(document.activeElement?.getAttribute('role')).toBe('dialog');
  expect(document.querySelector('[role="status"]')!.textContent).toBe('progress');
  expect(document.querySelector('[role="progressbar"]')).toBeNull();
  expect(text()).toContain('export.videoKeepsRendering');
  await click('common.cancel');
  expect(mocks.cancelExport).toHaveBeenCalledWith('export-1');
});

it('shows how far the video is, and how long it still takes', async () => {
  await show({
    videoByCourse: new Map([['course-1', { job: { ...job, progress: 0.4 }, etaMs: null }]]),
  });
  expect(document.querySelector('[role="progressbar"]')).not.toBeNull();
  expect(document.querySelector('[role="status"]')!.textContent).toBe('export.videoProgress');
  await show({
    videoByCourse: new Map([['course-1', { job: { ...job, progress: 0.5 }, etaMs: 90_000 }]]),
  });
  expect(document.querySelector('[role="status"]')!.textContent).toBe(
    'export.videoProgressWithEta',
  );
});

it('lets another course export and download its own video while the first is running', async () => {
  const running = { job: { ...job, progress: 0.5 }, etaMs: 90_000 };
  await show({
    videoByCourse: new Map([['course-1', running]]),
    videos: [{ ...job, id: 'ready', courseId: 'course-2', status: 'succeeded' }],
  });
  expect(button('common.cancel')).toBeDefined();

  await act(async () => {
    useStageStore.setState({ stage: { id: 'course-2' } as never });
  });
  expect(document.querySelector('[role="status"], [role="progressbar"], .animate-spin')).toBeNull();
  expect(button('common.cancel')).toBeUndefined();
  expect(text()).not.toContain('export.error.active');
  await click('export.videoDownloadMp4');
  expect(mocks.saveExport).toHaveBeenCalledWith(expect.objectContaining({ id: 'ready' }));
  await click('720p');
  await click('export.videoExportMp4');
  await click('export.videoExportProject');
  expect(onExport.mock.calls).toEqual([
    [expect.objectContaining({ format: 'video', resolution: '720p' })],
    [expect.objectContaining({ format: 'video-project', resolution: '720p' })],
  ]);
});
