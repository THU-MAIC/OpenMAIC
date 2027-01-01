'use client';

import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ElementTypes,
  type PPTElement,
  type PPTImageElement,
  type PPTVideoElement,
  type Slide,
  type SlideTheme,
  type Whiteboard,
} from '@openmaic/dsl';
import { SLIDE_RENDERER_STYLES, SlideElement, SlideRendererProvider } from '@openmaic/renderer';
import { AnimatePresence, motion } from 'motion/react';
import {
  PlaybackImageContent,
  PlaybackVideoContent,
} from '@/components/slide-renderer/Editor/RendererScreenCanvas';
import {
  SCREEN_ELEMENT_ID_PREFIX,
  maicElementIdAttributes,
} from '@/components/slide-renderer/element-dom';
import {
  useResolvedSlideMedia,
  type ResolvedSlideMediaEntry,
} from '@/components/slide-renderer/use-resolved-slide';
import { useSceneData, useSceneSelector } from '@/lib/contexts/scene-context';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useCanvasStore } from '@/lib/store/canvas';
import type { SceneContent } from '@/lib/types/stage';
import { normalizeWhiteboardViewportRatio } from '@/lib/whiteboard/viewport';

const MIN_VIEW_ZOOM = 0.2;
const MAX_VIEW_ZOOM = 5;
const WHEEL_ZOOM_IN_RATIO = 1.1;
const WHEEL_ZOOM_OUT_RATIO = 0.9;
const RESET_ANIMATION_MS = 250;
const MIN_EFFECTIVE_SCALE = 0.001;

type WhiteboardTextTheme = Pick<SlideTheme, 'fontColor' | 'fontName'>;

const DEFAULT_BOARD_THEME: SlideTheme = {
  backgroundColor: '#ffffff',
  themeColors: [],
  fontColor: '#333333',
  fontName: 'Microsoft YaHei',
};

interface HostSlideInfo {
  readonly slideId: string;
  readonly theme: SlideTheme;
}

interface WhiteboardElementHost {
  readonly media: Readonly<Record<string, ResolvedSlideMediaEntry>>;
  readonly sceneId: string;
  readonly slideId: string;
  readonly theme: WhiteboardTextTheme;
}

interface ViewportMetrics {
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly containerScale: number;
}

interface ViewportTransform {
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
}

const IDENTITY_TRANSFORM: ViewportTransform = { zoom: 1, panX: 0, panY: 0 };

function selectHostSlide(content: SceneContent): HostSlideInfo {
  if (content?.type === 'slide') {
    return {
      slideId: content.canvas.id,
      theme: content.canvas.theme ?? DEFAULT_BOARD_THEME,
    };
  }
  return { slideId: '', theme: DEFAULT_BOARD_THEME };
}

function clampValue(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function clampZoom(zoom: number): number {
  return clampValue(zoom, MIN_VIEW_ZOOM, MAX_VIEW_ZOOM);
}

function clampPanOffset(
  panX: number,
  panY: number,
  zoom: number,
  metrics: ViewportMetrics,
): { x: number; y: number } {
  const totalScale = Math.max(metrics.containerScale * zoom, MIN_EFFECTIVE_SCALE);
  const limitX = metrics.canvasWidth / 2 + metrics.containerWidth / (2 * totalScale);
  const limitY = metrics.canvasHeight / 2 + metrics.containerHeight / (2 * totalScale);
  return {
    x: clampValue(panX, -limitX, limitX),
    y: clampValue(panY, -limitY, limitY),
  };
}

function applyWheelZoom(
  current: ViewportTransform,
  deltaY: number,
  cursorX: number,
  cursorY: number,
  metrics: ViewportMetrics,
): ViewportTransform {
  const factor = deltaY > 0 ? WHEEL_ZOOM_OUT_RATIO : WHEEL_ZOOM_IN_RATIO;
  const nextZoom = clampZoom(current.zoom * factor);
  const previousScale = Math.max(metrics.containerScale * current.zoom, MIN_EFFECTIVE_SCALE);
  const nextScale = Math.max(metrics.containerScale * nextZoom, MIN_EFFECTIVE_SCALE);
  const reciprocalDelta = 1 / nextScale - 1 / previousScale;

  const targetPanX = current.panX + (cursorX - metrics.containerWidth / 2) * reciprocalDelta;
  const targetPanY = current.panY + (cursorY - metrics.containerHeight / 2) * reciprocalDelta;
  const clamped = clampPanOffset(targetPanX, targetPanY, nextZoom, metrics);

  return { zoom: nextZoom, panX: clamped.x, panY: clamped.y };
}

function computeCanvasTransformCss(transform: ViewportTransform, metrics: ViewportMetrics): string {
  const totalScale = metrics.containerScale * transform.zoom;
  const offsetX =
    (metrics.containerWidth - metrics.canvasWidth * totalScale) / 2 + transform.panX * totalScale;
  const offsetY =
    (metrics.containerHeight - metrics.canvasHeight * totalScale) / 2 + transform.panY * totalScale;
  return `translate(${offsetX}px, ${offsetY}px) scale(${totalScale})`;
}

function measurePointerPairDistance(
  pointers: ReadonlyMap<number, { x: number; y: number }>,
): number {
  const iterator = pointers.values();
  const first = iterator.next().value;
  const second = iterator.next().value;
  if (!first || !second) {
    return 0;
  }
  return Math.hypot(first.x - second.x, first.y - second.y);
}

export type WhiteboardCanvasHandle = {
  resetView: () => void;
  /** Sets absolute zoom (clamped to the supported range) while keeping the viewport center anchored. */
  setZoom: (zoom: number) => void;
};

interface InteractiveWhiteboardCanvasProps {
  readonly metrics: ViewportMetrics;
  readonly elements: PPTElement[];
  readonly host: WhiteboardElementHost;
  readonly isClearing: boolean;
  readonly onViewModifiedChange?: (modified: boolean) => void;
  readonly onZoomChange?: (zoom: number) => void;
  readonly readyHintText: string;
  readonly readyText: string;
}

function stopElementEventPropagation(event: React.SyntheticEvent) {
  event.stopPropagation();
}

function AnimatedBoardElement({
  element,
  host,
  index,
  isClearing,
  totalElements,
}: {
  readonly element: PPTElement;
  readonly host: WhiteboardElementHost;
  readonly index: number;
  readonly isClearing: boolean;
  readonly totalElements: number;
}) {
  const { media, sceneId, slideId, theme } = host;

  const renderImage = useCallback(
    (image: PPTImageElement, _src: string, defaultContent: React.ReactNode) => (
      <PlaybackImageContent
        element={image}
        defaultContent={defaultContent}
        media={media[image.id]}
        sceneId={sceneId}
        slideId={slideId}
      />
    ),
    [media, sceneId, slideId],
  );

  const renderVideo = useCallback(
    (video: PPTVideoElement) => (
      <PlaybackVideoContent
        element={video}
        media={media[video.id]}
        sceneId={sceneId}
        slideId={slideId}
      />
    ),
    [media, sceneId, slideId],
  );

  const clearDelay = isClearing ? (totalElements - 1 - index) * 0.055 : 0;
  const clearRotation = isClearing ? (index % 2 === 0 ? 1 : -1) * (2 + index * 0.4) : 0;
  const isSelectable = element.type === ElementTypes.TEXT || element.type === ElementTypes.CODE;

  return (
    <motion.div
      layout={false}
      initial={{ opacity: 0, scale: 0.92, y: 8, filter: 'blur(4px)' }}
      animate={
        isClearing
          ? {
              opacity: 0,
              scale: 0.35,
              y: -35,
              rotate: clearRotation,
              filter: 'blur(8px)',
              transition: {
                duration: 0.38,
                delay: clearDelay,
                ease: [0.5, 0, 1, 0.6],
              },
            }
          : {
              opacity: 1,
              scale: 1,
              y: 0,
              rotate: 0,
              filter: 'blur(0px)',
              transition: {
                duration: 0.45,
                ease: [0.16, 1, 0.3, 1],
                delay: index * 0.05,
              },
            }
      }
      exit={{
        opacity: 0,
        scale: 0.85,
        transition: { duration: 0.2 },
      }}
      className="absolute inset-0 pointer-events-none"
      style={{ pointerEvents: 'none' }}
    >
      <div
        className={isSelectable ? 'select-text cursor-text' : undefined}
        style={{ pointerEvents: isClearing ? 'none' : 'auto' }}
        {...maicElementIdAttributes(element.id)}
        onPointerDown={isSelectable ? stopElementEventPropagation : undefined}
        onDoubleClick={isSelectable ? stopElementEventPropagation : undefined}
      >
        <SlideElement
          elementInfo={element}
          elementIndex={index}
          theme={theme}
          animate
          selectable={isSelectable && !isClearing}
          idPrefix={SCREEN_ELEMENT_ID_PREFIX}
          renderImage={renderImage}
          renderVideo={renderVideo}
          videoInteractive
        />
      </div>
    </motion.div>
  );
}

// Keep elements memoized across pan/zoom state updates so renderer animations
// do not re-measure against transient viewport transform changes.
const MemoizedBoardElement = memo(AnimatedBoardElement);

const InteractiveWhiteboardCanvas = forwardRef<
  WhiteboardCanvasHandle,
  InteractiveWhiteboardCanvasProps
>(function InteractiveWhiteboardCanvas(
  {
    metrics,
    elements,
    host,
    isClearing,
    onViewModifiedChange,
    onZoomChange,
    readyHintText,
    readyText,
  },
  ref,
) {
  const [transform, setTransform] = useState<ViewportTransform>(IDENTITY_TRANSFORM);
  const [isPanning, setIsPanning] = useState(false);
  const [isResetting, setIsResetting] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const activePointersRef = useRef(new Map<number, { x: number; y: number }>());
  const dragOriginRef = useRef({ clientX: 0, clientY: 0, panX: 0, panY: 0 });
  const pinchGestureRef = useRef<{ initialDistance: number; initialZoom: number } | null>(null);
  const previousElementCountRef = useRef(elements.length);
  const resetTimerRef = useRef<number | null>(null);

  const isViewModified =
    transform.zoom !== IDENTITY_TRANSFORM.zoom ||
    transform.panX !== IDENTITY_TRANSFORM.panX ||
    transform.panY !== IDENTITY_TRANSFORM.panY;

  useLayoutEffect(() => {
    // Re-clamp pan before paint whenever viewport or canvas geometry changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- pan must stay within measured bounds
    setTransform((prev) => {
      const clamped = clampPanOffset(prev.panX, prev.panY, prev.zoom, metrics);
      if (clamped.x === prev.panX && clamped.y === prev.panY) {
        return prev;
      }
      return { ...prev, panX: clamped.x, panY: clamped.y };
    });
  }, [metrics]);

  const setCenteredZoom = useCallback(
    (requestedZoom: number) => {
      const nextZoom = clampZoom(requestedZoom);
      setTransform((prev) => {
        const clamped = clampPanOffset(prev.panX, prev.panY, nextZoom, metrics);
        return { zoom: nextZoom, panX: clamped.x, panY: clamped.y };
      });
    },
    [metrics],
  );

  const resetView = useCallback((animate: boolean) => {
    setIsPanning(false);
    setIsResetting(animate);
    setTransform(IDENTITY_TRANSFORM);

    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }

    if (animate) {
      resetTimerRef.current = window.setTimeout(() => {
        setIsResetting(false);
        resetTimerRef.current = null;
      }, RESET_ANIMATION_MS);
    }
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      resetView: () => resetView(true),
      setZoom: setCenteredZoom,
    }),
    [resetView, setCenteredZoom],
  );

  useEffect(() => {
    onViewModifiedChange?.(isViewModified);
  }, [isViewModified, onViewModifiedChange]);

  useEffect(() => {
    onZoomChange?.(transform.zoom);
  }, [transform.zoom, onZoomChange]);

  const handlePointerDown = useCallback(
    (event: React.PointerEvent) => {
      if (event.button !== 0) {
        return;
      }

      event.preventDefault();
      window.getSelection()?.removeAllRanges();

      const pointers = activePointersRef.current;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);

      if (pointers.size === 2) {
        pinchGestureRef.current = {
          initialDistance: measurePointerPairDistance(pointers),
          initialZoom: transform.zoom,
        };
        setIsPanning(false);
        return;
      }
      if (pointers.size > 2) {
        return;
      }

      setIsPanning(true);
      dragOriginRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
        panX: transform.panX,
        panY: transform.panY,
      };
    },
    [transform.panX, transform.panY, transform.zoom],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent) => {
      const pointers = activePointersRef.current;
      if (pointers.has(event.pointerId)) {
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      }

      const pinch = pinchGestureRef.current;
      if (pinch && pointers.size >= 2) {
        const currentDistance = measurePointerPairDistance(pointers);
        if (pinch.initialDistance > 0) {
          setCenteredZoom((pinch.initialZoom * currentDistance) / pinch.initialDistance);
        }
        return;
      }

      if (!isPanning) {
        return;
      }

      const deltaX = event.clientX - dragOriginRef.current.clientX;
      const deltaY = event.clientY - dragOriginRef.current.clientY;
      const effectiveScale = Math.max(metrics.containerScale * transform.zoom, MIN_EFFECTIVE_SCALE);

      const candidateX = dragOriginRef.current.panX + deltaX / effectiveScale;
      const candidateY = dragOriginRef.current.panY + deltaY / effectiveScale;
      const clamped = clampPanOffset(candidateX, candidateY, transform.zoom, metrics);

      setTransform((prev) =>
        prev.panX === clamped.x && prev.panY === clamped.y
          ? prev
          : { ...prev, panX: clamped.x, panY: clamped.y },
      );
    },
    [isPanning, metrics, setCenteredZoom, transform.zoom],
  );

  const handlePointerEnd = useCallback((event: React.PointerEvent) => {
    const target = event.currentTarget as HTMLElement;
    if (target.hasPointerCapture(event.pointerId)) {
      target.releasePointerCapture(event.pointerId);
    }

    const pointers = activePointersRef.current;
    pointers.delete(event.pointerId);
    if (pointers.size < 2) {
      pinchGestureRef.current = null;
    }
    setIsPanning(false);
  }, []);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (elements.length === 0) {
        return;
      }
      const rect = viewport.getBoundingClientRect();
      const cursorX = event.clientX - rect.left;
      const cursorY = event.clientY - rect.top;
      setTransform((prev) => applyWheelZoom(prev, event.deltaY, cursorX, cursorY, metrics));
    };

    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', handleWheel);
  }, [elements.length, metrics]);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const prevCount = previousElementCountRef.current;
    const nextCount = elements.length;
    previousElementCountRef.current = nextCount;

    const transitionedEmpty =
      (prevCount > 0 && nextCount === 0) || (prevCount === 0 && nextCount > 0);
    if (!transitionedEmpty) {
      return;
    }

    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        resetView(false);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [elements.length, resetView]);

  const handleDoubleClick = useCallback(
    (event?: React.MouseEvent) => {
      event?.preventDefault();
      resetView(true);
    },
    [resetView],
  );

  const canvasTransform = computeCanvasTransformCss(transform, metrics);

  return (
    <div
      ref={viewportRef}
      className="w-full h-full relative select-none"
      style={{
        cursor: isPanning ? 'grabbing' : 'grab',
        touchAction: 'none',
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onDoubleClick={handleDoubleClick}
    >
      <div
        className="absolute bg-white shadow-2xl rounded-lg border border-gray-200 dark:border-gray-600"
        style={{
          width: metrics.canvasWidth,
          height: metrics.canvasHeight,
          left: 0,
          top: 0,
          transform: canvasTransform,
          transformOrigin: '0 0',
          transition: isResetting ? 'transform 0.25s ease-out' : undefined,
        }}
      >
        <AnimatePresence>
          {elements.length === 0 && !isClearing && (
            <motion.div
              key="placeholder"
              initial={{ opacity: 0 }}
              animate={{
                opacity: 1,
                transition: { delay: 0.25, duration: 0.4 },
              }}
              exit={{ opacity: 0, transition: { duration: 0.15 } }}
              className="absolute inset-0 flex items-center justify-center"
            >
              <div className="text-center text-gray-400">
                <p className="text-lg font-medium">{readyText}</p>
                <p className="text-sm mt-1">{readyHintText}</p>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="absolute inset-0">
          <AnimatePresence mode="popLayout">
            {elements.map((element, index) => (
              <MemoizedBoardElement
                key={element.id}
                element={element}
                host={host}
                index={index}
                isClearing={isClearing}
                totalElements={elements.length}
              />
            ))}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
});

export type WhiteboardCanvasProps = {
  whiteboard?: Whiteboard | null;
  onViewModifiedChange?: (modified: boolean) => void;
  onZoomChange?: (zoom: number) => void;
};

/** Interactive whiteboard surface with pan, cursor-anchored wheel zoom, pinch zoom, and auto-fit. */
export const WhiteboardCanvas = forwardRef<WhiteboardCanvasHandle, WhiteboardCanvasProps>(
  function WhiteboardCanvas({ whiteboard, onViewModifiedChange, onZoomChange }, ref) {
    const { t } = useI18n();
    const isClearing = useCanvasStore.use.whiteboardClearing();
    const containerRef = useRef<HTMLDivElement>(null);
    const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });

    const { sceneId } = useSceneData();
    const { slideId, theme } = useSceneSelector<SceneContent, HostSlideInfo>(selectHostSlide);

    const rawElements = whiteboard?.elements;
    const canvasWidth = whiteboard?.viewportSize ?? 1000;
    const viewportRatio = normalizeWhiteboardViewportRatio(whiteboard?.viewportRatio ?? 0.5625);
    const canvasHeight = canvasWidth * viewportRatio;

    const boardSlide = useMemo<Slide>(
      () => ({
        id: whiteboard?.id ?? 'whiteboard',
        viewportSize: canvasWidth,
        viewportRatio,
        theme,
        elements: rawElements ?? [],
      }),
      [whiteboard?.id, canvasWidth, viewportRatio, theme, rawElements],
    );

    const resolved = useResolvedSlideMedia(boardSlide);
    const elements = resolved.slide.elements;

    const host = useMemo<WhiteboardElementHost>(
      () => ({
        media: resolved.byElementId,
        sceneId,
        slideId,
        theme: { fontColor: theme.fontColor, fontName: theme.fontName },
      }),
      [resolved.byElementId, sceneId, slideId, theme.fontColor, theme.fontName],
    );

    const metrics = useMemo<ViewportMetrics>(() => {
      const containerScale =
        containerSize.width === 0 || containerSize.height === 0
          ? 1
          : Math.min(containerSize.width / canvasWidth, containerSize.height / canvasHeight);
      return {
        canvasWidth,
        canvasHeight,
        containerWidth: containerSize.width,
        containerHeight: containerSize.height,
        containerScale,
      };
    }, [canvasHeight, canvasWidth, containerSize.height, containerSize.width]);

    useEffect(() => {
      const container = containerRef.current;
      if (!container) {
        return;
      }

      const observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (entry) {
          setContainerSize({
            width: entry.contentRect.width,
            height: entry.contentRect.height,
          });
        }
      });
      observer.observe(container);
      setContainerSize({ width: container.clientWidth, height: container.clientHeight });

      return () => observer.disconnect();
    }, []);

    return (
      <div ref={containerRef} className="whiteboard-screen-canvas w-full h-full overflow-hidden">
        <style dangerouslySetInnerHTML={{ __html: SLIDE_RENDERER_STYLES }} />
        <SlideRendererProvider slide={resolved.slide} classroomSizing>
          <InteractiveWhiteboardCanvas
            ref={ref}
            metrics={metrics}
            elements={elements}
            host={host}
            isClearing={isClearing}
            onViewModifiedChange={onViewModifiedChange}
            onZoomChange={onZoomChange}
            readyHintText={t('whiteboard.readyHint')}
            readyText={t('whiteboard.ready')}
          />
        </SlideRendererProvider>
      </div>
    );
  },
);
