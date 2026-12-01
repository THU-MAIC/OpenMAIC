'use client';

/**
 * The composer's attachment area, above the input of both workbench
 * composers (the home launch card and the conversation).
 *
 * One row of 52px cards in the order the files were added: an image shows
 * itself (its width follows the picture, 52–96px) and opens large on click; a
 * document shows its kind icon, its name (the extension always kept) and one
 * status line. A card changes state where it stands -- uploading, parsing,
 * ready, failed -- and every card can be removed at any time, an upload still
 * running included. Past two rows the strip scrolls inside itself.
 *
 * Under the strip, one row per failed file says why, with that file's own
 * actions (retry when sending it again can help, remove always); then why a
 * send has to wait, and a batch the per-message cap refused. Failures are
 * said here, not in a toast.
 *
 * Also here: the drag-and-drop wiring both composers share (the whole
 * composer is the drop target; it lights up, and nothing inside it moves).
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { AlertCircle, Clock3, Layers, Upload, X } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import {
  attachmentImageSrc,
  visibleAttachments,
  type AttachmentSendBlock,
  type ComposerAttachment,
} from '@/lib/workbench/composer-attachments';
import {
  composerFilesFromDrop,
  composerTransferHasFiles,
} from '@/lib/workbench/composer-file-transfer';
import { MAX_COMPOSER_MATERIALS } from '@/lib/workbench/material-upload-scheduling';
import type { ComposerMaterials } from './compose-extras';
import { MaterialKindIcon, materialKind } from './material-kind';
import {
  formatAttachmentSize,
  ImagePreviewDialog,
  type ImagePreviewItem,
} from './image-preview-dialog';
import './composer-attachments.css';

/** How many failure rows show before the rest fold behind "show the rest". */
const FAILURE_ROWS_SHOWN = 3;
const CARD_HEIGHT = 52;
const IMAGE_MAX_WIDTH = 96;

/** An image card's width for a picture of this aspect ratio (52–96px at 52px high). */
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
  | { readonly kind: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'parsing'; readonly media: boolean }
  | { readonly kind: 'parse-failed'; readonly reason: string }
  | { readonly kind: 'ready' };

function cardState(
  entry: ComposerAttachment,
  extraction: Readonly<Record<string, Extraction>>,
  t: (key: string, values?: Record<string, unknown>) => string,
): CardState {
  if (entry.status === 'uploading') {
    return { kind: 'uploading', percent: Math.round(entry.progress * 100) };
  }
  if (entry.status === 'failed') {
    return { kind: 'failed', reason: entry.reason, retryable: entry.retryable };
  }
  const state = extraction[entry.material.materialId];
  const status = state?.status ?? entry.material.extractionStatus;
  if (status === 'pending' || status === 'running') {
    return { kind: 'parsing', media: isMediaMime(entry.mime) };
  }
  if (status === 'failed') {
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

function statusText(
  entry: ComposerAttachment,
  state: CardState,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  switch (state.kind) {
    case 'uploading':
      return t('toolbar.materialUploading', { percent: state.percent });
    case 'failed':
    case 'parse-failed':
      return state.reason;
    case 'parsing':
      return t(
        state.media
          ? 'workbench.material.uploadedTranscribing'
          : 'workbench.material.uploadedParsing',
      );
    case 'ready':
      return `${t(`workbench.material.kind.${materialKind(entry.mime, entry.name)}`)} · ${formatAttachmentSize(entry.size)}`;
  }
}

export function ComposerAttachments({
  variant,
  materials,
  hidden,
  nudge,
  notesId,
  onFocusInput,
}: {
  readonly variant: 'home' | 'chat';
  readonly materials: Pick<
    ComposerMaterials,
    | 'attachments'
    | 'extraction'
    | 'notice'
    | 'dismissNotice'
    | 'sendBlock'
    | 'removeAttachment'
    | 'retryFailed'
    | 'retryExtraction'
  >;
  /** A staged material the draft names inline (an `@` mention) has no card. */
  readonly hidden?: (materialId: string) => boolean;
  /** Bumped when a send was refused for the attachments: the reason shakes and is read out. */
  readonly nudge: number;
  /** The notes' id, for the send button's `aria-describedby`. */
  readonly notesId: string;
  readonly onFocusInput: () => void;
}) {
  const { t } = useI18n();
  const { attachments, extraction, notice, sendBlock } = materials;
  const visible = visibleAttachments(attachments, hidden);
  const stripRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [nudging, setNudging] = useState(false);
  const [spoken, setSpoken] = useState('');
  const uid = useId();

  const states = new Map(visible.map((entry) => [entry.id, cardState(entry, extraction, t)]));
  const failures = visible.filter((entry) => {
    const kind = states.get(entry.id)?.kind;
    return kind === 'failed' || kind === 'parse-failed';
  });
  const foldFailures = failures.length > FAILURE_ROWS_SHOWN;
  useEffect(() => {
    if (!foldFailures) setExpanded(false);
  }, [foldFailures]);

  // The newest card is in view: scroll the strip itself, never the page.
  const count = visible.length;
  const lastCount = useRef(count);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (strip && count > lastCount.current) strip.scrollTop = strip.scrollHeight;
    lastCount.current = count;
  }, [count]);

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

  const blockText = sendBlock ? blockSentence(sendBlock, t) : '';
  useEffect(() => {
    if (nudge === 0) return;
    setNudging(true);
    setSpoken('');
    const speak = setTimeout(() => setSpoken(blockText), 40);
    const settle = setTimeout(() => setNudging(false), 500);
    return () => {
      clearTimeout(speak);
      clearTimeout(settle);
    };
    // Once per refused send; the sentence is read as it is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nudge]);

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
  // row is not a live region (rows stay put while others change).
  const failureText = new Map(
    failures.map((entry) => {
      const state = states.get(entry.id)!;
      const reason = state.kind === 'failed' || state.kind === 'parse-failed' ? state.reason : '';
      return [entry.id, `${entry.name}${t('workbench.material.listSeparator')}${reason}`];
    }),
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
        : state.kind === 'failed'
          ? {
              caption: t('workbench.material.previewFailed', { reason: state.reason }),
              captionTone: 'error' as const,
            }
          : {}),
    });
  }

  const showWait = sendBlock?.kind === 'uploading';
  if (visible.length === 0 && !notice) return null;
  return (
    <div className="cab" data-variant={variant} data-testid="workbench-attachments">
      {visible.length > 0 ? (
        <div
          ref={stripRef}
          className="cab-strip"
          role="list"
          aria-label={t('workbench.material.attachmentsLabel')}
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
            />
          ))}
        </div>
      ) : null}
      <div
        id={notesId}
        className="cab-notes"
        data-nudge={nudging}
        data-testid="workbench-attachment-notes"
        hidden={failures.length === 0 && !notice && !showWait && !overflowing}
      >
        {failures.map((entry, index) => {
          const state = states.get(entry.id)!;
          const retry =
            state.kind === 'failed' && state.retryable
              ? {
                  label: t('toolbar.materialRetry'),
                  aria: t('workbench.material.retryUpload', { name: entry.name }),
                  run: () => materials.retryFailed(entry.id),
                }
              : state.kind === 'parse-failed' && entry.status === 'staged'
                ? {
                    label: t('workbench.material.retryParse'),
                    aria: t('workbench.material.retryParseNamed', { name: entry.name }),
                    run: () => materials.retryExtraction(entry.material.materialId),
                  }
                : null;
          return (
            <div
              key={entry.id}
              className="cab-row"
              data-tone="error"
              data-testid="workbench-attachment-failure"
              hidden={index >= FAILURE_ROWS_SHOWN && !expanded}
            >
              <AlertCircle className="cab-lead" aria-hidden="true" />
              <span className="cab-msg">
                <b>{entry.name}</b>
                <span>
                  {state.kind === 'failed' || state.kind === 'parse-failed' ? state.reason : ''}
                </span>
              </span>
              <span className="cab-acts">
                {retry ? (
                  <button
                    type="button"
                    className="cab-act"
                    aria-label={retry.aria}
                    onClick={retry.run}
                    data-testid="workbench-attachment-retry"
                  >
                    {retry.label}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="cab-act"
                  data-tone="danger"
                  aria-label={t('workbench.material.remove', { name: entry.name })}
                  onClick={() => remove(entry.id)}
                  data-testid="workbench-attachment-remove-failed"
                >
                  {t('workbench.material.removeAction')}
                </button>
              </span>
            </div>
          );
        })}
        {foldFailures ? (
          <div className="cab-row" data-tone="error">
            <AlertCircle className="cab-lead" aria-hidden="true" />
            <span className="cab-msg">
              {expanded
                ? t('workbench.material.failedTotal', { count: failures.length })
                : t('workbench.material.failedMore', {
                    count: failures.length - FAILURE_ROWS_SHOWN,
                  })}
            </span>
            <span className="cab-acts">
              <button
                type="button"
                className="cab-act"
                aria-expanded={expanded}
                onClick={() => setExpanded((open) => !open)}
              >
                {t(expanded ? 'workbench.material.showFewer' : 'workbench.material.showRest')}
              </button>
            </span>
          </div>
        ) : null}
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
        {showWait ? (
          <div className="cab-row" data-testid="workbench-attachment-wait">
            <Clock3 className="cab-lead" aria-hidden="true" />
            <span className="cab-msg" data-wrap="true">
              {blockText}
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
  return block.kind === 'failed'
    ? t('workbench.material.blockedFailed', { count: block.count })
    : t('workbench.material.blockedUploading', { count: block.count });
}

function AttachmentCard({
  entry,
  state,
  statusId,
  imageSrc,
  onPreview,
  onRemove,
}: {
  readonly entry: ComposerAttachment;
  readonly state: CardState;
  readonly statusId: string;
  readonly imageSrc: string | undefined;
  readonly onPreview: () => void;
  readonly onRemove: () => void;
}) {
  const { t } = useI18n();
  const [fresh, setFresh] = useState(true);
  const [ratio, setRatio] = useState<number | undefined>(undefined);
  /** The library original could not be shown: the card falls back to a document card. */
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setFresh(false), 900);
    return () => clearTimeout(timer);
  }, []);

  const image = imageSrc && !broken ? imageSrc : undefined;
  const text = statusText(entry, state, t);
  const failed = state.kind === 'failed' || state.kind === 'parse-failed';
  const progress = state.kind === 'uploading' ? state.percent / 100 : 1;
  const title = `${entry.name} · ${state.kind === 'ready' ? t('toolbar.materialReady') : text}`;
  const { base, ext } = splitName(entry.name);

  return (
    <div
      role="listitem"
      className="cab-card"
      data-kind={image ? 'image' : 'doc'}
      data-status={failed ? 'failed' : state.kind}
      data-new={fresh}
      data-testid="workbench-attachment"
      style={image ? { width: imageCardWidth(ratio) } : undefined}
    >
      {image ? (
        <button
          type="button"
          className="cab-main"
          title={title}
          aria-label={t('workbench.material.preview', { name: entry.name })}
          aria-describedby={statusId}
          onClick={onPreview}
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
            <span className="cab-strip-pct" aria-hidden="true">
              {state.percent}%
            </span>
          ) : null}
          <span className="cab-badge" aria-hidden="true">
            <AlertCircle size={10} strokeWidth={3} />
          </span>
          <span className="cab-prog" style={{ width: `${progress * 100}%` }} aria-hidden="true" />
          <span className="sr-only" id={statusId}>
            {state.kind === 'ready' ? t('toolbar.materialReady') : text}
          </span>
        </button>
      ) : (
        <div className="cab-main" title={title}>
          <MaterialKindIcon mime={entry.mime} name={entry.name} className="cab-kico" />
          <span className="cab-txt">
            <span className="cab-nm">
              <span className="cab-nm-base">{base}</span>
              {ext ? <span className="cab-nm-ext">{ext}</span> : null}
            </span>
            <span className="cab-meta" id={statusId}>
              {state.kind === 'parsing' ? <span className="cab-dot" aria-hidden="true" /> : null}
              <span>{text}</span>
            </span>
          </span>
          <span className="cab-prog" style={{ width: `${progress * 100}%` }} aria-hidden="true" />
        </div>
      )}
      <button
        type="button"
        className="cab-rm"
        data-cab-rm=""
        aria-label={t('workbench.material.remove', { name: entry.name })}
        onClick={onRemove}
        data-testid="workbench-attachment-remove"
      >
        <X size={9} strokeWidth={2.8} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * The composer as a drop target for files of any type. The whole composer
 * takes the drop; while files are over it, it lights up and its top edge says
 * so, and nothing inside it moves. The highlight goes when the files leave,
 * the drag is cancelled (Escape) or the drop lands. While materials are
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

  return {
    // A composer that stops taking files (a send starts) stops lighting up.
    dragging: dragging && enabled && !disabled,
    handlers: {
      onDragEnter: (event: DragEvent<HTMLElement>) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        if (event.target instanceof Node) over.current.add(event.target);
        settle();
      },
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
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
      <Upload size={13} strokeWidth={2.2} />
      {t('workbench.material.dropHint')}
    </span>
  );
}
