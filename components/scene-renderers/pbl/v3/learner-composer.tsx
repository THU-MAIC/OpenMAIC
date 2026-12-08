'use client';
import { ArrowUp, LoaderCircle, Pause, PencilLine, Play, Square } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';
import { SpeechButton } from '@/components/audio/speech-button';
import { QuickReplyOptions } from '@/components/roundtable/speech-input';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

function fitMessageField(field: HTMLTextAreaElement) {
  field.style.height = 'auto';
  field.style.height = `${field.scrollHeight}px`;
}

/**
 * Where the learner writes to the role: the same box in the conversation and under the
 * companion's bubble. While the role has the floor its send button stops the reply instead.
 */
export function LearnerComposer({
  id,
  text,
  onTextChange,
  speechActive,
  onSpeechActiveChange,
  onSend,
  offerGuidedStart = false,
  busy = false,
  onStop,
  onResume,
  playback,
  stopDisabled = false,
  sending = false,
  disabled = false,
  blockedTitle,
  describedBy,
  voice = false,
  compact = false,
  avatar = false,
  classic = false,
  className,
}: {
  id: string;
  text: string;
  onTextChange: (update: React.SetStateAction<string>) => void;
  speechActive: boolean;
  onSpeechActiveChange: (active: boolean) => void;
  onSend: (message: string) => void | Promise<boolean>;
  offerGuidedStart?: boolean;
  /** The role is replying: the send button becomes the way to stop it. */
  busy?: boolean;
  onStop?: () => void;
  /** Resume the learner-stopped turn while the message field is empty. */
  onResume?: () => void;
  /** A completed host reply can still be arriving on this tab's playhead. */
  playback?: { paused: boolean; toggle: () => void };
  stopDisabled?: boolean;
  /** The learner's message is on its way. */
  sending?: boolean;
  /** Nothing can be sent now. */
  disabled?: boolean;
  /** Why not, said on the send button. */
  blockedTitle?: string;
  describedBy?: string;
  /** Offer speaking beside typing. */
  voice?: boolean;
  /** A shorter box, for under the bubble. */
  compact?: boolean;
  avatar?: boolean;
  /** The docked assistant's original box, kept where the role is not a companion. */
  classic?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const observeComposer = useCallback((field: HTMLTextAreaElement | null) => {
    composerRef.current = field;
    if (!field || typeof ResizeObserver === 'undefined') return;
    let lastWidth = 0;
    let frame = 0;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.borderBoxSize[0].inlineSize;
      if (width === lastWidth) return;
      lastWidth = width;
      cancelAnimationFrame(frame);
      if (width > 0) frame = requestAnimationFrame(() => fitMessageField(field));
    });
    observer.observe(field, { box: 'border-box' });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      composerRef.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    if (!avatar && composerRef.current) fitMessageField(composerRef.current);
  }, [text, avatar]);
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useLayoutEffect(() => () => clearTimeout(hoverTimer.current), []);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const resume = !busy && !text.trim() && !speechActive ? onResume : undefined;
  const delivery =
    !busy && !resume && !speechActive && (!text.trim() || disabled) ? playback : undefined;
  const pauseDelivery = delivery && !delivery.paused;
  const transportLabel = t(
    delivery
      ? pauseDelivery
        ? 'pblV3.assistant.pause'
        : 'pblV3.assistant.resume'
      : 'pblV3.resumeReply',
  );
  const expanded = !!text || speechActive || (!submitted && (hover || focus));
  const restingAction = !expanded && ((busy && !!onStop) || !!resume || !!delivery);
  const revealQuestion = () => {
    hoverTimer.current = undefined;
    setHover(true);
    setSubmitted(false);
  };
  const waitForPointerRest = () => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(revealQuestion, 160);
  };
  const send = async () => {
    if (disabled || busy || sending || speechActive || !text.trim()) return;
    const accepted = await onSend(text);
    if (avatar && accepted) setSubmitted(true);
  };
  const guidedStart = offerGuidedStart && !busy && !sending && (
    <div className="mb-1.5">
      <QuickReplyOptions
        labels={[t('pblV3.guideFromBeginning')]}
        disabled={disabled || speechActive}
        onPick={onSend}
        full
      />
    </div>
  );
  const voiceButton = voice && (
    <SpeechButton
      size="md"
      continuous
      className={classic ? undefined : 'rounded-full'}
      disabled={disabled || busy}
      onActiveChange={onSpeechActiveChange}
      onTranscription={(transcript) => {
        const said = transcript.trim();
        if (!said) return;
        onTextChange((draft) => (draft && !/\s$/.test(draft) ? `${draft} ${said}` : draft + said));
        composerRef.current?.focus();
      }}
    />
  );
  const action =
    busy && onStop ? (
      <button
        type="button"
        data-stop
        className={cn(
          'rounded-full bg-red-600 text-white hover:bg-red-700 disabled:opacity-40',
          classic ? 'p-2' : 'flex size-8 shrink-0 items-center justify-center',
        )}
        aria-label={t('pblV3.cancel')}
        title={t('pblV3.cancel')}
        disabled={stopDisabled}
        onClick={onStop}
      >
        <Square size={classic ? 15 : 12} className={classic ? undefined : 'fill-current'} />
      </button>
    ) : resume || delivery ? (
      <button
        type="button"
        data-resume-reply={resume ? true : undefined}
        data-narration-toggle={delivery ? true : undefined}
        className={cn(
          'rounded-full bg-primary text-primary-foreground disabled:opacity-40',
          classic ? 'p-2' : 'flex size-8 shrink-0 items-center justify-center',
        )}
        aria-label={transportLabel}
        disabled={!!resume && (disabled || sending)}
        title={resume && blockedTitle ? blockedTitle : transportLabel}
        aria-describedby={delivery ? undefined : describedBy}
        onClick={resume ?? delivery?.toggle}
      >
        {pauseDelivery ? (
          <Pause size={14} aria-hidden="true" />
        ) : (
          <Play size={14} aria-hidden="true" className="fill-current" />
        )}
      </button>
    ) : (
      <button
        type="button"
        className={cn(
          'rounded-full bg-primary text-primary-foreground transition-opacity disabled:opacity-40',
          classic ? 'p-2' : 'flex size-8 shrink-0 items-center justify-center',
        )}
        aria-label={t('pblV3.send')}
        aria-busy={sending}
        disabled={disabled || busy || speechActive || !text.trim()}
        title={blockedTitle}
        aria-describedby={describedBy}
        onClick={send}
      >
        {sending ? <LoaderCircle size={16} className="animate-spin" /> : <ArrowUp size={16} />}
      </button>
    );
  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };
  if (avatar)
    return (
      <div
        data-testid="pbl-avatar-composer"
        className="pbl-avatar-composer"
        data-expanded={expanded}
        data-resting-action={restingAction || undefined}
        onPointerEnter={(event) => {
          if (event.pointerType === 'touch' || restingAction) return;
          // When these two targets share the footer, crossing Ask on the way
          // to the stage action must leave the original action under the pointer.
          if (event.currentTarget.parentElement?.hasAttribute('data-has-next'))
            waitForPointerRest();
          else revealQuestion();
        }}
        onPointerMove={() => {
          if (hoverTimer.current !== undefined) waitForPointerRest();
        }}
        onPointerLeave={() => {
          clearTimeout(hoverTimer.current);
          hoverTimer.current = undefined;
          setHover(false);
        }}
        onFocus={(event) => {
          if (event.target.closest('[data-stop], [data-resume-reply], [data-narration-toggle]'))
            return;
          setFocus(true);
          setSubmitted(false);
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
        }}
      >
        <span className="pbl-avatar-compose-hint" aria-hidden="true">
          <PencilLine size={13} />
          <span>{t('pblV3.assistant.ask')}</span>
        </span>
        <textarea
          id={id}
          ref={composerRef}
          rows={1}
          aria-label={t('pblV3.message')}
          placeholder={t('pblV3.ide.messagePlaceholder')}
          value={text}
          onPointerDown={() => setSubmitted(false)}
          onChange={(event) => {
            setSubmitted(false);
            onTextChange(event.target.value);
          }}
          onKeyDown={onKeyDown}
        />
        <div className="pbl-avatar-compose-buttons" inert={!expanded && !restingAction}>
          {!restingAction && voiceButton}
          {action}
        </div>
      </div>
    );
  if (classic)
    return (
      <>
        {guidedStart}
        <label className="sr-only" htmlFor={id}>
          {t('pblV3.message')}
        </label>
        <div
          data-testid="pbl-learner-composer"
          className={cn(
            'rounded-xl border bg-muted/20 p-2 focus-within:ring-1 focus-within:ring-primary',
            className,
          )}
        >
          <textarea
            id={id}
            ref={observeComposer}
            rows={1}
            className="max-h-40 min-h-[52px] w-full resize-none overflow-y-auto bg-transparent p-1 text-sm outline-none"
            placeholder={t('pblV3.ide.messagePlaceholder')}
            value={text}
            aria-describedby={describedBy}
            onChange={(event) => onTextChange(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">{t('pblV3.ide.sendHint')}</span>
            <div className="flex items-center gap-1">
              {voiceButton}
              {action}
            </div>
          </div>
        </div>
      </>
    );
  // One line to begin with, growing with what is written; speaking and sending sit beside it.
  return (
    <>
      {guidedStart}
      <label className="sr-only" htmlFor={id}>
        {t('pblV3.message')}
      </label>
      <div
        data-testid="pbl-learner-composer"
        className={cn(
          'flex items-end gap-1 rounded-2xl border bg-background py-1.5 pe-1.5 ps-3.5 transition-colors focus-within:border-primary/70',
          className,
        )}
      >
        <textarea
          id={id}
          rows={1}
          ref={observeComposer}
          className={cn(
            'max-h-40 min-w-0 flex-1 resize-none self-center bg-transparent py-1.5 text-sm leading-5 outline-none placeholder:text-muted-foreground/70',
            !compact && 'min-h-[3.25rem]',
          )}
          placeholder={t('pblV3.ide.messagePlaceholder')}
          value={text}
          aria-describedby={describedBy}
          onChange={(event) => onTextChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {voiceButton}
        {action}
      </div>
    </>
  );
}
