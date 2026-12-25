'use client';
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const EDGES = [
  ['n', 'inset-x-3 top-0 h-1.5 cursor-ns-resize'],
  ['s', 'inset-x-3 bottom-0 h-1.5 cursor-ns-resize'],
  ['w', 'inset-y-3 left-0 w-1.5 cursor-ew-resize'],
  ['e', 'inset-y-3 right-0 w-1.5 cursor-ew-resize'],
  ['nw', 'left-0 top-0 size-3 cursor-nwse-resize'],
  ['ne', 'right-0 top-0 size-3 cursor-nesw-resize'],
  ['sw', 'bottom-0 left-0 size-3 cursor-nesw-resize'],
  ['se', 'bottom-0 right-0 size-3 cursor-nwse-resize'],
] as const;

type Size = Pick<WindowRect, 'width' | 'height'>;
type ResizeEdge = (typeof EDGES)[number][0];
type WindowHandle = 'avatar' | 'title' | ResizeEdge;
type WindowGesture = (bounds: Size, proposed: WindowRect, dx: number, dy: number) => WindowRect;

function clamp(rect: WindowRect, bounds: { width: number; height: number }, min: WindowRect) {
  const width = Math.min(Math.max(rect.width, min.width), bounds.width);
  const height = Math.min(Math.max(rect.height, min.height), bounds.height);
  return {
    width,
    height,
    x: Math.min(Math.max(rect.x, 0), Math.max(bounds.width - width, 0)),
    y: Math.min(Math.max(rect.y, 0), Math.max(bounds.height - height, 0)),
  };
}

/**
 * A window inside the workbench: dragged by any `[data-window-drag]` region, resized from
 * its edges, and kept within its positioned parent.
 */
export function FloatingWindow({
  initial,
  followBoundsUntilMoved = false,
  positionOnOpen,
  positionKey,
  resizeFrameClassName,
  startAttachedGesture,
  onPlacementCommit,
  minWidth = 320,
  minHeight = 220,
  className,
  children,
  testId,
  storageKey,
}: {
  initial: (bounds: { width: number; height: number }) => WindowRect;
  followBoundsUntilMoved?: boolean;
  /** An attached window can open at its trigger while keeping the same mounted content. */
  positionOnOpen?: (
    bounds: { width: number; height: number },
    saved: WindowRect | null,
    frame: HTMLDivElement,
    opening: boolean,
  ) => WindowRect;
  /** Refit a visible attachment when its layout changes without remounting its contents. */
  positionKey?: string;
  resizeFrameClassName?: string;
  /** Snapshot the attachment at pointerdown, keeping the grabbed part under the pointer on flips. */
  startAttachedGesture?: (handle: WindowHandle, frame: HTMLDivElement) => WindowGesture | undefined;
  /** An attached control may persist the content rectangle in its existing storage format. */
  onPlacementCommit?: (
    bounds: { width: number; height: number },
    rect: WindowRect,
  ) => WindowRect | void;
  minWidth?: number;
  minHeight?: number;
  className?: string;
  children: ReactNode;
  testId?: string;
  /** Where this window's last size and place are kept, so it reopens where it was left. */
  storageKey?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<WindowRect | null>(null);
  // The latest rect, readable when a drag ends without waiting for a render.
  const latest = useRef<WindowRect | null>(null);
  const activeDrag = useRef<(() => void) | null>(null);
  const manuallyPlaced = useRef(false);
  const min = { x: 0, y: 0, width: minWidth, height: minHeight };
  const bounds = () => {
    const parent = root.current?.offsetParent as HTMLElement | null;
    return { width: parent?.clientWidth ?? 0, height: parent?.clientHeight ?? 0 };
  };
  // The window reopens where the learner last left it; a stored rect that no longer fits is
  // brought back inside instead of being discarded.
  const stored = () => {
    if (!storageKey) return null;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
      if (
        Number.isFinite(saved?.x) &&
        Number.isFinite(saved?.y) &&
        Number.isFinite(saved?.width) &&
        saved.width > 0 &&
        Number.isFinite(saved?.height) &&
        saved.height > 0
      ) {
        manuallyPlaced.current = true;
        return saved as WindowRect;
      }
    } catch {
      // A stored place that cannot be read is simply the starting place.
    }
    return null;
  };
  const chosen = useRef<WindowRect | null>(null);
  const fitWindow = (opening: boolean) => {
    const limit = bounds();
    if (!limit.width || !limit.height || !root.current) return;
    if (activeDrag.current) return;
    const current = latest.current;
    const suggested = positionOnOpen
      ? positionOnOpen(limit, chosen.current, root.current, opening)
      : !current || (followBoundsUntilMoved && !manuallyPlaced.current)
        ? initial(limit)
        : current;
    const next = positionOnOpen ? suggested : clamp(suggested, limit, min);
    latest.current = next;
    setRect(next);
  };
  const syncLayout = useEffectEvent(fitWindow);
  const anchored = !!positionOnOpen;
  useLayoutEffect(() => {
    chosen.current = stored();
    latest.current = chosen.current;
    if (!anchored) syncLayout(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useLayoutEffect(() => {
    if (anchored) syncLayout(true);
  }, [anchored, positionKey]);
  useLayoutEffect(() => () => activeDrag.current?.(), [anchored]);
  useEffect(() => {
    const parent = root.current?.offsetParent;
    if (!parent) return;
    const observer = new ResizeObserver(() => syncLayout(false));
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  const remember = (next: WindowRect) => {
    chosen.current = next;
    if (!storageKey) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Without storage the window opens in its starting place next time.
    }
  };
  const track = (
    event: PointerEvent,
    apply: (start: WindowRect, dx: number, dy: number, area: Size) => WindowRect,
    kind: WindowHandle,
    avatar?: HTMLElement,
  ) => {
    if (!latest.current || !root.current || event.button !== 0 || activeDrag.current) return;
    const attached = startAttachedGesture?.(kind, root.current);
    if (!avatar) event.preventDefault();
    const start = latest.current,
      x0 = event.clientX,
      y0 = event.clientY,
      limit = bounds();
    const parentRect = root.current?.offsetParent?.getBoundingClientRect();
    const scaleX = parentRect?.width ? limit.width / parentRect.width : 1;
    const scaleY = parentRect?.height ? limit.height / parentRect.height : 1;
    const handle = event.target instanceof Element ? event.target : null;
    handle?.setPointerCapture?.(event.pointerId);
    let moved = false;
    let lastBounds = limit;
    const move = (e: PointerEvent) => {
      if (e.pointerId !== event.pointerId) return;
      if (avatar && !moved && Math.hypot(e.clientX - x0, e.clientY - y0) < 5) return;
      moved = true;
      if (e.clientX !== x0 || e.clientY !== y0) manuallyPlaced.current = true;
      const dx = (e.clientX - x0) * scaleX;
      const dy = (e.clientY - y0) * scaleY;
      const limit = bounds();
      lastBounds = limit;
      const proposed = apply(start, dx, dy, limit);
      const next = attached ? attached(limit, proposed, dx, dy) : clamp(proposed, limit, min);
      latest.current = next;
      setRect(next);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      document.body.style.userSelect = '';
      activeDrag.current = null;
    };
    const stop = (end: PointerEvent) => {
      if (end.pointerId !== event.pointerId) return;
      cleanup();
      if (avatar && moved && end.type === 'pointerup') {
        const swallow = (click: MouseEvent) => click.stopPropagation();
        avatar.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => avatar.removeEventListener('click', swallow, true), 0);
      }
      // Keep where it was moved to, so it opens there next time.
      if (moved && latest.current) {
        remember(onPlacementCommit?.(bounds(), latest.current) ?? latest.current);
      }
      const finalBounds = bounds();
      if (lastBounds.width !== finalBounds.width || lastBounds.height !== finalBounds.height)
        fitWindow(false);
    };
    activeDrag.current = cleanup;
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };
  // A header rendered through a portal bubbles through its DOM window when dragged.
  const startDrag = useEffectEvent((event: PointerEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const avatar = target.closest<HTMLElement>('[data-window-drag-avatar]');
    if (
      !avatar &&
      (!target.closest('[data-window-drag]') || target.closest('button,a,input,textarea'))
    )
      return;
    track(
      event,
      (start, dx, dy) => ({ ...start, x: start.x + dx, y: start.y + dy }),
      avatar ? 'avatar' : 'title',
      avatar ?? undefined,
    );
  });
  useEffect(() => {
    const windowElement = root.current;
    if (!windowElement) return;
    windowElement.addEventListener('pointerdown', startDrag);
    return () => {
      windowElement.removeEventListener('pointerdown', startDrag);
      activeDrag.current?.();
    };
  }, []);
  return (
    <div
      ref={root}
      data-testid={testId}
      className={cn('pointer-events-auto absolute flex flex-col', className, !rect && 'invisible')}
      style={
        rect ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height } : undefined
      }
    >
      {children}
      <div className={cn('pointer-events-none absolute inset-0', resizeFrameClassName)}>
        {EDGES.map(([edge, position]) => (
          <div
            key={edge}
            aria-hidden="true"
            data-window-resize={edge}
            className={cn('pointer-events-auto absolute z-10 touch-none', position)}
            onPointerDown={(event) => {
              event.stopPropagation();
              track(
                event.nativeEvent,
                (start, dx, dy, area) => {
                  const next = { ...start };
                  if (edge.includes('e'))
                    next.width = Math.min(
                      area.width - start.x,
                      Math.max(start.width + dx, minWidth),
                    );
                  if (edge.includes('s'))
                    next.height = Math.min(
                      area.height - start.y,
                      Math.max(start.height + dy, minHeight),
                    );
                  if (edge.includes('w')) {
                    const right = Math.min(start.x + start.width, area.width);
                    next.width = Math.min(right, Math.max(start.width - dx, minWidth));
                    next.x = right - next.width;
                  }
                  if (edge.includes('n')) {
                    const bottom = Math.min(start.y + start.height, area.height);
                    next.height = Math.min(bottom, Math.max(start.height - dy, minHeight));
                    next.y = bottom - next.height;
                  }
                  // A resize is also a place the learner chose.
                  manuallyPlaced.current = true;
                  return next;
                },
                edge,
              );
            }}
          />
        ))}
      </div>
    </div>
  );
}
