// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PPTVideoElement } from '@openmaic/dsl';
import { PlaybackVideoContent } from '@/components/slide-renderer/Editor/RendererScreenCanvas';
import { useCanvasStore } from '@/lib/store/canvas';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('motion/react')>()),
  useAnimate: () => animation,
}));
const animation = [{ current: null }, vi.fn()];

describe('PlaybackVideoContent', () => {
  let root: Root;
  let video: HTMLVideoElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => {
      root.render(
        createElement(PlaybackVideoContent, {
          element: { id: 'clip', type: 'video', src: 'clip.mp4' } as PPTVideoElement,
          media: undefined,
          sceneId: 'scene',
          slideId: 'slide',
        }),
      );
    });
    video = container.querySelector('video')!;
    video.play = vi.fn().mockResolvedValue(undefined);
    video.pause = vi.fn();
  });

  afterEach(() => {
    act(() => root.unmount());
    useCanvasStore.getState().pauseVideo();
    vi.unstubAllGlobals();
  });

  it('keeps the same position across pause and resume until the clip ends', () => {
    act(() => useCanvasStore.getState().playVideo('clip'));
    video.currentTime = 12;
    act(() => useCanvasStore.getState().pauseVideo());
    expect(video.pause).toHaveBeenCalledOnce();
    act(() => useCanvasStore.getState().playVideo('clip'));
    expect(video.play).toHaveBeenCalledTimes(2);
    expect(video.currentTime).toBe(12);
    act(() => {
      video.dispatchEvent(new Event('ended'));
    });
    expect(useCanvasStore.getState().playingVideoElementId).toBe('');
  });

  it('releases the cue when autoplay is denied', async () => {
    vi.mocked(video.play).mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    await act(async () => useCanvasStore.getState().playVideo('clip'));
    expect(useCanvasStore.getState().playingVideoElementId).toBe('');
  });
});
