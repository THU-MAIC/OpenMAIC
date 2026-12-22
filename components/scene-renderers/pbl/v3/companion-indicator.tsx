'use client';

import {
  animate,
  AnimatePresence,
  motion,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type MotionStyle,
} from 'motion/react';
import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { placeCompanionTooltip } from './companion-tooltip';
import { NarrationRetryButton } from './narration-retry-button';
import {
  BookOpenText,
  CircleAlert,
  CircleCheck,
  ClipboardCheck,
  ClipboardList,
  Ellipsis,
  Hourglass,
  LoaderCircle,
  MessageCircleMore,
  Pause,
  Play,
  Wrench,
} from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { CompanionActivity } from './companion-activity';
import './companion-indicator.css';

type Fallback = {
  kind: 'repairing' | 'failed' | 'planReady' | 'interrupted' | 'openingFailed';
  label: string;
};
const icons = {
  preparing: Hourglass,
  thinking: Ellipsis,
  replying: MessageCircleMore,
  processing: LoaderCircle,
  paused: BookOpenText,
  repairing: Wrench,
  failed: CircleAlert,
  interrupted: CircleAlert,
  openingFailed: CircleAlert,
  retryingSpeech: LoaderCircle,
  planReady: ClipboardCheck,
};

function VoiceWave() {
  return (
    <span className="pbl-activity-wave" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

function useTooltipPlacement(
  tip: React.RefObject<HTMLSpanElement | null>,
  tipId: string,
  firstLine?: string,
  secondLine?: string,
) {
  useLayoutEffect(() => {
    const tooltip = tip.current;
    const face =
      tooltip?.closest<HTMLButtonElement>('.pbl-avatar-face') ??
      tooltip
        ?.closest('.pbl-face-tools, .pbl-floating-face')
        ?.querySelector<HTMLButtonElement>('.pbl-avatar-face');
    if (!tooltip || !face || !firstLine) return;

    const place = () => placeCompanionTooltip(face, tooltip);
    let frame = 0;
    const afterMove = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    const onDrag = (event: PointerEvent) => {
      if (event.buttons) afterMove();
    };
    place();
    const hoverArea = face.closest('.pbl-floating-face') ?? face;
    hoverArea.addEventListener('pointerenter', place);
    face.addEventListener('focus', place);
    face.addEventListener('pointermove', onDrag);
    face.addEventListener('pointerup', afterMove);
    window.addEventListener('resize', afterMove);
    const companion = face.closest('.pbl-compact-companion');
    const changes = companion && new MutationObserver(afterMove);
    if (companion && changes) {
      changes.observe(companion, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'data-expanded',
          'data-facing',
          'data-tools-near-top',
          'data-dragging',
          'inert',
          'data-compact-volume',
        ],
      });
      companion.addEventListener('transitionend', afterMove);
    }
    const descriptions = face.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? [];
    face.setAttribute('aria-describedby', [...descriptions, tipId].join(' '));
    return () => {
      hoverArea.removeEventListener('pointerenter', place);
      face.removeEventListener('focus', place);
      face.removeEventListener('pointermove', onDrag);
      face.removeEventListener('pointerup', afterMove);
      window.removeEventListener('resize', afterMove);
      cancelAnimationFrame(frame);
      changes?.disconnect();
      companion?.removeEventListener('transitionend', afterMove);
      const keep = face
        .getAttribute('aria-describedby')
        ?.split(/\s+/)
        .filter((id) => id && id !== tipId);
      if (keep?.length) face.setAttribute('aria-describedby', keep.join(' '));
      else face.removeAttribute('aria-describedby');
    };
  }, [firstLine, secondLine, tipId, tip]);
}

// While the learner hears the reply, “replying” describes the same moment twice.
function secondaryActivity({ narration, model }: CompanionActivity) {
  if (!narration || (narration === 'speaking' && model === 'replying')) return null;
  return model;
}

export function CompanionIndicator({
  activity,
  roleName,
  fallback,
}: {
  activity: CompanionActivity;
  roleName: string;
  fallback?: Fallback;
}) {
  const { t } = useI18n();
  const tipId = useId();
  const tip = useRef<HTMLSpanElement>(null);
  const kind = activity.narration ?? activity.model ?? fallback?.kind;
  const label = (state: NonNullable<CompanionActivity[keyof CompanionActivity]>) =>
    t(`pblV3.assistant.${state}`, { name: roleName });
  const primary = activity.narration ?? activity.model;
  const firstLine = primary ? label(primary) : fallback?.label;
  const secondary = secondaryActivity(activity);
  const secondLine = secondary ? label(secondary) : undefined;

  useTooltipPlacement(tip, tipId, firstLine, secondLine);

  const Icon = !kind || kind === 'speaking' ? null : icons[kind];
  return (
    <span className="pbl-activity-anchor">
      {kind && firstLine && (
        <>
          <span
            className="pbl-activity-badge"
            data-testid="pbl-companion-indicator"
            data-activity={kind}
            aria-hidden="true"
          >
            {Icon ? <Icon strokeWidth={2.4} /> : <VoiceWave />}
          </span>
          <span
            id={tipId}
            ref={tip}
            className="pbl-activity-tip"
            role="tooltip"
            data-testid="pbl-companion-indicator-tooltip"
          >
            {firstLine}
            {secondLine && <span className="pbl-activity-secondary">{secondLine}</span>}
          </span>
        </>
      )}
    </span>
  );
}

/** One closed perimeter. The two arcs make a complete portrait when the toolbar has zero width.
 * The shoulders meet the circle tangentially and join one level band, even for a lone action. */
function toolbarContour(face: number, width: number, height: number, shift: number) {
  const r = face / 2 + 1;
  const progress = Math.min(1, width / 20);
  const join = progress * Math.min(0.89 * r, height / 2 + 7);
  const x = -Math.sqrt(r * r - join * join);
  const edge = -r - 3 * progress;
  const far = edge - width;
  const top = progress * (shift - height / 2);
  const bottom = progress * (shift + height / 2);
  const corner = Math.min(15, (bottom - top) / 2, width / 2);
  const tangentX = x - (8 * progress * join) / r;
  const tangentY = join + (8 * progress * x) / r;
  return `M ${x} ${-join} A ${r} ${r} 0 0 1 ${r} 0 A ${r} ${r} 0 0 1 ${x} ${join}
    C ${tangentX} ${tangentY} ${edge + 5 * progress} ${bottom} ${edge} ${bottom}
    H ${far + corner} Q ${far} ${bottom} ${far} ${bottom - corner}
    V ${top + corner} Q ${far} ${top} ${far + corner} ${top}
    H ${edge} C ${edge + 5 * progress} ${top} ${tangentX} ${-tangentY} ${x} ${-join} Z`;
}

function useToolbarContour() {
  const ribbon = useRef<HTMLSpanElement>(null);
  const faceSize = useMotionValue(76);
  const width = useMotionValue(0);
  const height = useMotionValue(0);
  const shift = useMotionValue(0);
  const reduced = useReducedMotion();
  const d = useTransform(() =>
    toolbarContour(faceSize.get(), width.get(), height.get(), shift.get()),
  );
  const clip = useTransform(width, (value) => `${value}px`);
  const top = useTransform(shift, (value) => `calc(50% + ${value}px)`);
  useLayoutEffect(() => {
    const content = ribbon.current;
    const face = content?.closest<HTMLElement>('.pbl-face-tools');
    const companion = face?.closest<HTMLElement>('.pbl-compact-companion');
    if (!content || !face || !companion) return;
    let lastWidth = -1,
      lastHeight = -1,
      lastShift = NaN;
    const measure = () => {
      const w = content.offsetWidth;
      const h = content.offsetHeight;
      const excess = Math.max(0, (h - face.offsetHeight) / 2);
      const offset = companion.hasAttribute('data-tools-near-top') ? excess : -excess;
      faceSize.set(face.offsetHeight);
      if (w === lastWidth && h === lastHeight && offset === lastShift) return;
      const transition = {
        duration: reduced ? 0 : w < width.get() ? 0.36 : 0.48,
        ease: [0.22, 0.72, 0.22, 1] as const,
      };
      // Keep the band's cross-section while it retracts. Shrinking height together
      // with width would leave a thin line before the avatar is round again.
      if (w > 0 && width.get() < 1) height.jump(h);
      else if (w > 0) animate(height, h, transition);
      else height.stop();
      animate(width, w, transition);
      animate(shift, offset, transition);
      lastWidth = w;
      lastHeight = h;
      lastShift = offset;
      companion.style.setProperty('--pbl-ribbon-reach', `${h / 2 + excess}px`);
    };
    measure();
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(content);
    observer?.observe(face);
    const placement = new MutationObserver(measure);
    placement.observe(companion, { attributes: true, attributeFilter: ['data-tools-near-top'] });
    return () => {
      observer?.disconnect();
      placement.disconnect();
      width.stop();
      height.stop();
      shift.stop();
      companion.style.removeProperty('--pbl-ribbon-reach');
    };
  }, [faceSize, width, height, shift, reduced]);
  return { ribbon, d, clip, top };
}

/** The transport acts on the local lesson playhead. The caption describes independent
 * host events, including model output that continues while the learner has paused. */
export function CompactCompanionIndicator({
  stageKey,
  activity,
  audio,
  actions,
  decision,
  testResult,
  descriptionId,
  fallback,
  onToggle,
  onRetry,
}: {
  stageKey?: string;
  activity: CompanionActivity;
  audio?: ReactNode;
  actions?: ReactNode;
  decision?: { label: string; open: () => void };
  testResult?: {
    label: string;
    tone: 'success' | 'danger' | 'neutral';
    detail?: string;
    open: () => void;
  };
  descriptionId?: string;
  fallback?: Fallback['kind'];
  onToggle?: () => void;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const { ribbon, d, clip, top } = useToolbarContour();
  const narration = activity.narration;
  const paused = narration === 'paused';
  const transport = !!onToggle && !onRetry && (narration === 'speaking' || paused);
  const kind = narration ?? activity.model ?? (onRetry ? 'interrupted' : fallback);
  const secondary = onRetry ? activity.model : secondaryActivity(activity);
  const firstLine = onRetry
    ? t('pblV3.assistant.narrationFailed')
    : kind
      ? t(`pblV3.compactActivity.${kind}`)
      : undefined;
  const secondLine = secondary ? t(`pblV3.compactActivity.${secondary}`) : undefined;
  const visible = !!(firstLine || decision || testResult || actions);
  const reduceMotion = useReducedMotion();
  const still = kind === 'paused';
  const Icon = !kind || still || kind === 'speaking' ? BookOpenText : icons[kind];
  const graphic =
    kind === 'speaking' ? (
      <VoiceWave />
    ) : kind === 'replying' ? (
      <span className="pbl-activity-writing" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    ) : (
      <Icon aria-hidden="true" />
    );
  const playback = paused ? 'paused' : 'speaking';
  const action = t(paused ? 'pblV3.assistant.resume' : 'pblV3.assistant.pause');
  const fade = { duration: reduceMotion ? 0 : 0.14 };
  return (
    <span
      className="pbl-activity-anchor pbl-compact-activity"
      inert={!visible && !audio && !actions}
    >
      <svg aria-hidden="true" className="pbl-ribbon-outline">
        <motion.path d={d} />
      </svg>
      <AnimatePresence key={stageKey}>
        {kind && (
          <motion.span
            key="mark"
            className="pbl-compact-mark"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={fade}
          >
            {transport ? (
              <button
                type="button"
                className="pbl-compact-transport"
                data-testid="pbl-companion-playback"
                data-playback={playback}
                aria-label={action}
                title={action}
                onClick={onToggle}
              >
                {!paused && (
                  <span key={kind} className="pbl-transport-state" data-activity-icon={kind}>
                    {graphic}
                  </span>
                )}
                {paused ? (
                  <Play className="pbl-transport-icon" aria-hidden="true" />
                ) : (
                  <Pause className="pbl-transport-icon" aria-hidden="true" />
                )}
              </button>
            ) : (
              <span className="pbl-compact-readout" data-activity-icon={kind} aria-hidden="true">
                {graphic}
              </span>
            )}
          </motion.span>
        )}
      </AnimatePresence>
      <span
        id={descriptionId}
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {[firstLine, secondLine].filter(Boolean).join(' · ')}
      </span>
      <motion.span
        className="pbl-ribbon-room"
        style={{ '--pbl-ribbon-open': clip, top } as MotionStyle}
      >
        <span ref={ribbon} className="pbl-ribbon-stack">
          <span
            className="pbl-compact-ribbon"
            data-pbl-tour="companion-handle"
            data-caption={visible || undefined}
          >
            {audio}
            {testResult && (
              <button
                type="button"
                className="pbl-toolbar-test-result"
                data-tone={testResult.tone}
                aria-label={testResult.detail ?? testResult.label}
                title={testResult.detail}
                data-testid="pbl-companion-test-result"
                onClick={testResult.open}
              >
                {testResult.tone === 'success' ? (
                  <CircleCheck size={14} />
                ) : (
                  <CircleAlert size={14} />
                )}
                <span>{testResult.label}</span>
              </button>
            )}
            {decision && (
              <button
                type="button"
                className="pbl-ribbon-decision"
                data-testid="pbl-companion-task"
                dir="auto"
                aria-label={decision.label}
                title={decision.label}
                onClick={decision.open}
              >
                <ClipboardList size={14} aria-hidden="true" />
                <span>{decision.label}</span>
              </button>
            )}
            <span
              dir="auto"
              className="pbl-compact-status"
              data-testid={firstLine ? 'pbl-companion-indicator' : undefined}
              data-activity={onRetry ? 'narrationFailed' : (kind ?? undefined)}
              data-model={activity.model ?? undefined}
              data-narration={narration ?? undefined}
            >
              {onRetry ? (
                <NarrationRetryButton onRetry={onRetry} />
              ) : (
                <AnimatePresence key={stageKey} mode="popLayout">
                  {firstLine && (
                    <motion.span
                      key={firstLine}
                      className="pbl-compact-status-line"
                      aria-hidden="true"
                      initial={{ opacity: 0, y: reduceMotion ? 0 : 3 }}
                      animate={{
                        opacity: 1,
                        y: 0,
                        transition: { ...fade, delay: reduceMotion ? 0 : 0.1 },
                      }}
                      exit={{ opacity: 0, y: reduceMotion ? 0 : -2, transition: fade }}
                    >
                      {firstLine}
                    </motion.span>
                  )}
                </AnimatePresence>
              )}
              {secondLine && (
                <span className="pbl-compact-status-also" aria-hidden="true">
                  {secondLine}
                </span>
              )}
            </span>
            {actions}
          </span>
        </span>
      </motion.span>
    </span>
  );
}
