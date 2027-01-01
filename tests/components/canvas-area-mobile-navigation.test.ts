// @vitest-environment jsdom

import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/workbench/panel-context', () => ({ useInWorkbenchPanel: () => false }));
vi.mock('@/components/stage/scene-renderer', () => ({
  SceneRenderer: () =>
    createElement('div', { 'data-audio-element': '' }, createElement('button', { id: 'speaker' })),
}));
vi.mock('@/lib/contexts/scene-context', () => ({
  SceneProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/whiteboard', () => ({ Whiteboard: () => null }));
vi.mock('@/components/canvas/canvas-toolbar', () => ({ CanvasToolbar: () => null }));
vi.mock('@/components/canvas/slide-element-pick-overlay', () => ({
  SlideElementPickOverlay: () => null,
}));

import type { Scene } from '@/lib/types/stage';

import { CanvasArea } from '@/components/canvas/canvas-area';

describe('Phone control recovery', () => {
  it.each(['waiting', 'failed', 'interrupted', 'video', 'code'] as const)(
    'recovers Back after controls auto-hide in the %s state',
    (phase) => {
      vi.useFakeTimers();
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      const back = vi.fn();
      const playPause = vi.fn();
      const revealControlsRef = { current: null as (() => void) | null };
      const videoScene: Scene = {
        id: 'video',
        stageId: 'course',
        type: 'slide',
        title: 'Video lesson',
        order: 0,
        createdAt: 0,
        updatedAt: 0,
        content: {
          type: 'slide',
          canvas: {
            id: 'video-canvas',
            viewportSize: 1000,
            viewportRatio: 0.5625,
            theme: {
              backgroundColor: '#fff',
              themeColors: [],
              fontColor: '#000',
              fontName: 'Arial',
            },
            elements: [
              {
                id: 'video',
                type: 'video',
                src: '/video.mp4',
                autoplay: false,
                left: 0,
                top: 0,
                width: 1000,
                height: 562.5,
                rotate: 0,
              },
            ],
          },
        },
      };
      if (phase === 'code') {
        videoScene.content.canvas.elements = [
          {
            id: 'code',
            type: 'code',
            left: 0,
            top: 0,
            width: 1000,
            height: 562.5,
            rotate: 0,
            language: 'typescript',
            lines: [{ id: 'line', content: 'const value = 1;' }],
          },
        ];
      }
      const hasScene = phase === 'video' || phase === 'code';
      try {
        act(() => {
          root.render(
            createElement(CanvasArea, {
              mobile: true,
              revealControlsRef,
              currentScene: hasScene ? videoScene : null,
              currentSceneIndex: 0,
              scenesCount: 0,
              mode: 'playback',
              engineState: 'idle',
              whiteboardOpen: false,
              isPendingScene: !hasScene,
              isGenerationFailed: phase === 'failed',
              isGenerationInterrupted: phase === 'interrupted',
              mobileCourseName: 'A course being built',
              onMobileBack: back,
              onPlayPause: playPause,
              onPrevSlide: vi.fn(),
              onNextSlide: vi.fn(),
              onWhiteboardClose: vi.fn(),
            }),
          );
        });
        act(() => vi.advanceTimersByTime(2100));
        const chrome = host.querySelector('.mobile-canvas-chrome')!;
        expect(chrome.getAttribute('data-visible')).toBe('false');
        expect(host.querySelector('.mobile-canvas-menu')).toBeNull();
        act(() => revealControlsRef.current!());
        expect(chrome.getAttribute('data-visible')).toBe('true');
        expect(playPause).not.toHaveBeenCalled();
        act(() => host.querySelector<HTMLButtonElement>('.mobile-canvas-header button')!.click());
        expect(back).toHaveBeenCalledOnce();
        expect(playPause).not.toHaveBeenCalled();
      } finally {
        act(() => root.unmount());
        host.remove();
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );
});

describe('A click on the page', () => {
  function mount(props: { mobile?: boolean; engineState?: 'idle' | 'playing' | 'paused' } = {}) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onPlayPause = vi.fn();
    const render = (next: Record<string, unknown> = {}) =>
      act(() =>
        root.render(
          createElement(CanvasArea, {
            currentScene: {
              id: 's',
              type: 'slide',
              title: 'Page',
              content: { type: 'slide' },
            } as Scene,
            currentSceneIndex: 0,
            scenesCount: 1,
            mode: 'playback',
            engineState: 'paused',
            whiteboardOpen: false,
            onPlayPause,
            onPrevSlide: vi.fn(),
            onNextSlide: vi.fn(),
            onWhiteboardClose: vi.fn(),
            ...props,
            ...next,
          }),
        ),
      );
    render();
    const speaker = host.querySelector<HTMLButtonElement>('#speaker')!;
    const flash = () => host.querySelector('[data-testid="playback-flash"]');
    const chrome = () => host.querySelector('.mobile-canvas-chrome')?.getAttribute('data-visible');
    return {
      host,
      onPlayPause,
      render,
      flash,
      chrome,
      speaker,
      clickPage: () => act(() => speaker.parentElement!.parentElement!.click()),
      unmount: () => {
        act(() => root.unmount());
        host.remove();
      },
    };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([false, true])('plays and pauses, but its speaker does not (phone: %s)', (mobile) => {
    const page = mount({ mobile, engineState: 'playing' });
    act(() => page.speaker.click());
    expect(page.onPlayPause).not.toHaveBeenCalled();
    expect(page.flash()).toBeNull();
    // Next to the speaker, a click still plays and pauses the page.
    page.clickPage();
    expect(page.onPlayPause).toHaveBeenCalledOnce();
    page.unmount();
  });

  it('flashes what it did, and only then', () => {
    const page = mount({ engineState: 'idle' });
    // Playback that starts or stops by itself shows nothing over the page.
    page.render({ engineState: 'playing' });
    page.render({ engineState: 'paused' });
    expect(page.flash()).toBeNull();
    page.clickPage();
    expect(page.flash()!.querySelector('.lucide-play')).not.toBeNull();
    expect(page.flash()!.classList.contains('pointer-events-none')).toBe(true);
    page.render({ engineState: 'playing' });
    page.clickPage();
    expect(page.flash()!.querySelector('.lucide-pause')).not.toBeNull();
    page.unmount();
  });

  it('shows the phone controls for a moment, also when it starts playback', () => {
    vi.useFakeTimers();
    const page = mount({ mobile: true });
    act(() => vi.advanceTimersByTime(2100));
    expect(page.chrome()).toBe('false');
    page.clickPage();
    page.render({ engineState: 'playing' });
    expect(page.chrome()).toBe('true');
    act(() => vi.advanceTimersByTime(2100));
    expect(page.chrome()).toBe('false');
    // Playback that starts by itself keeps the page clear.
    page.render({ engineState: 'paused' });
    expect(page.chrome()).toBe('true');
    page.render({ engineState: 'playing' });
    expect(page.chrome()).toBe('false');
    page.unmount();
  });

  it('only shows and hides the phone controls during a live discussion', () => {
    vi.useFakeTimers();
    const page = mount({ mobile: true });
    page.render({ isLiveSession: true });
    act(() => vi.advanceTimersByTime(2100));
    page.clickPage();
    expect(page.chrome()).toBe('true');
    page.clickPage();
    expect(page.chrome()).toBe('false');
    expect(page.onPlayPause).not.toHaveBeenCalled();
    expect(page.flash()).toBeNull();
    page.unmount();
  });
});
