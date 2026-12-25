'use client';

/**
 * The composer's attachment area, above the input of both workbench
 * composers (the home launch card and the conversation).
 *
 * Rows of 54px cards in the order the files were added: an image shows
 * itself (its width follows the picture, 54–96px) and opens large on click; a
 * document shows a tinted badge for its kind, its name (the extension always
 * kept) and one status line. A card changes state where it stands --
 * uploading, parsing, ready, upload failed, parse failed -- and every card can
 * be removed at any time from the one × in its corner, an upload still
 * running included. Past two rows the strip scrolls inside itself.
 *
 * A failed card says so in its own colour: rose for an upload that failed
 * (it holds the send), amber for a parse that failed (the file still goes).
 * Hover, focus or tap it for a one-line popover with the reason and, where it
 * can help, Retry or Re-parse. Below the strip are only notices about the
 * attachment cap or scrolling.
 *
 * Also here: the drag-and-drop wiring both composers share (the whole
 * composer is the drop target; it lights up and shows a slot for the files
 * after the last card; the cards keep their order and layout).
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent, FocusEvent, MouseEvent, PointerEvent, ReactNode } from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  ImagePlus,
  Layers,
  Maximize2,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { hostErrorText } from '@/lib/i18n/error-text';
import {
  attachmentImageSrc,
  visibleAttachments,
  type AttachmentSendBlock,
  type ComposerAttachment,
} from '@/lib/workbench/composer-attachments';
import {
  composerDragFileCount,
  composerFilesFromDrop,
  composerTransferHasFiles,
} from '@/lib/workbench/composer-file-transfer';
import { MAX_COMPOSER_MATERIALS } from '@/lib/workbench/material-upload-scheduling';
import type { ComposerMaterials } from './compose-extras';
import { MATERIAL_KINDS, materialKind } from './material-kind';
import {
  formatAttachmentSize,
  ImagePreviewDialog,
  type ImagePreviewItem,
} from './image-preview-dialog';
import './composer-attachments.css';

const CARD_HEIGHT = 54;
const IMAGE_MAX_WIDTH = 96;

/** An image card's width for a picture of this aspect ratio (54–96px at 54px high). */
export function imageCardWidth(ratio: number | undefined, height = CARD_HEIGHT): number {
  const wide = height * (ratio && Number.isFinite(ratio) ? ratio : 1);
  return Math.round(Math.min(IMAGE_MAX_WIDTH, Math.max(height, wide)));
}

/** A file name split so the extension survives truncation. */
function splitName(name: string): { base: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || name.length - dot > 9) return { base: name, ext: '' };
  return { base: name.slice(0, dot), ext: name.slice(dot) };
}

function isMediaMime(mime: string): boolean {
  return mime.startsWith('audio/') || mime.startsWith('video/');
}

type Extraction = ComposerMaterials['extraction'][string];

/** Where one card stands, as the card and its row say it. */
type CardState =
  | { readonly kind: 'uploading'; readonly percent: number }
  | {
      readonly kind: 'failed';
      readonly reason: string;
      readonly brief: string;
      readonly retryable: boolean;
      /** What the card says; that the upload failed when it is left out. */
      readonly label?: string;
    }
  | { readonly kind: 'parsing'; readonly media: boolean }
  | {
      readonly kind: 'parse-failed';
      readonly reason: string;
      /** A host's sentence, which has no brief wording: it wraps instead. */
      readonly whole?: true;
      /** The few words for a file no one can read, so nothing says it can still be sent. */
      readonly unreadable?: string;
    }
  | { readonly kind: 'ready' };

/** Why a file the host refused cannot be used: the host's sentence, or the general one. */
function refusedSentence(
  errorCode: string | undefined,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  return hostErrorText(t, errorCode) ?? t('workspace.knowledgeBase.failure.refused.description');
}

function cardState(
  entry: ComposerAttachment,
  extraction: Readonly<Record<string, Extraction>>,
  t: (key: string, values?: Record<string, unknown>) => string,
): CardState {
  if (entry.status === 'uploading') {
    return { kind: 'uploading', percent: Math.round(entry.progress * 100) };
  }
  if (entry.status === 'failed') {
    return {
      kind: 'failed',
      reason: entry.reason,
      brief: entry.brief ?? entry.reason,
      retryable: entry.retryable,
    };
  }
  const state = extraction[entry.material.materialId];
  const status = state?.status ?? entry.material.extractionStatus;
  if (status === 'pending' || status === 'running') {
    return { kind: 'parsing', media: isMediaMime(entry.mime) };
  }
  if (status === 'failed' && state?.reasonCode === 'refused') {
    const reason = refusedSentence(state.errorCode, t);
    const label = t('workspace.knowledgeBase.failure.refused.label');
    return { kind: 'failed', reason, brief: reason, label, retryable: false };
  }
  if (status === 'failed') {
    const host = hostErrorText(t, state?.errorCode)?.replace(/[\u3002.]$/u, '');
    if (host) return { kind: 'parse-failed', reason: host, whole: true };
    if (state?.reasonCode === 'file_unreadable') {
      return {
        kind: 'parse-failed',
        reason: t('workspace.knowledgeBase.failure.file_unreadable.description'),
        unreadable: t('workspace.knowledgeBase.failure.file_unreadable.label'),
      };
    }
    return {
      kind: 'parse-failed',
      reason: t(
        state?.reasonCode
          ? `workspace.knowledgeBase.failure.${state.reasonCode}.label`
          : 'workspace.knowledgeBase.status.failed',
      ),
    };
  }
  return { kind: 'ready' };
}

/** The card's own status line. */
function statusText(
  entry: ComposerAttachment,
  state: CardState,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  switch (state.kind) {
    case 'uploading':
      return t('toolbar.materialUploading', { percent: state.percent });
    case 'failed':
      return state.label ?? t('workbench.material.uploadFailedShort');
    case 'parse-failed':
      return t('workspace.knowledgeBase.status.failed');
    case 'parsing':
      return t(state.media ? 'workbench.material.transcribing' : 'workbench.material.parsing');
    case 'ready':
      return `${t(`workbench.material.kind.${materialKind(entry.mime, entry.name)}`)} · ${formatAttachmentSize(entry.size)}`;
  }
}

/** A failed card's one line in its popover: why, and for a parse, that the file still goes if it can be read. */
function failureLine(
  state: CardState,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  if (state.kind === 'failed') return state.reason;
  if (state.kind === 'parse-failed') {
    if (state.unreadable) return state.reason;
    return t('workbench.material.parseFailedSendable', { reason: state.reason });
  }
  return '';
}

/** The same line in a few words, for where the full one would wrap. */
function failureBrief(
  state: CardState,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  if (state.kind === 'failed') return state.brief;
  if (state.kind === 'parse-failed') {
    if (state.unreadable) return state.unreadable;
    return state.whole ? failureLine(state, t) : t('workbench.material.parseFailedBrief');
  }
  return '';
}

/**
 * The popover's one line. The full reason where it fits; where it would wrap
 * (a phone, a long translation) the brief wording takes its place on screen
 * and the full reason stays for screen readers. Still too wide, the popover
 * goes compact (smaller type, tighter spacing, the pill's icon dropped, its
 * label kept), and then an image's preview button steps out of the row
 * until it is focused (a second tap on the image also enlarges it). Only if
 * even that cannot fit does the line wrap, rather than lose words. Measured on the DOM after layout (and again on resize), before
 * the popover is painted; the level is set on the line and on the popover.
 */
function PopoverLine({ full, brief }: { full: string; brief: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const line = ref.current;
    if (!line) return;
    const fit = () => {
      const targets = [line, line.closest<HTMLElement>('.cab-pop')];
      const set = (level?: string) => {
        for (const el of targets) {
          if (!el) continue;
          if (level) el.dataset.fit = level;
          else delete el.dataset.fit;
        }
      };
      set();
      const levels = brief === full ? ['tight'] : ['brief', 'tight'];
      // An image's preview button is the last thing to give up its room: it
      // stays reachable by Tab and shows when focused.
      if (targets[1]?.querySelector('.cab-pop-view')) levels.push('peek');
      levels.push('wrap');
      for (const level of levels) {
        if (line.scrollWidth <= line.clientWidth) return;
        set(level);
      }
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [full, brief]);
  return (
    <span ref={ref} className="cab-pop-msg">
      <span className="cab-pop-full">{full}</span>
      {brief === full ? null : (
        <span className="cab-pop-brief" aria-hidden="true">
          {brief}
        </span>
      )}
    </span>
  );
}

export function ComposerAttachments({
  variant,
  materials,
  hidden,
  dropping,
  onFocusInput,
}: {
  readonly variant: 'home' | 'chat';
  readonly materials: Pick<
    ComposerMaterials,
    | 'attachments'
    | 'extraction'
    | 'notice'
    | 'dismissNotice'
    | 'removeAttachment'
    | 'retryFailed'
    | 'retryExtraction'
  >;
  /** A staged material the draft names inline (an `@` mention) has no card. */
  readonly hidden?: (materialId: string) => boolean;
  /**
   * Files are being dragged over the composer: how many (0 when the browser
   * does not say). A slot for them shows after the last card.
   */
  readonly dropping?: number | null;
  readonly onFocusInput: () => void;
}) {
  const { t } = useI18n();
  const { attachments, extraction, notice } = materials;
  const visible = visibleAttachments(attachments, hidden);
  const stripRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [spoken, setSpoken] = useState('');
  const uid = useId();

  const states = new Map(visible.map((entry) => [entry.id, cardState(entry, extraction, t)]));
  const failures = visible.filter((entry) => {
    const kind = states.get(entry.id)?.kind;
    return kind === 'failed' || kind === 'parse-failed';
  });
  // The newest card is in view: scroll the strip itself, never the page.
  const count = visible.length;
  const lastCount = useRef(count);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (strip && count > lastCount.current) strip.scrollTop = strip.scrollHeight;
    lastCount.current = count;
  }, [count]);

  // The drop slot comes into view at the end of the strip.
  const slot = dropping !== null && dropping !== undefined;
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (strip && slot) strip.scrollTop = strip.scrollHeight;
  }, [slot]);

  // "N attachments, scroll to see them all" only while the strip does scroll.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) {
      setOverflowing(false);
      return;
    }
    const measure = () => setOverflowing(strip.scrollHeight > strip.clientHeight + 2);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    for (const child of Array.from(strip.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [count]);

  const capText = notice
    ? t('workbench.material.capRefused', {
        count: notice.attempted,
        max: MAX_COMPOSER_MATERIALS,
        room: notice.room,
      })
    : '';
  useEffect(() => {
    if (capText) setSpoken(capText);
  }, [capText]);

  // A file that just failed is read out, as the toast it replaces was: its
  // card is not a live region (cards stay put while others change).
  const failureText = new Map(
    failures.map((entry) => [
      entry.id,
      `${entry.name}${t('workbench.material.listSeparator')}${failureLine(states.get(entry.id)!, t)}`,
    ]),
  );
  const failureKey = [...failureText.keys()].join('|');
  const announcedFailures = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const fresh = [...failureText.keys()].filter((id) => !announcedFailures.current.has(id));
    announcedFailures.current = new Set(failureText.keys());
    if (!fresh.length) return;
    // Cleared first, so the same sentence again (a retry that fails the same
    // way) is still a change for the screen reader.
    setSpoken('');
    const text = fresh.map((id) => failureText.get(id)).join('. ');
    const speak = setTimeout(() => setSpoken(text), 40);
    return () => clearTimeout(speak);
    // Once per change in which files have failed; the text is read as it is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failureKey]);

  /** Remove, then keep the keyboard where it was: the next card's remove, else the input. */
  const remove = useCallback(
    (id: string) => {
      const at = visible.findIndex((entry) => entry.id === id);
      materials.removeAttachment(id);
      requestAnimationFrame(() => {
        const buttons = stripRef.current?.querySelectorAll<HTMLButtonElement>('[data-cab-rm]');
        const target = buttons?.[Math.min(at, (buttons?.length ?? 0) - 1)];
        if (target) target.focus();
        else onFocusInput();
      });
    },
    [visible, materials, onFocusInput],
  );

  const images: (ImagePreviewItem & { readonly id: string })[] = [];
  for (const entry of visible) {
    const src = attachmentImageSrc(entry);
    if (!src) continue;
    const state = states.get(entry.id)!;
    images.push({
      id: entry.id,
      key: entry.id,
      src,
      name: entry.name,
      size: entry.size,
      ...(state.kind === 'uploading'
        ? { caption: t('workbench.material.previewUploading', { percent: state.percent }) }
        : entry.status === 'failed' && state.kind === 'failed'
          ? {
              caption: t('workbench.material.previewFailed', { reason: state.reason }),
              captionTone: 'error' as const,
            }
          : {}),
    });
  }

  if (visible.length === 0 && !notice && !slot) return null;
  return (
    <div className="cab" data-variant={variant} data-testid="workbench-attachments">
      {visible.length > 0 || slot ? (
        <div
          ref={stripRef}
          className="cab-strip"
          {...(visible.length > 0
            ? { role: 'list', 'aria-label': t('workbench.material.attachmentsLabel') }
            : {})}
          data-testid="workbench-attachment-strip"
        >
          {visible.map((entry) => (
            <AttachmentCard
              key={entry.id}
              entry={entry}
              state={states.get(entry.id)!}
              statusId={`${uid}-${entry.id}`}
              imageSrc={attachmentImageSrc(entry)}
              onPreview={() => setPreviewKey(entry.id)}
              onRemove={() => remove(entry.id)}
              onRetry={
                entry.status === 'failed' && entry.retryable
                  ? () => materials.retryFailed(entry.id)
                  : states.get(entry.id)?.kind === 'parse-failed' && entry.status === 'staged'
                    ? () => materials.retryExtraction(entry.material.materialId)
                    : undefined
              }
            />
          ))}
          {slot ? (
            <div className="cab-slot" aria-hidden="true" data-testid="workbench-drop-slot">
              <Plus strokeWidth={2.4} />
              {dropping ? (
                <span>
                  {dropping === 1
                    ? t('workbench.material.dropSlotOne')
                    : t('workbench.material.dropSlot', { count: dropping })}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <div
        className="cab-notes"
        data-testid="workbench-attachment-notes"
        hidden={!notice && !overflowing}
      >
        {notice ? (
          <div className="cab-row" data-tone="error" data-testid="workbench-attachment-cap">
            <AlertCircle className="cab-lead" aria-hidden="true" />
            <span className="cab-msg" data-wrap="true">
              {capText}
            </span>
            <span className="cab-acts">
              <button
                type="button"
                className="cab-act"
                onClick={() => {
                  materials.dismissNotice();
                  onFocusInput();
                }}
              >
                {t('workbench.material.dismissNotice')}
              </button>
            </span>
          </div>
        ) : null}
        {overflowing ? (
          <div className="cab-row">
            <Layers className="cab-lead" aria-hidden="true" />
            <span className="cab-msg" data-wrap="true">
              {t('workbench.material.scrollForMore', { count: visible.length })}
            </span>
          </div>
        ) : null}
      </div>
      <p className="sr-only" aria-live="polite">
        {spoken}
      </p>
      <ImagePreviewDialog
        items={images}
        openKey={previewKey}
        onOpenKeyChange={setPreviewKey}
        returnFocus={onFocusInput}
      />
    </div>
  );
}

/** The one sentence for why a send has to wait. */
export function blockSentence(
  block: AttachmentSendBlock,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  if (block.kind === 'refused') return refusedSentence(block.errorCode, t);
  return block.kind === 'failed'
    ? t('workbench.material.blockedFailed', { count: block.count })
    : t('workbench.material.blockedUploading', { count: block.count });
}

/** A progress ring: the share sent so far, drawn clockwise from the top. */
function ProgressRing({
  value,
  size,
  stroke,
  className,
  children,
}: {
  readonly value: number;
  readonly size: number;
  readonly stroke: number;
  readonly className: string;
  readonly children?: ReactNode;
}) {
  const radius = (size - stroke) / 2;
  const length = 2 * Math.PI * radius;
  return (
    <span className={className} aria-hidden="true">
      <svg className="cab-ring-svg" width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle
          className="cab-ring-track"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          strokeWidth={stroke}
        />
        <circle
          className="cab-ring-value"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          strokeWidth={stroke}
          strokeDasharray={length}
          strokeDashoffset={length * (1 - Math.min(1, Math.max(0, value)))}
        />
      </svg>
      {children}
    </span>
  );
}

/** "Uploading 42%" with the number set apart, in any language's word order. */
function withPercent(text: string): ReactNode {
  const match = /^(.*?)(\d+\s?%)(.*)$/.exec(text);
  if (!match) return text;
  return (
    <>
      {match[1]}
      <strong className="cab-pct">{match[2]}</strong>
      {match[3]}
    </>
  );
}

/**
 * Hover (a mouse), focus or tap opens a failed card's popover. A hover only
 * peeks: it closes when the pointer leaves the card and the popover, unless
 * the keyboard is inside them. Enter or Space on the card moves the keyboard
 * into the popover; Tab out of it goes on to the card's ×, Shift+Tab back to
 * the card, Escape closes it on the card.
 */
function useFailurePopover() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Escape from inside the popover hands the keyboard back to the card, which must not reopen it. */
  const backToCard = useRef(false);
  const returning = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);

  const keyboardInside = () => {
    const active = document.activeElement;
    return (
      !!active && (!!triggerRef.current?.contains(active) || !!contentRef.current?.contains(active))
    );
  };
  const later = (next: boolean, delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (next || !keyboardInside()) setOpen(next);
    }, delay);
  };
  const enter = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse') later(true, 120);
  };
  const leave = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse') later(false, 160);
  };

  return {
    open,
    triggerRef,
    contentRef,
    onOpenChange: (next: boolean) => {
      clearTimeout(timer.current);
      setOpen(next);
    },
    trigger: {
      onPointerEnter: enter,
      onPointerLeave: leave,
      onFocus: () => {
        clearTimeout(timer.current);
        if (returning.current) {
          returning.current = false;
          return;
        }
        setOpen(true);
      },
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (!contentRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false);
      },
      onClick: (event: MouseEvent<HTMLElement>) => {
        // Opened, never toggled shut: a hover may already have opened it.
        event.preventDefault();
        clearTimeout(timer.current);
        setOpen(true);
        // A click from the keyboard (Enter, Space) takes the keyboard along.
        if (event.detail === 0) {
          requestAnimationFrame(() => {
            // Unless the keyboard has moved on meanwhile.
            if (document.activeElement !== triggerRef.current) return;
            contentRef.current?.querySelector('button')?.focus();
          });
        }
      },
    },
    content: {
      onPointerEnter: () => clearTimeout(timer.current),
      onPointerLeave: leave,
      onOpenAutoFocus: (event: Event) => event.preventDefault(),
      onEscapeKeyDown: () => {
        backToCard.current = !!contentRef.current?.contains(document.activeElement);
      },
      onCloseAutoFocus: (event: Event) => {
        if (backToCard.current) {
          // Radix focuses the card right after this; the flag only spans that focus.
          returning.current = true;
          requestAnimationFrame(() => {
            returning.current = false;
          });
        } else {
          event.preventDefault();
        }
        backToCard.current = false;
      },
    },
  };
}

function AttachmentCard({
  entry,
  state,
  statusId,
  imageSrc,
  onPreview,
  onRemove,
  onRetry,
}: {
  readonly entry: ComposerAttachment;
  readonly state: CardState;
  readonly statusId: string;
  readonly imageSrc: string | undefined;
  readonly onPreview: () => void;
  readonly onRemove: () => void;
  readonly onRetry?: () => void;
}) {
  const { t } = useI18n();
  const [fresh, setFresh] = useState(true);
  const [ratio, setRatio] = useState<number | undefined>(undefined);
  /** The library original could not be shown: the card falls back to a document card. */
  const [broken, setBroken] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const {
    open,
    onOpenChange,
    triggerRef,
    contentRef,
    trigger: triggerProps,
    content: contentProps,
  } = useFailurePopover();
  // Whether the popover was already open when the pointer went down: the
  // press itself focuses the card, and focus opens the popover.
  const openAtPress = useRef(false);
  useEffect(() => {
    const timer = setTimeout(() => setFresh(false), 900);
    return () => clearTimeout(timer);
  }, []);

  const image = imageSrc && !broken ? imageSrc : undefined;
  const text = statusText(entry, state, t);
  const failed = state.kind === 'failed' || state.kind === 'parse-failed';
  const line = failureLine(state, t);
  const progress = state.kind === 'uploading' ? state.percent / 100 : 1;
  const title = failed
    ? undefined
    : `${entry.name} · ${state.kind === 'ready' ? t('toolbar.materialReady') : text}`;
  const { base, ext } = splitName(entry.name);
  const fileKind = materialKind(entry.mime, entry.name);
  const { Icon } = MATERIAL_KINDS[fileKind];

  const retry = () => {
    onRetry?.();
    // The popover goes with the failure; the keyboard stays on this card.
    requestAnimationFrame(() =>
      cardRef.current?.querySelector<HTMLButtonElement>('[data-cab-rm]')?.focus(),
    );
  };

  const DocumentMain = failed ? 'button' : 'div';
  const main = image ? (
    <button
      type="button"
      className="cab-main"
      title={title}
      aria-label={
        failed ? `${entry.name} · ${text}` : t('workbench.material.preview', { name: entry.name })
      }
      aria-describedby={statusId}
      onClick={failed ? undefined : onPreview}
      data-testid="workbench-attachment-preview"
    >
      <img
        alt=""
        src={image}
        draggable={false}
        onLoad={(event) => {
          const img = event.currentTarget;
          if (img.naturalHeight) setRatio(img.naturalWidth / img.naturalHeight);
        }}
        onError={() => setBroken(true)}
      />
      {state.kind === 'uploading' ? (
        <span className="cab-scrim" aria-hidden="true">
          <ProgressRing value={progress} size={24} stroke={2.5} className="cab-ring" />
        </span>
      ) : state.kind === 'failed' ? (
        <span className="cab-scrim" aria-hidden="true">
          <span className="cab-alert" data-size="lg">
            !
          </span>
        </span>
      ) : null}
      <span className="cab-prog" style={{ width: `${progress * 100}%` }} aria-hidden="true" />
      <span className="sr-only" id={statusId}>
        {failed ? line : state.kind === 'ready' ? t('toolbar.materialReady') : text}
      </span>
    </button>
  ) : (
    <DocumentMain
      className="cab-main"
      title={title}
      {...(failed ? { type: 'button' as const, 'aria-describedby': statusId } : {})}
    >
      {state.kind === 'uploading' ? (
        <ProgressRing value={progress} size={34} stroke={2.5} className="cab-ring">
          <ArrowUp className="cab-ring-ico" aria-hidden="true" />
        </ProgressRing>
      ) : (
        <span className="cab-file" aria-hidden="true">
          <Icon className="cab-file-ico" />
          {state.kind === 'failed' ? <span className="cab-alert">!</span> : null}
        </span>
      )}
      <span className="cab-txt">
        <span className="cab-nm">
          <span className="cab-nm-base">{base}</span>
          {ext ? <span className="cab-nm-ext">{ext}</span> : null}
        </span>
        <span className="cab-meta">
          {state.kind === 'parsing' ? <span className="cab-spin" aria-hidden="true" /> : null}
          {state.kind === 'parse-failed' ? (
            <AlertTriangle className="cab-meta-ico" aria-hidden="true" />
          ) : null}
          <span>{state.kind === 'uploading' ? withPercent(text) : text}</span>
        </span>
      </span>
      {failed ? (
        <span className="sr-only" id={statusId}>
          {line}
        </span>
      ) : null}
    </DocumentMain>
  );

  return (
    <div
      ref={cardRef}
      role="listitem"
      className="cab-card"
      data-kind={image ? 'image' : 'doc'}
      data-file-kind={fileKind}
      data-status={state.kind}
      data-new={fresh}
      data-testid="workbench-attachment"
      style={image ? { width: imageCardWidth(ratio) } : undefined}
    >
      {failed ? (
        <PopoverPrimitive.Root open={open} onOpenChange={onOpenChange}>
          <PopoverPrimitive.Trigger
            asChild
            ref={triggerRef}
            {...triggerProps}
            onPointerDown={() => {
              openAtPress.current = open;
            }}
            onClick={(event: MouseEvent<HTMLElement>) => {
              // A pointer click on a failed image whose popover was already
              // open before the press (hover opened it, or an earlier tap did)
              // enlarges it, as a click on a ready image does. The keyboard
              // keeps going into the popover, where the preview button is.
              const wasOpen = openAtPress.current;
              openAtPress.current = false;
              if (image && wasOpen && event.detail !== 0) {
                event.preventDefault();
                onOpenChange(false);
                onPreview();
                return;
              }
              triggerProps.onClick(event);
            }}
          >
            {main}
          </PopoverPrimitive.Trigger>
          <PopoverPrimitive.Portal>
            <PopoverPrimitive.Content
              ref={contentRef}
              side="top"
              align="center"
              // Radix adds the arrow element's measured size (10px) to this, so
              // the popover sits 10px above the card with the arrow in between.
              sideOffset={0}
              collisionPadding={12}
              className="cab-pop"
              data-tone={state.kind === 'failed' ? 'error' : 'warn'}
              data-testid="workbench-attachment-reason"
              {...contentProps}
              onKeyDown={(event) => {
                if (event.key !== 'Tab') return;
                // Between the popover's own buttons Tab moves as usual; past
                // them it goes back to the card, or on to the card's ×.
                const actions = Array.from(
                  contentRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [],
                );
                const at = actions.indexOf(document.activeElement as HTMLButtonElement);
                if (event.shiftKey ? at > 0 : at >= 0 && at < actions.length - 1) return;
                event.preventDefault();
                if (event.shiftKey) {
                  triggerRef.current?.focus();
                } else {
                  onOpenChange(false);
                  cardRef.current?.querySelector<HTMLButtonElement>('[data-cab-rm]')?.focus();
                }
              }}
            >
              {state.kind === 'failed' ? (
                <AlertCircle className="cab-pop-ico" aria-hidden="true" />
              ) : (
                <AlertTriangle className="cab-pop-ico" aria-hidden="true" />
              )}
              <PopoverLine full={line} brief={failureBrief(state, t)} />
              {onRetry || image ? <span className="cab-pop-sep" aria-hidden="true" /> : null}
              {onRetry ? (
                <>
                  <button
                    type="button"
                    className="cab-pop-act"
                    aria-label={t(
                      state.kind === 'parse-failed'
                        ? 'workbench.material.retryParseNamed'
                        : 'workbench.material.retryUpload',
                      { name: entry.name },
                    )}
                    onClick={retry}
                    data-testid="workbench-attachment-retry"
                  >
                    <RotateCcw aria-hidden="true" />
                    {t(
                      state.kind === 'parse-failed'
                        ? 'workbench.material.retryParse'
                        : 'toolbar.materialRetry',
                    )}
                  </button>
                </>
              ) : null}
              {image ? (
                // A failed image can still be enlarged, as a ready one can.
                <button
                  type="button"
                  className="cab-pop-view"
                  aria-label={t('workbench.material.preview', { name: entry.name })}
                  title={t('workbench.material.preview', { name: entry.name })}
                  onClick={() => {
                    onOpenChange(false);
                    onPreview();
                  }}
                  data-testid="workbench-attachment-reason-preview"
                >
                  <Maximize2 aria-hidden="true" />
                </button>
              ) : null}
              <PopoverPrimitive.Arrow asChild width={14} height={7}>
                <span className="cab-pop-arrow" />
              </PopoverPrimitive.Arrow>
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
      ) : (
        main
      )}
      <button
        type="button"
        className="cab-rm"
        data-cab-rm=""
        aria-label={t('workbench.material.remove', { name: entry.name })}
        onClick={onRemove}
        data-testid="workbench-attachment-remove"
      >
        <X strokeWidth={2.4} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * The composer as a drop target for files of any type. The whole composer
 * takes the drop; while files are over it, it lights up, its top edge says
 * so, and a slot for them shows after the last card (the cards keep their
 * order and layout; a composer that grows upward may move the strip as a
 * whole when the slot starts a new row). The highlight goes when the files
 * leave, the drag is cancelled (Escape) or the drop lands. While materials are
 * offered, a drop of files on the composer is taken from the browser -- it
 * would otherwise open the file in place of the page -- even while the
 * composer cannot take them (a send in progress).
 */
export function useComposerFileDrop({
  enabled,
  disabled = false,
  onFiles,
}: {
  /** Materials are offered at all; otherwise the composer is not a drop target. */
  readonly enabled: boolean;
  /** The composer cannot take files right now (sending). */
  readonly disabled?: boolean;
  readonly onFiles: (files: File[]) => void;
}) {
  /**
   * The elements inside the composer the drag is over. A set rather than an
   * enter/leave count: an element removed from under the pointer (a card
   * re-rendering) never gets its dragleave, so a count would stay up and the
   * highlight would stick. An element no longer in the document is dropped
   * on every drag event, dragover included (it fires continuously).
   */
  const over = useRef(new Set<Node>());
  const [dragging, setDragging] = useState(false);
  /** How many files the drag carries, for the drop slot (0: not told). */
  const [count, setCount] = useState(0);
  const settle = useCallback(() => {
    for (const node of over.current) if (!node.isConnected) over.current.delete(node);
    setDragging(over.current.size > 0);
  }, []);
  const end = useCallback(() => {
    over.current.clear();
    setDragging(false);
  }, []);

  // A cancelled drag (Escape) fires dragleave at the element under the
  // pointer; a drop or drag end elsewhere on the page ends it here too.
  useEffect(() => {
    if (!dragging) return;
    window.addEventListener('dragend', end);
    window.addEventListener('drop', end);
    return () => {
      window.removeEventListener('dragend', end);
      window.removeEventListener('drop', end);
    };
  }, [dragging, end]);

  const carriesFiles = (event: DragEvent) =>
    enabled && !!event.dataTransfer && composerTransferHasFiles(event.dataTransfer);

  const active = dragging && enabled && !disabled;
  return {
    // A composer that stops taking files (a send starts) stops lighting up.
    dragging: active,
    /** While lit: how many files are over it (0 when the browser does not say); else null. */
    fileCount: active ? count : null,
    handlers: {
      onDragEnter: (event: DragEvent<HTMLElement>) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        if (event.target instanceof Node) over.current.add(event.target);
        setCount(composerDragFileCount(event.dataTransfer));
        settle();
      },
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
        setCount(composerDragFileCount(event.dataTransfer));
        settle();
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!carriesFiles(event)) return;
        if (event.target instanceof Node) over.current.delete(event.target);
        settle();
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        end();
        if (disabled) return;
        const files = composerFilesFromDrop(event.dataTransfer);
        if (files.length) onFiles(files);
      },
    },
  };
}

/** The label on the composer's top edge while files are over it. */
export function ComposerDropLabel() {
  const { t } = useI18n();
  return (
    <span className="cab-drop-label" aria-hidden="true" data-testid="workbench-drop-label">
      <ImagePlus size={14} strokeWidth={2.2} />
      {t('workbench.material.dropHint')}
    </span>
  );
}
