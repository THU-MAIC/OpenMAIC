'use client';

/**
 * `useRenderVideo` — thin React facade over the global {@link useVideoRenderStore}.
 *
 * The render lifecycle (build ZIP → upload → follow → download) and the selected
 * options both live in the store, so they survive the export menu unmounting
 * (scene switches, menu close) and can be observed from anywhere — e.g. the
 * persistent ring on the export button. This hook just binds `t` and re-exports
 * the reactive slice the menu needs.
 */
import { useCallback, useEffect } from 'react';
import { createRuntimeClient } from '@/runtime/contract/generated/sdk';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useVideoRenderStore } from '@/lib/store/video-render';

/** Read whether videos can be rendered, and show the owner's exports the server has. */
function useRefreshRenders() {
  const { t } = useI18n();
  const adopt = useVideoRenderStore((s) => s.adopt);
  return useCallback(
    async (signal?: AbortSignal) => {
      const list = await createRuntimeClient({ baseUrl: '/api' }).listRenders({}, { signal });
      if (!signal?.aborted) adopt(list.renders, t);
      return list;
    },
    [adopt, t],
  );
}

/** Goes on with the owner's export when a course opens, such as after a reload. */
export function useResumeRender(courseId: string | undefined): void {
  const refresh = useRefreshRenders();
  useEffect(() => {
    if (!courseId) return;
    const controller = new AbortController();
    // Opening the export dialog reads it again.
    refresh(controller.signal).catch(() => undefined);
    return () => controller.abort();
  }, [courseId, refresh]);
}

export function useRenderVideo() {
  const { t, locale } = useI18n();
  const status = useVideoRenderStore((s) => s.status);
  const percent = useVideoRenderStore((s) => s.percent);
  const etaMs = useVideoRenderStore((s) => s.etaMs);
  const queuePosition = useVideoRenderStore((s) => s.queuePosition);
  const options = useVideoRenderStore((s) => s.options);
  const jobId = useVideoRenderStore((s) => s.jobId);
  const ready = useVideoRenderStore((s) => s.ready);
  const cancel = useVideoRenderStore((s) => s.cancel);
  const setOptions = useVideoRenderStore((s) => s.setOptions);
  const startRender = useVideoRenderStore((s) => s.startRender);

  const refresh = useRefreshRenders();
  const renderVideo = useCallback(() => startRender(t, locale), [startRender, t, locale]);

  return {
    rendering:
      status === 'compiling' ||
      status === 'uploading' ||
      status === 'queued' ||
      status === 'rendering',
    status,
    percent,
    etaMs,
    queuePosition,
    options,
    setOptions,
    renderVideo,
    refresh,
    ready,
    cancel: jobId ? cancel : undefined,
  };
}
