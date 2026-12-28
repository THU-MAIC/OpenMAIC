// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PPTImageElement, PPTVideoElement } from '@openmaic/dsl';
import {
  PlaybackImageContent,
  PlaybackVideoContent,
} from '@/components/slide-renderer/Editor/RendererScreenCanvas';
import { useCanvasStore } from '@/lib/store/canvas';
import type { MediaTask } from '@/lib/store/media-generation';

const layout = vi.hoisted(() => ({ mobile: true }));
const retryMediaTask = vi.hoisted(() => vi.fn());

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/adaptive/adaptive-provider', () => ({ useMobileLayout: () => layout.mobile }));
vi.mock('@/lib/media/media-orchestrator', () => ({ retryMediaTask }));

describe('failed media card', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    layout.mobile = true;
    useCanvasStore.setState({ canvasScale: 0.4 });
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    useCanvasStore.setState({ canvasScale: 1 });
    retryMediaTask.mockClear();
    vi.unstubAllGlobals();
  });

  function render(
    type: 'image' | 'video',
    width: number,
    height: number,
    errorCode = 'ASSET_QUOTA_EXCEEDED',
  ) {
    const props = {
      media: {
        ref: 'gen_1',
        task: { errorCode } as MediaTask,
        resolution: { kind: 'failed' as const, retryable: errorCode !== 'CONTENT_SENSITIVE' },
      },
      sceneId: 'scene',
      slideId: 'slide',
    };
    const size = { id: 'media', width, height };
    act(() =>
      root.render(
        type === 'image'
          ? createElement(PlaybackImageContent, {
              ...props,
              element: { ...size, type } as PPTImageElement,
              defaultContent: null,
            })
          : createElement(PlaybackVideoContent, {
              ...props,
              element: { ...size, type } as PPTVideoElement,
            }),
      ),
    );
    return {
      content: container.querySelector<HTMLElement>('[style*="scale("]'),
      notice: [...container.querySelectorAll('span')].find((el) => !el.closest('button'))!,
      retry: container.querySelector('button'),
    };
  }

  it.each(['image', 'video'] as const)(
    'lays out a failed %s in screen pixels on a phone',
    (type) => {
      const { content, notice, retry } = render(type, 500, 300);
      expect(content?.style.transform).toBe('scale(2.5)');
      expect(content?.style.width).toBe('200px');
      expect(content?.style.height).toBe('120px');
      expect(retry?.style.height).toBe('40px');
      expect(notice.className).not.toContain('sr-only');
      act(() => retry!.click());
      expect(retryMediaTask).toHaveBeenCalledWith('gen_1', {
        elementId: 'media',
        sceneId: 'scene',
        slideId: 'slide',
      });
    },
  );

  it('keeps Retry within a small frame and gives up the visible notice', () => {
    const { notice, retry } = render('image', 60, 50);
    expect(retry?.style.height).toBe('20px');
    expect(notice.className).toBe('sr-only');
  });

  it('keeps an icon in a small frame that has no Retry', () => {
    const { notice, retry } = render('image', 60, 50, 'CONTENT_SENSITIVE');
    expect(retry).toBeNull();
    expect(notice.className).toBe('sr-only');
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('leaves the desktop card at the size of the slide', () => {
    layout.mobile = false;
    const { content, notice, retry } = render('image', 60, 50);
    expect(content).toBeNull();
    expect(notice.className).toBe('');
    expect(retry?.className).toContain('text-[10px]');
  });
});
