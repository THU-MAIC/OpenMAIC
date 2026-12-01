'use client';

/**
 * The large view of an attached image, shared by the composer's attachment
 * area and the sent message: one image at a time, prev/next through the set,
 * and zoom to read the detail -- buttons (in, out, back to fit), the wheel or
 * a trackpad pinch, and two fingers on a touch screen; once zoomed in, drag to
 * move around.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
} from 'react';
import { ChevronLeft, ChevronRight, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useI18n } from '@/lib/hooks/use-i18n';
import './composer-attachments.css';

export interface ImagePreviewItem {
  readonly key: string;
  readonly src: string;
  readonly name: string;
  /** Shown beside the name when known. */
  readonly size?: number;
  /** A caption under the image (an upload still running, or one that failed). */
  readonly caption?: string;
  readonly captionTone?: 'error';
}

const MIN_SCALE = 1;
const MAX_SCALE = 5;
const STEP = 1.5;

export function formatAttachmentSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

interface View {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

const FIT: View = { scale: 1, x: 0, y: 0 };

export function ImagePreviewDialog({
  items,
  openKey,
  onOpenKeyChange,
  returnFocus,
}: {
  readonly items: readonly ImagePreviewItem[];
  /** The image shown, or null when closed. */
  readonly openKey: string | null;
  readonly onOpenKeyChange: (key: string | null) => void;
  /** Where focus goes on close when the control that opened it is gone. */
  readonly returnFocus?: () => void;
}) {
  const { t } = useI18n();
  const index = openKey === null ? -1 : items.findIndex((item) => item.key === openKey);
  const item = index >= 0 ? items[index] : undefined;
  const open = item !== undefined;
  const opener = useRef<Element | null>(null);
  const [announce, setAnnounce] = useState(false);

  // The shown image left the set (removed meanwhile): close, as if dismissed.
  useEffect(() => {
    if (openKey !== null && index < 0) onOpenKeyChange(null);
  }, [openKey, index, onOpenKeyChange]);

  const go = useCallback(
    (step: number) => {
      const next = items[index + step];
      if (!next) return;
      setAnnounce(true);
      onOpenKeyChange(next.key);
    },
    [items, index, onOpenKeyChange],
  );

  const position =
    items.length > 1
      ? t('workbench.material.imagePosition', { index: index + 1, total: items.length })
      : '';
  const caption = item
    ? announce
      ? [position, item.name, item.caption]
          .filter(Boolean)
          .join(t('workbench.material.listSeparator'))
      : (item.caption ?? '')
    : '';

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onOpenKeyChange(null);
      }}
    >
      {item ? (
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="cab-lb"
          overlayClassName="cab-lb-overlay"
          data-testid="workbench-image-preview"
          onOpenAutoFocus={() => {
            opener.current = document.activeElement;
            setAnnounce(false);
          }}
          onCloseAutoFocus={(event) => {
            // Back to the control that opened it (there is no DialogTrigger for
            // Radix to return to); if that control is gone, the input.
            event.preventDefault();
            const back = opener.current;
            if (back instanceof HTMLElement && back.isConnected) back.focus();
            else returnFocus?.();
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') go(-1);
            else if (event.key === 'ArrowRight') go(1);
          }}
        >
          <ZoomableImage
            item={item}
            title={
              <DialogTitle className="cab-lb-title">
                {item.name}
                <small>
                  {[
                    items.length > 1 ? `${index + 1} / ${items.length}` : '',
                    item.size !== undefined ? formatAttachmentSize(item.size) : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </DialogTitle>
            }
            nav={
              items.length > 1 ? (
                <>
                  <button
                    type="button"
                    className="cab-lb-btn cab-lb-nav"
                    data-side="prev"
                    aria-label={t('workbench.material.previousImage')}
                    aria-disabled={index === 0}
                    onClick={() => go(-1)}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <button
                    type="button"
                    className="cab-lb-btn cab-lb-nav"
                    data-side="next"
                    aria-label={t('workbench.material.nextImage')}
                    aria-disabled={index === items.length - 1}
                    onClick={() => go(1)}
                  >
                    <ChevronRight size={16} />
                  </button>
                </>
              ) : null
            }
            onClose={() => onOpenKeyChange(null)}
          />
          <p
            className="cab-lb-cap"
            data-tone={item.captionTone}
            aria-live="polite"
            data-testid="workbench-image-preview-caption"
          >
            {caption}
          </p>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

/**
 * The image and its zoom. A new image opens fitted: the view resets when the
 * image changes, without remounting, so the toolbar and the prev/next button
 * that was just pressed keep focus.
 */
function ZoomableImage({
  item,
  title,
  nav,
  onClose,
}: {
  readonly item: ImagePreviewItem;
  readonly title: React.ReactNode;
  readonly nav: React.ReactNode;
  readonly onClose: () => void;
}) {
  const { t } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [view, setView] = useState<View>(FIT);
  const [viewOf, setViewOf] = useState(item.key);
  if (viewOf !== item.key) {
    setViewOf(item.key);
    setView(FIT);
  }
  /** The view as of the last render, for pointer handlers that run between renders. */
  const viewRef = useRef(view);
  useLayoutEffect(() => {
    viewRef.current = view;
  });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{
    readonly view: View;
    readonly distance: number;
    readonly mid: { x: number; y: number };
  } | null>(null);
  const [panning, setPanning] = useState(false);

  /** Keep the picture over the stage: it may not be dragged off past its own edges. */
  const clamp = useCallback((next: View): View => {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next.scale));
    const stage = stageRef.current;
    const image = imageRef.current;
    if (scale === MIN_SCALE || !stage || !image) return { scale, x: 0, y: 0 };
    const maxX = Math.max(0, (image.offsetWidth * scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (image.offsetHeight * scale - stage.clientHeight) / 2);
    return {
      scale,
      x: Math.min(maxX, Math.max(-maxX, next.x)),
      y: Math.min(maxY, Math.max(-maxY, next.y)),
    };
  }, []);

  /** Zoom by `factor` keeping the point `at` (stage coordinates from its centre) still. */
  const zoomAt = useCallback(
    (from: View, factor: number, at: { x: number; y: number } = { x: 0, y: 0 }) => {
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, from.scale * factor));
      const ratio = scale / from.scale;
      return clamp({
        scale,
        x: at.x - (at.x - from.x) * ratio,
        y: at.y - (at.y - from.y) * ratio,
      });
    },
    [clamp],
  );

  const fromCentre = useCallback((clientX: number, clientY: number) => {
    const rect = stageRef.current!.getBoundingClientRect();
    return { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 };
  }, []);

  // The wheel (and a trackpad pinch, which arrives as a wheel with ctrlKey)
  // zooms. Native and non-passive: React's wheel listener cannot cancel the
  // page zoom a pinch would otherwise do.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const pixels = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      const factor = Math.exp(-pixels * (event.ctrlKey ? 0.01 : 0.0015));
      setView((current) => zoomAt(current, factor, fromCentre(event.clientX, event.clientY)));
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [zoomAt, fromCentre]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('button')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    gesture.current = null;
    if (pointers.current.size === 1 && viewRef.current.scale > MIN_SCALE) setPanning(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const last = pointers.current.get(event.pointerId);
    if (!last) return;
    const now = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, now);
    const points = [...pointers.current.values()];
    if (points.length >= 2) {
      const [a, b] = points;
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = fromCentre((a.x + b.x) / 2, (a.y + b.y) / 2);
      if (!gesture.current) {
        gesture.current = { view: viewRef.current, distance, mid };
        return;
      }
      const start = gesture.current;
      const zoomed = zoomAt(start.view, distance / Math.max(1, start.distance), start.mid);
      setView(
        clamp({ ...zoomed, x: zoomed.x + mid.x - start.mid.x, y: zoomed.y + mid.y - start.mid.y }),
      );
      return;
    }
    if (viewRef.current.scale <= MIN_SCALE) return;
    setView((current) =>
      clamp({ ...current, x: current.x + now.x - last.x, y: current.y + now.y - last.y }),
    );
  };
  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    gesture.current = null;
    if (pointers.current.size === 0) setPanning(false);
  };

  const zoomed = view.scale > MIN_SCALE;
  return (
    <>
      <div className="cab-lb-top">
        {title}
        <button
          type="button"
          className="cab-lb-btn"
          aria-label={t('workbench.material.zoomOut')}
          title={t('workbench.material.zoomOut')}
          aria-disabled={!zoomed}
          onClick={() => setView((current) => zoomAt(current, 1 / STEP))}
          data-testid="workbench-image-zoom-out"
        >
          <ZoomOut size={16} />
        </button>
        <span className="cab-lb-zoom" data-testid="workbench-image-zoom-level">
          {Math.round(view.scale * 100)}%
        </span>
        <button
          type="button"
          className="cab-lb-btn"
          aria-label={t('workbench.material.zoomIn')}
          title={t('workbench.material.zoomIn')}
          aria-disabled={view.scale >= MAX_SCALE}
          onClick={() => setView((current) => zoomAt(current, STEP))}
          data-testid="workbench-image-zoom-in"
        >
          <ZoomIn size={16} />
        </button>
        <button
          type="button"
          className="cab-lb-btn"
          aria-label={t('workbench.material.zoomReset')}
          title={t('workbench.material.zoomReset')}
          aria-disabled={!zoomed}
          onClick={() => setView(FIT)}
          data-testid="workbench-image-zoom-reset"
        >
          <RotateCcw size={16} />
        </button>
        <button
          type="button"
          className="cab-lb-btn"
          aria-label={t('workbench.material.closePreview')}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
      <div
        ref={stageRef}
        className="cab-lb-stage"
        data-zoomed={zoomed}
        data-panning={panning}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <img
          ref={imageRef}
          src={item.src}
          alt={item.name}
          draggable={false}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        />
        {nav}
      </div>
    </>
  );
}
