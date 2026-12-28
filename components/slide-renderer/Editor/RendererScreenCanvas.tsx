'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { useMobileLayout } from '@/lib/adaptive/adaptive-provider';
import { useAnimate } from 'motion/react';
import { SlideCanvas, SlideRendererProvider, type SlideEffects } from '@openmaic/renderer';
import type { PPTElementLink, PPTImageElement, PPTVideoElement } from '@openmaic/dsl';
import { Film, ImageOff, Paintbrush, RotateCcw, ShieldAlert, VideoOff } from 'lucide-react';
import { useCanvasStore } from '@/lib/store';
import { useSceneData, useSceneSelector } from '@/lib/contexts/scene-context';
import type { SlideContent } from '@/lib/types/stage';
import { useResolvedSlideMedia, type ResolvedSlideMediaEntry } from '../use-resolved-slide';
import { retryMediaTask } from '@/lib/media/media-orchestrator';
import { useI18n } from '@/lib/hooks/use-i18n';
import { createLogger } from '@/lib/logger';
import { cn } from '@/lib/utils';
import { mediaFailureNotice } from '@/lib/media/media-failure';
import { mediaResolutionCanRetry, type MediaResolution } from '@/lib/media/resolve-media-ref';
import { SCREEN_ELEMENT_ID_PREFIX } from '../element-dom';

const log = createLogger('RendererScreenCanvas');

const PHONE_RETRY_HEIGHT = 40;
const PHONE_NOTICE_LINE_HEIGHT = 16;
const PHONE_NOTICE_MIN_WIDTH = 96;

/**
 * The card in place of a failed image or video. The page stays light in dark
 * mode, so the card does too.
 */
function FailedMediaCard({
  element,
  notice,
  retryLabel,
  onRetry,
  className,
}: {
  readonly element: PPTImageElement | PPTVideoElement;
  readonly notice: string | undefined;
  readonly retryLabel: string;
  readonly onRetry: (() => void) | undefined;
  readonly className?: string;
}) {
  const mobile = useMobileLayout();
  const scale = useCanvasStore.use.canvasScale() || 1;
  const retryProps = {
    onClick: (event: MouseEvent) => {
      event.stopPropagation();
      onRetry?.();
    },
    onPointerDown: (event: PointerEvent) => event.stopPropagation(),
  };

  if (mobile) {
    // The slide is scaled down to about a third on a phone. Undo that for the
    // content and lay it out in the screen pixels of the media frame: Retry
    // first, then as many whole lines of the notice as the rest has room for.
    const width = element.width * scale;
    const height = element.height * scale;
    const retryHeight = Math.min(PHONE_RETRY_HEIGHT, height);
    const noticeHeight = height - 8 - (onRetry ? retryHeight + 4 : 0);
    const noticeLines =
      width < PHONE_NOTICE_MIN_WIDTH
        ? 0
        : Math.max(0, Math.floor(noticeHeight / PHONE_NOTICE_LINE_HEIGHT));
    return (
      <div
        className={cn('relative h-full w-full overflow-hidden bg-red-50', className)}
        data-media-state="failed"
      >
        <div
          className="absolute left-0 top-0 flex origin-top-left flex-col items-center justify-center gap-1"
          style={{ width, height, transform: `scale(${1 / scale})` }}
        >
          {notice && noticeLines === 0 && onRetry ? (
            <span className="sr-only">{notice}</span>
          ) : notice ? (
            <div className="flex max-w-full items-center gap-1 px-2 text-xs font-medium text-amber-700">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span
                className={noticeLines > 0 ? 'line-clamp-1 break-words' : 'sr-only'}
                style={{ WebkitLineClamp: noticeLines || undefined }}
              >
                {notice}
              </span>
            </div>
          ) : null}
          {onRetry ? (
            // A label too wide for the frame wraps out of the one visible row,
            // which leaves the icon.
            <button
              {...retryProps}
              className="flex max-w-full shrink-0 flex-wrap content-start justify-center gap-x-1 overflow-hidden rounded bg-red-100 px-[min(0.75rem,10%)] text-xs font-medium text-red-700"
              style={{ height: retryHeight }}
            >
              <RotateCcw className="h-full w-3.5 shrink-0" />
              <span className="flex h-full items-center whitespace-nowrap">{retryLabel}</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex h-full w-full flex-col items-center justify-center gap-1.5 bg-red-50',
        className,
      )}
      data-media-state="failed"
    >
      {notice ? (
        <div className="flex items-center gap-1 px-2 py-1 text-[10px] font-medium text-amber-600">
          <ShieldAlert className="h-3 w-3 shrink-0" />
          <span>{notice}</span>
        </div>
      ) : null}
      {onRetry ? (
        <button
          {...retryProps}
          className="flex items-center gap-1 rounded bg-red-100 px-2 py-1 text-[10px] font-medium text-red-600 transition-colors hover:bg-red-200"
        >
          <RotateCcw className="h-3 w-3" />
          {retryLabel}
        </button>
      ) : null}
    </div>
  );
}

export function PlaybackVideoContent({
  element,
  media,
  sceneId,
  slideId,
}: {
  readonly element: PPTVideoElement;
  readonly media: ResolvedSlideMediaEntry | undefined;
  readonly sceneId: string;
  readonly slideId: string;
}) {
  const { t } = useI18n();
  const videoRef = useRef<HTMLVideoElement>(null);
  const playingVideoElementId = useCanvasStore.use.playingVideoElementId();
  const [scope, animate] = useAnimate<HTMLDivElement>();

  const task = media?.task;
  const mediaRef = media?.ref;
  const resolvedSrc = element.src || undefined;
  const resolvedPoster = element.poster || undefined;
  const showSkeleton =
    media?.resolution.kind === 'pending' || media?.resolution.kind === 'placeholder';
  const showDisabled = media?.resolution.kind === 'disabled';
  const showError = media?.resolution.kind === 'failed';
  const canRetry = mediaResolutionCanRetry(media?.resolution);
  // A refusal shows why instead of a Retry that would fail the same way.
  const failureNotice = mediaFailureNotice(t, task?.errorCode, 'video');

  const finishVideo = useCallback(() => {
    const canvas = useCanvasStore.getState();
    if (canvas.playingVideoElementId === element.id) canvas.pauseVideo();
  }, [element.id]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || playingVideoElementId !== element.id) return;

    let cancelled = false;
    animate(
      scope.current,
      { scale: [1, 1.035, 1] },
      { duration: 0.6, ease: [0.25, 0.1, 0.25, 1], times: [0, 0.35, 1] },
    );
    video.play().catch((err) => {
      if (cancelled) return;
      log.warn('[PlaybackVideoContent] play() failed:', err);
      finishVideo();
    });
    return () => {
      cancelled = true;
      video.pause();
    };
  }, [playingVideoElementId, element.id, resolvedSrc, animate, scope, finishVideo]);

  if (showSkeleton) {
    return (
      <div className="flex h-full w-full items-center justify-center rounded bg-gradient-to-br from-indigo-50 via-violet-50/60 to-blue-50 dark:from-indigo-950/40 dark:via-violet-950/30 dark:to-blue-950/20">
        <div className="relative h-14 w-14">
          <div className="absolute inset-0 animate-pulse rounded-full border-2 border-indigo-300/40 dark:border-indigo-500/30" />
          <Film
            className="absolute inset-0 m-auto h-5 w-5 text-indigo-400/80 dark:text-indigo-500/70"
            strokeWidth={1.5}
          />
        </div>
      </div>
    );
  }

  if (showDisabled) {
    return (
      <div
        className="flex h-full w-full items-center justify-center rounded bg-gray-50 dark:bg-gray-900/20"
        data-media-state="disabled"
      >
        <div className="flex items-center gap-1 px-2 py-1 text-[10px] font-medium text-gray-500 dark:text-gray-400">
          <VideoOff className="h-3 w-3 shrink-0" />
          <span>{t('settings.mediaGenerationDisabled')}</span>
        </div>
      </div>
    );
  }

  if (showError && media?.resolution.kind === 'failed') {
    return (
      <FailedMediaCard
        element={element}
        notice={failureNotice}
        retryLabel={t('settings.mediaRetry')}
        onRetry={
          canRetry
            ? () => {
                if (media.ref) {
                  retryMediaTask(media.ref, { elementId: element.id, sceneId, slideId });
                }
              }
            : undefined
        }
        className="rounded"
      />
    );
  }

  if (resolvedSrc) {
    return (
      <div ref={scope} className="relative h-full w-full">
        <video
          ref={videoRef}
          className="h-full w-full"
          style={{ objectFit: 'contain' }}
          src={resolvedSrc}
          poster={resolvedPoster ?? undefined}
          preload="metadata"
          controls
          playsInline
          onEnded={finishVideo}
          onError={finishVideo}
        />
        {canRetry ? (
          <button
            onClick={(event) => {
              event.stopPropagation();
              if (mediaRef) {
                retryMediaTask(mediaRef, { elementId: element.id, sceneId, slideId });
              }
            }}
            onPointerDown={(event) => event.stopPropagation()}
            className="absolute right-1 top-1 flex items-center gap-1 rounded bg-red-100/95 px-2 py-1 text-[10px] font-medium text-red-600 shadow-sm dark:bg-red-900/80 dark:text-red-300"
          >
            <RotateCcw className="h-3 w-3" />
            {t('settings.mediaRetry')}
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex h-full w-full items-center justify-center rounded bg-black/10">
      <svg
        className="h-12 w-12 text-gray-400"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <polygon points="5 3 19 12 5 21 5 3" />
      </svg>
    </div>
  );
}

export type PlaybackImageState = 'ready' | 'pending' | 'failed' | 'disabled';

export function getPlaybackImageState(resolution: MediaResolution): PlaybackImageState {
  if (resolution.kind === 'failed') return 'failed';
  if (resolution.kind === 'disabled') return 'disabled';
  if (resolution.kind === 'pending' || resolution.kind === 'placeholder') return 'pending';
  return 'ready';
}

export function PlaybackImageContent({
  element,
  defaultContent,
  media,
  sceneId,
  slideId,
}: {
  readonly element: PPTImageElement;
  readonly defaultContent: ReactNode;
  readonly media: ResolvedSlideMediaEntry | undefined;
  readonly sceneId: string;
  readonly slideId: string;
}) {
  const { t } = useI18n();
  const task = media?.task;
  const state = getPlaybackImageState(media?.resolution ?? { kind: 'placeholder' });
  const canRetry = mediaResolutionCanRetry(media?.resolution);
  // A refusal shows why instead of a Retry that would fail the same way.
  const failureNotice = mediaFailureNotice(t, task?.errorCode, 'image');

  if (state === 'pending') {
    return (
      <div
        className="flex h-full w-full items-center justify-center bg-gradient-to-br from-amber-50 via-orange-50/60 to-yellow-50 dark:from-amber-950/40 dark:via-orange-950/30 dark:to-yellow-950/20"
        data-media-state="pending"
      >
        <div className="relative h-12 w-12">
          <div className="absolute inset-0 animate-pulse rounded-full border-2 border-amber-300/40 dark:border-amber-500/30" />
          <Paintbrush
            className="absolute inset-0 m-auto h-5 w-5 text-amber-400/80 dark:text-amber-500/70"
            strokeWidth={1.5}
          />
        </div>
      </div>
    );
  }

  if (state === 'disabled') {
    return (
      <div
        className="flex h-full w-full items-center justify-center bg-gray-50 dark:bg-gray-900/20"
        data-media-state="disabled"
      >
        <div className="flex items-center gap-1 px-2 py-1 text-[10px] font-medium text-gray-500 dark:text-gray-400">
          <ImageOff className="h-3 w-3 shrink-0" />
          <span>{t('settings.mediaGenerationDisabled')}</span>
        </div>
      </div>
    );
  }

  if (state === 'failed' && media?.resolution.kind === 'failed') {
    return (
      <FailedMediaCard
        element={element}
        notice={failureNotice}
        retryLabel={t('settings.mediaRetry')}
        onRetry={
          canRetry
            ? () => {
                if (media.ref) {
                  retryMediaTask(media.ref, { elementId: element.id, sceneId, slideId });
                }
              }
            : undefined
        }
      />
    );
  }

  return (
    <>
      {defaultContent}
      {canRetry ? (
        <button
          onClick={(event) => {
            event.stopPropagation();
            if (media?.ref) {
              retryMediaTask(media.ref, { elementId: element.id, sceneId, slideId });
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
          className="absolute right-1 top-1 flex items-center gap-1 rounded bg-red-100/95 px-2 py-1 text-[10px] font-medium text-red-600 shadow-sm dark:bg-red-900/80 dark:text-red-300"
        >
          <RotateCcw className="h-3 w-3" />
          {t('settings.mediaRetry')}
        </button>
      ) : null}
    </>
  );
}

export function RendererScreenCanvas({
  onLinkClick,
}: {
  readonly onLinkClick?: (link: PPTElementLink) => void;
}) {
  const { sceneId } = useSceneData<SlideContent>();
  const slide = useSceneSelector<SlideContent, SlideContent['canvas']>((content) => content.canvas);
  const resolved = useResolvedSlideMedia(slide);

  const storedCanvasPercentage = useCanvasStore.use.canvasPercentage();
  const mobile = useMobileLayout();
  const canvasPercentage = mobile ? 100 : storedCanvasPercentage;
  const setCanvasScale = useCanvasStore.use.setCanvasScale();

  const highlightedElementIds = useCanvasStore.use.highlightedElementIds();
  const highlightOptions = useCanvasStore.use.highlightOptions();
  const spotlightElementId = useCanvasStore.use.spotlightElementId();
  const spotlightOptions = useCanvasStore.use.spotlightOptions();
  const laserElementId = useCanvasStore.use.laserElementId();
  const laserOptions = useCanvasStore.use.laserOptions();
  const zoomTarget = useCanvasStore.use.zoomTarget();

  const handleScaleChange = useCallback(
    (scale: number) => {
      setCanvasScale(scale);
    },
    [setCanvasScale],
  );

  const effects = useMemo<SlideEffects>(() => {
    const next: SlideEffects = {};
    if (highlightOptions && highlightedElementIds.length) {
      next.highlights = highlightedElementIds.map((elementId) => ({
        elementId,
        ...highlightOptions,
      }));
    }
    if (spotlightElementId && spotlightOptions) {
      next.spotlight = {
        elementId: spotlightElementId,
        dimness: spotlightOptions.dimness,
      };
    }
    if (laserElementId && laserOptions) {
      next.laser = {
        elementId: laserElementId,
        color: laserOptions.color,
        duration: laserOptions.duration,
      };
    }
    if (zoomTarget) {
      next.zoom = zoomTarget;
    }
    return next;
  }, [
    highlightOptions,
    highlightedElementIds,
    laserElementId,
    laserOptions,
    spotlightElementId,
    spotlightOptions,
    zoomTarget,
  ]);

  return (
    <SlideRendererProvider slide={resolved.slide} classroomSizing>
      <SlideCanvas
        slide={resolved.slide}
        canvasPercentage={canvasPercentage}
        onScaleChange={handleScaleChange}
        effects={effects}
        elementIdPrefix={SCREEN_ELEMENT_ID_PREFIX}
        renderImage={(element, _src, defaultContent) => (
          <PlaybackImageContent
            element={element}
            defaultContent={defaultContent}
            media={resolved.byElementId[element.id]}
            sceneId={sceneId}
            slideId={slide.id}
          />
        )}
        renderVideo={(element) => (
          <PlaybackVideoContent
            element={element}
            media={resolved.byElementId[element.id]}
            sceneId={sceneId}
            slideId={slide.id}
          />
        )}
        videoInteractive
        onLinkClick={onLinkClick}
        chrome
      />
    </SlideRendererProvider>
  );
}
