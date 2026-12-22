'use client';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  ArrowRight,
  ClipboardList,
  LoaderCircle,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { DEFAULT_USER_AVATAR } from '@/components/roundtable/constants';
import { SuggestedReplies } from '@/components/roundtable/speech-input';
import { VolumeControl } from '@/components/canvas/volume-control';
import { AvatarDisplay } from '@/components/ui/avatar-display';
import { useI18n } from '@/lib/hooks/use-i18n';
import { learnerFacingRole } from '@/lib/pbl/v3/mentor-identity';
import { ROLE_PERSONAS } from '@/lib/pbl/v3/personas';
import { learningProgress } from '@/lib/pbl/v3/presentation';
import type { LearningView } from '@/lib/pbl/v3/types';
import { PLAYBACK_SPEEDS, useSettingsStore } from '@/lib/store/settings';
import { cn } from '@/lib/utils';
import {
  COMPANION_RIGHT,
  COMPANION_SIZE,
  companionHomeBottom,
  companionRestAnchor,
  compactReplyRoom,
  placeOpeningLetter,
  restoreCompactAnchor,
} from './companion-placement';
import { placeCompanionTooltip } from './companion-tooltip';
import { LearnerComposer } from './learner-composer';
import { StageActionButton } from './stage-action-button';

/** Stage progress drawn as one arc segment per stage around the avatar. */
function ProgressRing({
  total,
  current,
  color,
  hovered,
  onHover,
  onOpen,
  description,
  steps,
}: {
  total: number;
  current: number;
  color: string;
  /** The segment to lift and name on hover or during the progress demonstration. */
  hovered: number | null;
  onHover: (index: number | null) => void;
  /** The legacy companion also uses the ring to open the current task. */
  onOpen?: () => void;
  description?: string;
  steps?: ReturnType<typeof learningProgress>['steps'];
}) {
  const reducedMotion = useReducedMotion();
  const r = 34,
    c = 2 * Math.PI * r,
    gap = total > 1 ? 5 : 0,
    seg = c / Math.max(total, 1) - gap;
  return (
    <svg
      viewBox="0 0 76 76"
      className={cn('absolute inset-0 -rotate-90 overflow-visible', !onOpen && 'pbl-readonly-ring')}
      data-testid={!onOpen ? 'pbl-companion-progress' : undefined}
      role={description ? 'img' : undefined}
      aria-label={description}
      aria-hidden={description ? undefined : true}
    >
      {!onOpen && (
        <circle
          cx="38"
          cy="38"
          r={r}
          fill="none"
          stroke="transparent"
          strokeWidth="15"
          pointerEvents="stroke"
        />
      )}
      {Array.from({ length: total }, (_, index) => {
        const lifted = hovered === index;
        const active = steps?.[index]?.active ?? index === current - 1;
        const done = steps?.[index]?.complete ?? index < current;
        const highlighted = active || done || lifted;
        const arc = {
          cx: 38,
          cy: 38,
          r,
          fill: 'none',
          strokeDasharray: `${seg} ${c - seg}`,
          strokeDashoffset: -(index * (seg + gap)) - gap / 2,
        };
        // A segment lifts along its own radius, like a key rising from a keyboard.
        const angle = ((index + 0.5) / total) * 2 * Math.PI;
        const start = (index / total) * 2 * Math.PI;
        const end = ((index + 1) / total) * 2 * Math.PI - 0.0001;
        const point = (at: number) => `${38 + r * Math.cos(at)} ${38 + r * Math.sin(at)}`;
        return (
          <g key={index}>
            <motion.circle
              {...arc}
              strokeLinecap="round"
              stroke={highlighted ? color : 'currentColor'}
              // On a dark workspace the track is a soft light band, not one more dark ring.
              className={highlighted ? undefined : 'text-border dark:text-white/25'}
              initial={false}
              animate={{
                x: lifted ? Math.cos(angle) * 2.5 : 0,
                y: lifted ? Math.sin(angle) * 2.5 : 0,
                strokeWidth: lifted ? 6 : 4,
                opacity: lifted || active ? 1 : done ? 0.55 : 1,
              }}
              transition={
                reducedMotion
                  ? { duration: 0 }
                  : { type: 'spring', stiffness: 520, damping: 34, mass: 0.6 }
              }
              style={{ filter: lifted ? `drop-shadow(0 1px 3px ${color}66)` : undefined }}
            />
            {/* A wider, unseen band: the drawn arc is too thin to aim at. */}
            <path
              d={`M ${point(start)} A ${r} ${r} 0 ${end - start > Math.PI ? 1 : 0} 1 ${point(end)}`}
              fill="none"
              strokeWidth="14"
              stroke="transparent"
              pointerEvents="stroke"
              className="cursor-pointer"
              onMouseEnter={() => onHover(index)}
              onMouseLeave={() => onHover(null)}
              onPointerDown={(event) => {
                if (!onOpen && event.pointerType === 'touch') onHover(index);
              }}
              onClick={(event) => {
                event.stopPropagation();
                onOpen?.();
              }}
            />
          </g>
        );
      })}
    </svg>
  );
}

/** The avatar's outer edge lines up with what it carries: both stand this far in. */
const INSET = 24;
const PLACE_KEY = 'pbl-companion-place';
/** The column never grows past this, however wide the workbench is. */
const COLUMN_WIDTH = 400;
/** Where the avatar rests: its distance from the right and bottom edges of the workspace. */
type Placement = { right: number; bottom: number };

/** The nearest edge a placement settles against, so a drag ends on a line rather than mid-air. */
function snap(at: Placement): Placement {
  const near = (value: number, edge: number) => (Math.abs(value - edge) <= 18 ? edge : value);
  return {
    right: near(at.right, COMPANION_RIGHT),
    bottom: near(at.bottom, 16),
  };
}

/**
 * The avatar can be dragged anywhere in the workspace, up to its edges, and stays where it was
 * put. What surrounds it turns to face the room: the controls orbit on the side toward the
 * middle, and the bubble opens above or below and toward the middle. A drag is not a click.
 *
 * The column never grows wider than the room it floats in, so on a narrow workbench it narrows
 * with the stage instead of hanging off it.
 */
function usePlacement(
  studyId: string,
  compact = false,
  initialAnchor?: Placement | null,
  hasComposer = false,
) {
  const key = `${PLACE_KEY}:${studyId}`;
  const [node, setRoot] = useState<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<Placement | null>(initialAnchor ?? null);
  const [area, setArea] = useState({ width: 0, height: 0 });
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    try {
      if (initialAnchor) return;
      const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
      if (compact) {
        setPlace(
          restoreCompactAnchor(
            saved,
            localStorage.getItem(`pbl-assistant-window:${studyId}`) !== null,
          ),
        );
      } else if (Number.isFinite(saved?.right) && Number.isFinite(saved?.bottom)) setPlace(saved);
    } catch {
      // A placement that cannot be read is simply the home corner.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Each project reads its own place.
  }, []);
  useEffect(() => {
    const parent = node?.offsetParent as HTMLElement | null;
    if (!parent) return;
    const measure = () => {
      setArea({ width: parent.clientWidth, height: parent.clientHeight });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [node]);
  // Anywhere in the workspace, up to its edges: the controls open toward the middle.
  const size = compact && area.width && area.width < 500 ? 56 : COMPANION_SIZE;
  const margin = compact ? 6 : COMPANION_RIGHT;
  const fit = (at: Placement) => ({
    right: Math.max(margin, Math.min(at.right, area.width - size - margin)),
    bottom: Math.max(
      compact ? (hasComposer ? 46 : 6) : 16,
      Math.min(at.bottom, area.height - size - (compact ? 6 : 16)),
    ),
  });
  const at = fit(
    place ??
      (compact
        ? companionRestAnchor(area.width, hasComposer)
        : { right: COMPANION_RIGHT, bottom: companionHomeBottom(area.height) }),
  );
  const onPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : event.currentTarget;
    const pointer = event.pointerId;
    target.setPointerCapture?.(pointer);
    const parent = node?.offsetParent as HTMLElement | null;
    const box = parent?.getBoundingClientRect();
    const scaleX = box?.width ? parent!.clientWidth / box.width : 1;
    const scaleY = box?.height ? parent!.clientHeight / box.height : 1;
    const start = { x: event.clientX, y: event.clientY, ...at };
    let moved = false;
    const move = (now: PointerEvent) => {
      if (now.pointerId !== pointer) return;
      const dx = now.clientX - start.x,
        dy = now.clientY - start.y;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      setDragging(true);
      setPlace(fit({ right: start.right - dx * scaleX, bottom: start.bottom - dy * scaleY }));
    };
    const up = (end: PointerEvent) => {
      if (end.pointerId !== pointer) return;
      window.removeEventListener('pointercancel', up);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setDragging(false);
      if (!moved) return;
      // The click that ends a drag is not a click on the avatar.
      const swallow = (click: MouseEvent) => click.stopPropagation();
      if (end.type === 'pointerup')
        window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => {
        // A drag released away from the avatar makes no click to swallow.
        window.removeEventListener('click', swallow, { capture: true });
        setPlace((last) => {
          const settled = compact ? fit(last ?? at) : snap(fit(last ?? at));
          try {
            localStorage.setItem(
              key,
              JSON.stringify(compact ? { ...settled, version: 3 } : settled),
            );
          } catch {
            // Without storage the placement lasts for this visit.
          }
          return settled;
        });
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };
  const top = area.height - at.bottom - size;
  // What the avatar carries opens above it, or below when the avatar is high in the workspace.
  const below = area.height > 0 && top < Math.min(360, area.height * 0.45);
  const left = area.width - at.right - size;
  // The avatar is in the left half: the room, and so everything it carries, is to its right.
  const start = area.width > 0 && left + size / 2 < area.width / 2;
  return {
    setRoot,
    replyRoom: compact
      ? compactReplyRoom(area, { x: left, y: top, width: size, height: size }, hasComposer)
      : undefined,
    dragging,
    atHome: place === null,
    below,
    nearTop: top < 100,
    start,
    onPointerDown,
    style: (compact
      ? {
          right: at.right,
          bottom: at.bottom,
          width: size,
          height: size,
          '--pbl-face-size': `${size}px`,
          '--pbl-tools-room': `${Math.max(0, (start ? area.width - left - size : left) - 14)}px`,
          '--pbl-compose-width': `${Math.min(310, Math.max(size, area.width - (start ? left : at.right) - 8))}px`,
        }
      : {
          // The avatar and what it carries share an outer edge. The column never grows wider than
          // the stage it floats over, so it cannot hang off the workbench.
          width: area.width ? Math.min(COLUMN_WIDTH, Math.max(240, area.width - 32)) : undefined,
          ...(start ? { left: left - INSET } : { right: at.right - INSET }),
          ...(below ? { top: top - 16 } : { bottom: at.bottom }),
          '--pbl-face-size': `${size}px`,
          maxHeight: area.height
            ? (below ? area.height - top : area.height - at.bottom) - 16
            : undefined,
        }) satisfies CSSProperties & {
      '--pbl-face-size': string;
      '--pbl-compose-width'?: string;
      '--pbl-tools-room'?: string;
    },
  };
}

/**
 * Which ring segment the pointer has settled on. A pointer only passing over the avatar
 * names nothing, and moving from one segment to the next changes the name without the
 * label leaving in between.
 */
function useSettledHover() {
  const [settled, setSettled] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const shown = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);
  const hover = (index: number | null) => {
    clearTimeout(timer.current);
    if (index !== null && shown.current) return setSettled(index);
    timer.current = setTimeout(
      () => {
        shown.current = index !== null;
        setSettled(index);
      },
      index === null ? 160 : 140,
    );
  };
  return [settled, hover] as const;
}

/**
 * The role as a resident companion at the corner of the workbench: its face, what it is
 * saying, where the learner is in the stage flow, and the controls to answer or move on.
 */
export function Companion({
  view,
  suggestions = [],
  showControls = false,
  task,
  bubbleAway = false,
  onShowBubble,
  speech,
  notice,
  historyOpen,
  onToggleHistory,
  onOpenTask,
  continueLabel,
  onContinue,
  continuing = false,
  exitDisabled,
  replyWaitReason,
  disabled = false,
  canChat,
  stopDisabled,
  active = false,
  onStop,
  inputId,
  sending = false,
  text,
  onTextChange,
  speechActive,
  onSpeechActiveChange,
  onSend,
}: {
  view: LearningView;
  /** Replies the role offered with its last question; picking one sends it. */
  suggestions?: readonly string[];
  /** Keep the controls around the avatar out, as while they are being introduced. */
  showControls?: boolean;
  /** The learner put the bubble away; the avatar brings it back before anything else. */
  bubbleAway?: boolean;
  onShowBubble?: () => void;
  /** What the role is saying now, in the classroom's speech bubble. */
  speech?: ReactNode;
  /** A failed or blocked run, shown with its own retry while the conversation is closed. */
  notice?: ReactNode;
  historyOpen: boolean;
  onToggleHistory: () => void;
  onOpenTask: () => void;
  continueLabel?: string;
  onContinue?: () => void;
  continuing?: boolean;
  exitDisabled?: boolean;
  replyWaitReason?: string;
  disabled?: boolean;
  canChat: boolean;
  stopDisabled?: boolean;
  /** The role is speaking or at work: the learner can stop it to say something. */
  active?: boolean;
  onStop?: () => void;
  inputId: string;
  /** The learner's message is on its way. */
  sending?: boolean;
  text: string;
  onTextChange: (update: React.SetStateAction<string>) => void;
  speechActive: boolean;
  onSpeechActiveChange: (active: boolean) => void;
  onSend: (text: string) => void;
  /** What the stage asks the learner to do here, such as a decision to make. */
  task?: ReactNode;
}) {
  const { t } = useI18n();
  const role = view.role ?? 'mentor';
  const persona = ROLE_PERSONAS[role];
  const progress = learningProgress(view);
  const inputRoot = useRef<HTMLDivElement>(null);
  const muted = useSettingsStore((state) => state.ttsMuted);
  const setMuted = useSettingsStore((state) => state.setTTSMuted);
  const volume = useSettingsStore((state) => state.ttsVolume);
  const setVolume = useSettingsStore((state) => state.setTTSVolume);
  const speed = useSettingsStore((state) => state.playbackSpeed);
  const setSpeed = useSettingsStore((state) => state.setPlaybackSpeed);
  const [hoveredStep, setHoveredStep] = useSettledHover();
  const [steppedAside, setSteppedAside] = useState(false);
  const { setRoot: placeRoot, ...placement } = usePlacement(view.id);
  // A preview owns its own document: no focus event reaches us from inside it. When the learner
  // starts typing in the preview, this document simply loses focus and the active element is
  // that preview. What the avatar covers then steps back, and the avatar itself stays where the
  // learner put it.
  useEffect(() => {
    const aside = () => {
      const active = document.activeElement as HTMLElement | null;
      if (active?.tagName === 'IFRAME') setSteppedAside(true);
    };
    // Focus coming back to this document means the learner left the preview.
    const back = () => setSteppedAside(false);
    window.addEventListener('blur', aside);
    window.addEventListener('focus', back);
    return () => {
      window.removeEventListener('blur', aside);
      window.removeEventListener('focus', back);
    };
  }, []);
  // The input sits under the bubble whenever the learner can speak here. T still puts the
  // cursor in it, never while the learner is typing somewhere else.
  const answering = (canChat || (active && !!onStop)) && !historyOpen && !bubbleAway;
  const shortcuts = answering && canChat;
  useEffect(() => {
    if (!shortcuts) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        event.repeat ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        !target ||
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
        target.isContentEditable
      )
        return;
      if (event.key.toLowerCase() !== 't') return;
      event.preventDefault();
      event.stopPropagation();
      inputRoot.current?.querySelector('textarea')?.focus();
    };
    // Capture: the classroom around this workbench listens for the same keys for its own
    // roundtable, which is not on screen here.
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [shortcuts]);
  const controlsOpen = showControls;
  const round =
    'flex size-9 items-center justify-center rounded-full border bg-background shadow-md hover:bg-muted active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:bg-slate-700 dark:hover:bg-slate-600';
  // Controls rest folded into the avatar and swing out to their place on its near side.
  const orbit =
    'pointer-events-auto absolute transition-[opacity,visibility,translate,scale] duration-200 ease-out';
  const orbitOpen = 'visible scale-100 opacity-100';
  const orbitClosed =
    'invisible scale-75 opacity-0 delay-300 group-focus-within/companion:visible group-focus-within/companion:scale-100 group-focus-within/companion:opacity-100 group-focus-within/companion:delay-0 group-hover/companion:visible group-hover/companion:scale-100 group-hover/companion:opacity-100 group-hover/companion:delay-0';
  const satelliteOpen = `${orbitOpen} translate-x-[var(--orbit-x)] translate-y-[var(--orbit-y)]`;
  const satelliteClosed = `${orbitClosed} group-focus-within/companion:translate-x-[var(--orbit-x)] group-focus-within/companion:translate-y-[var(--orbit-y)] group-hover/companion:translate-x-[var(--orbit-x)] group-hover/companion:translate-y-[var(--orbit-y)]`;
  // The controls orbit on the side of the avatar that faces the room.
  const facing = placement.start ? 1 : -1;
  // Beside the avatar on the side that faces the room, level with it so nothing above or
  // below is pushed away:
  // how loud and how fast the role is heard.
  const beside = (side: 'near' | 'far', row: 'upper' | 'lower') =>
    ({
      '--orbit-x': `${(side === 'near' ? facing : -facing) * 64.5}px`,
      '--orbit-y': `${row === 'upper' ? -21.6 : 21.6}px`,
    }) as CSSProperties;
  return (
    <div
      ref={placeRoot}
      data-testid="pbl-companion"
      data-below={placement.below || undefined}
      data-side={placement.start ? 'start' : 'end'}
      style={placement.style}
      className={cn(
        // What the avatar carries hangs from its outer edge and reaches toward the room. Its
        // width gives way to the preview beside it, so the two never cover each other.
        'pointer-events-none absolute z-[40] flex max-w-[calc(100%-1rem)] gap-2',
        placement.start
          ? 'items-start [&>*:not([data-avatar])]:me-0 [&>*:not([data-avatar])]:ms-6'
          : 'items-end',
        placement.below ? 'flex-col-reverse' : 'flex-col',
      )}
      data-stepped-aside={steppedAside || undefined}
    >
      {notice && !historyOpen && (
        <div
          data-testid="pbl-companion-notice"
          className="pointer-events-auto me-6 w-full shrink-0 overflow-hidden rounded-2xl border bg-background shadow-xl"
        >
          {notice}
        </div>
      )}
      {speech && !historyOpen && !bubbleAway && (
        <div
          data-testid="pbl-companion-speech"
          className="pointer-events-auto me-6 w-full shrink-0"
          // With a card under it the bubble keeps to a few lines, read by scrolling: the two
          // together must leave the avatar where it is.
          style={task ? ({ '--bubble-room': '7.5rem' } as CSSProperties) : undefined}
        >
          {speech}
        </div>
      )}
      {/* Put away with the bubble, like everything else the avatar carries. */}
      {task && !historyOpen && !bubbleAway && (
        <div
          data-testid="pbl-companion-task"
          // The one thing that gives way when room is short: it takes what is left and scrolls
          // within it, so nothing else is squeezed and the avatar is never pushed out.
          className={cn(
            'pointer-events-auto me-6 min-h-0 w-full shrink overflow-y-auto rounded-xl text-sm shadow-xl',
            view.state.journey !== 'four-stage' && 'border bg-background p-4',
          )}
        >
          {task}
        </div>
      )}
      {canChat &&
        !historyOpen &&
        // Put away with the bubble they answer; they come back with it.
        !bubbleAway &&
        !active &&
        suggestions.length > 1 && (
          <div
            className="pointer-events-auto me-6 w-full shrink-0"
            data-testid="pbl-companion-suggestions"
          >
            <SuggestedReplies
              labels={suggestions}
              disabled={disabled || speechActive}
              onPick={onSend}
              avatar={DEFAULT_USER_AVATAR}
              full
              className="shadow-[0_18px_50px_-24px_rgba(88,28,135,0.45)]"
            />
          </div>
        )}
      {/* The learner's turn: the classroom's input under the bubble, to type or to speak. */}
      {answering && (
        <div
          ref={inputRoot}
          data-testid="pbl-companion-input"
          // Above the bubble's shadow, which would otherwise grey the top of the box.
          className="pointer-events-auto relative z-10 me-6 w-full shrink-0"
        >
          <LearnerComposer
            key={view.id}
            id={inputId}
            text={text}
            onTextChange={onTextChange}
            speechActive={speechActive}
            onSpeechActiveChange={onSpeechActiveChange}
            onSend={onSend}
            // While the role has the floor the send button stops it, as in the conversation.
            busy={active}
            stopDisabled={stopDisabled}
            onStop={onStop}
            sending={sending}
            disabled={disabled}
            voice
            compact
            // A light lift of its own; the bubble above casts the heavy shadow.
            className="shadow-[0_6px_20px_-12px_rgba(15,23,42,0.35)]"
          />
        </div>
      )}
      {continueLabel &&
        onContinue &&
        !historyOpen &&
        (view.state.journey === 'four-stage' || !bubbleAway) && (
          <StageActionButton
            data-testid="pbl-companion-continue"
            className="pbl-stage-action pbl-companion-advance pointer-events-auto me-6 flex min-h-9 max-w-full shrink-0 items-center gap-2 rounded-full border px-4 py-1 text-xs font-semibold shadow-md transition-colors disabled:cursor-not-allowed"
            data-state={(exitDisabled ?? disabled) ? 'disabled' : 'ready'}
            disabled={exitDisabled ?? disabled}
            label={continueLabel}
            reason={replyWaitReason}
            trailingIcon={
              <ArrowRight size={15} className="shrink-0 rtl:-scale-x-100" aria-hidden="true" />
            }
            aria-busy={continuing}
            onClick={onContinue}
          >
            {continuing && <LoaderCircle size={13} className="shrink-0 animate-spin" />}
          </StageActionButton>
        )}
      {/* The ring around the avatar already shows progress. Its wording and the two ways to
          answer orbit the avatar, and come out when the learner reaches for it. */}
      <div
        data-avatar
        className={cn(
          // Over the input and the bubble: what opens from the controls is never behind them.
          'group/companion relative z-20 size-[76px] shrink-0',
          placement.below ? 'mb-4 mt-4' : 'mt-4',
          placement.start ? 'ms-6' : 'me-6',
        )}
      >
        {!historyOpen && (
          <div data-testid="pbl-companion-controls" data-open={controlsOpen || undefined}>
            {/* Four of a kind, two on each side of the avatar. */}
            <span
              data-testid="pbl-companion-mute"
              aria-pressed={muted}
              style={beside('near', 'upper')}
              className={cn(
                orbit,
                round,
                'left-1/2 top-1/2 -ml-[18px] -mt-[18px]',
                controlsOpen ? satelliteOpen : satelliteClosed,
              )}
            >
              <VolumeControl
                muted={muted}
                volume={volume}
                onToggleMute={() => setMuted(!muted)}
                onVolumeChange={setVolume}
                buttonClassName="flex size-9 items-center justify-center rounded-full"
                iconClassName="size-4"
                // Out toward the room, level with the button: nothing the avatar carries is there.
                side={placement.start ? 'right' : 'left'}
              />
            </span>
            <button
              type="button"
              data-testid="pbl-companion-speed"
              style={beside('near', 'lower')}
              className={cn(
                orbit,
                round,
                'left-1/2 top-1/2 -ml-[18px] -mt-[18px] text-[11px] font-semibold tabular-nums',
                controlsOpen ? satelliteOpen : satelliteClosed,
              )}
              aria-label={t('pblV3.board.speed', { speed })}
              title={t('pblV3.board.speed', { speed })}
              onClick={() =>
                setSpeed(
                  PLAYBACK_SPEEDS[(PLAYBACK_SPEEDS.indexOf(speed) + 1) % PLAYBACK_SPEEDS.length],
                )
              }
            >
              {speed}x
            </button>
          </div>
        )}
        {/* One label for the whole ring: it names the segment the pointer rests on. */}
        <AnimatePresence>
          {hoveredStep !== null && progress.steps[hoveredStep] && (
            <motion.span
              role="tooltip"
              data-testid="pbl-companion-step"
              initial={{ opacity: 0, y: 4, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 2, scale: 0.98 }}
              transition={{ duration: 0.14, ease: 'easeOut' }}
              className={cn(
                'pointer-events-none absolute z-20 flex items-center gap-1.5 whitespace-nowrap rounded-lg border bg-background px-2.5 py-1.5 text-xs text-foreground shadow-[0_8px_24px_-10px_rgba(15,23,42,0.35)]',
                // Above the avatar; with the avatar high in the workspace, beyond its controls.
                placement.below
                  ? cn(
                      'top-1/2 -translate-y-1/2',
                      placement.start ? 'start-full ms-[60px]' : 'end-full me-[60px]',
                    )
                  : cn('bottom-full mb-3', placement.start ? 'start-0' : 'end-0'),
              )}
            >
              <span className="font-semibold tabular-nums" style={{ color: persona.color }}>
                {hoveredStep + 1}/{progress.total}
              </span>
              <span className="font-medium">
                {t(`pblV3.journey.steps.${progress.steps[hoveredStep].label}`)}
              </span>
              {hoveredStep === progress.current - 1 && (
                <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  {t('pblV3.journey.taskTitle')}
                </span>
              )}
              <span
                className={cn(
                  'absolute -bottom-[5px] size-2 rotate-45 border-b border-r bg-background',
                  placement.below && 'hidden',
                  placement.start ? 'start-8' : 'end-8',
                )}
              />
            </motion.span>
          )}
        </AnimatePresence>
        <button
          type="button"
          data-testid="pbl-companion-avatar"
          data-busy={view.busy || undefined}
          data-dragging={placement.dragging || undefined}
          onPointerDown={placement.onPointerDown}
          // The picture inside is not something to drag out of the page.
          onDragStart={(event) => event.preventDefault()}
          className="pointer-events-auto relative size-[76px] cursor-grab touch-none select-none rounded-full bg-background shadow-lg transition-transform dark:bg-slate-700 dark:ring-1 dark:ring-white/15 hover:scale-105 data-[dragging]:scale-110 data-[dragging]:cursor-grabbing data-[dragging]:shadow-2xl"
          aria-label={t(historyOpen ? 'pblV3.board.collapse' : 'pblV3.board.dock')}
          aria-pressed={historyOpen}
          title={`${t(`pblV3.personas.${role}`)} · ${t(`pblV3.roles.${role}`)}`}
          onClick={() => {
            // Reaching the avatar is reaching the role: what stepped back comes back.
            setSteppedAside(false);
            if (bubbleAway && !historyOpen && onShowBubble) onShowBubble();
            else onToggleHistory();
          }}
        >
          <ProgressRing
            total={progress.total}
            current={progress.current}
            color={persona.color}
            hovered={hoveredStep}
            onHover={setHoveredStep}
            onOpen={onOpenTask}
          />
          <span
            className="absolute inset-[9px] overflow-hidden rounded-full bg-muted"
            style={{ '--tw-ring-color': persona.color } as CSSProperties}
          >
            <AvatarDisplay src={persona.avatar} alt="" />
          </span>
        </button>
      </div>
    </div>
  );
}

export function CompanionFace({
  view,
  expanded = false,
  showProgressExample = false,
  showLayoutHint = false,
  onToggle,
  onPointerDown,
  children,
  indicatorRef,
  statusId,
}: {
  view: LearningView;
  expanded?: boolean;
  showProgressExample?: boolean;
  showLayoutHint?: boolean;
  children?: ReactNode;
  indicatorRef?: React.Ref<HTMLSpanElement>;
  statusId?: string;
  onToggle: () => void;
  onPointerDown?: React.PointerEventHandler<HTMLButtonElement>;
}) {
  const { t } = useI18n();
  const role = learnerFacingRole(view.role ?? 'mentor', view.state.journey);
  const persona = ROLE_PERSONAS[role];
  const progress = learningProgress(view);
  const [hoveredStage, onHover] = useSettledHover();
  const shownStage = showProgressExample && progress.steps[1] ? 1 : hoveredStage;
  const currentStep = progress.steps[progress.current - 1];
  const stageTip = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const tip = stageTip.current;
    const face = tip?.parentElement?.querySelector<HTMLElement>('.pbl-avatar-face');
    if (tip && face) placeCompanionTooltip(face, tip, showProgressExample ? 12 : undefined);
  }, [shownStage, showProgressExample]);
  const toggleLabel = expanded
    ? t('pblV3.board.collapse')
    : t('pblV3.assistant.open', { name: t(`pblV3.personas.${role}`) });
  const ring = (
    <ProgressRing
      steps={progress.steps}
      total={progress.total}
      current={progress.current}
      color={persona.color}
      hovered={shownStage}
      onHover={onHover}
      description={
        currentStep
          ? `${progress.current}/${progress.total} · ${t(`pblV3.journey.steps.${currentStep.label}`)}`
          : undefined
      }
    />
  );
  return (
    <>
      <button
        type="button"
        data-testid="pbl-companion-avatar"
        aria-label={toggleLabel}
        aria-describedby={statusId}
        aria-expanded={expanded}
        title={
          shownStage === null && !expanded
            ? showLayoutHint
              ? t('pblV3.assistant.avatarHint')
              : toggleLabel
            : undefined
        }
        data-window-drag-avatar={expanded ? '' : undefined}
        data-ring-hover={shownStage !== null || undefined}
        className="pbl-avatar-face block relative size-[var(--pbl-face-size,76px)] cursor-grab active:cursor-grabbing touch-none select-none rounded-full bg-background shadow-lg focus-visible:ring-2"
        onPointerDown={onPointerDown}
        onDragStart={(event) => event.preventDefault()}
        onClick={onToggle}
      >
        <span className="absolute inset-[9px] overflow-hidden rounded-full bg-muted">
          <AvatarDisplay src={persona.avatar} alt="" />
        </span>
        {children}
      </button>
      {ring}
      {indicatorRef && <span ref={indicatorRef} className="pbl-floating-indicator" />}
      {shownStage !== null && progress.steps[shownStage] && (
        <span
          role="tooltip"
          ref={stageTip}
          data-pbl-tour="stage-name"
          className="pbl-stage-ring-tip pointer-events-none absolute w-max rounded border bg-background px-2 py-1 text-xs"
        >
          {`${shownStage + 1}/${progress.total} · `}
          {t(`pblV3.journey.steps.${progress.steps[shownStage].label}`)}
        </span>
      )}
    </>
  );
}

function OpeningLetterSlot({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const reposition = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const slot = ref.current;
    const companion = slot?.parentElement;
    const area = companion?.closest<HTMLElement>('[data-companion-content]');
    const face = companion?.querySelector<HTMLElement>('.pbl-avatar-face');
    const tools = companion?.querySelector<HTMLElement>('.pbl-ribbon-stack');
    if (!slot || !area || !face) return;
    const place = () => {
      // Keep the flight aimed at the same point while the first turn updates the toolbar.
      if (slot.dataset.side && slot.querySelector("[data-phase='returning']")) return;
      const frame = area.getBoundingClientRect();
      if (!frame.width || !frame.height || !area.clientWidth || !area.clientHeight) return;
      const sx = area.clientWidth / frame.width;
      const sy = area.clientHeight / frame.height;
      const local = (element: HTMLElement) => {
        const rect = element.getBoundingClientRect();
        return {
          x: (rect.left - frame.left) * sx,
          y: (rect.top - frame.top) * sy,
          width: rect.width * sx,
          height: rect.height * sy,
        };
      };
      const palette = tools && local(tools);
      const placed = placeOpeningLetter(
        { width: area.clientWidth, height: area.clientHeight },
        local(face),
        palette?.width && palette.height ? palette : undefined,
      );
      slot.dataset.side = placed.side;
      slot.style.setProperty('--pbl-opening-edge', `${placed.edge}px`);
      slot.style.setProperty('--pbl-opening-max-height', `${placed.maxHeight}px`);
      for (const phase of ['sealed', 'open'] as const) {
        slot.style.setProperty(`--pbl-opening-${phase}-width`, `${placed[phase].width}px`);
        slot.style.setProperty(`--pbl-opening-${phase}-left`, `${placed[phase].left}px`);
      }
    };
    reposition.current = place;
    const observer = new ResizeObserver(place);
    for (const element of [area, face, tools]) if (element) observer.observe(element);
    return () => {
      reposition.current = undefined;
      observer.disconnect();
    };
  }, []);
  // A drag can move both the face and the tool palette without resizing either.
  useLayoutEffect(() => {
    reposition.current?.();
  });
  return (
    <div ref={ref} className="pbl-companion-opening">
      {children}
    </div>
  );
}

/** The face carries live status, available actions and the optional question field. */
export function CompactCompanion({
  view,
  indicator,
  statusId,
  taskLabel,
  recovery,
  onOpen,
  onOpenTask,
  inStageAction,
  stageAdvance,
  audio,
  composer,
  replySuggestions,
  standaloneOverview,
  introducing,
  showProgressExample,
  initialAnchor,
}: {
  view: LearningView;
  indicator: (audio: ReactNode, actions?: ReactNode) => ReactNode;
  statusId?: string;
  taskLabel?: string;
  recovery?: { label: string; run: () => void; disabled: boolean };
  onOpen: () => void;
  onOpenTask: () => void;
  inStageAction?: ReactNode;
  stageAdvance?: ReactNode;
  audio: (side: 'left' | 'right') => ReactNode;
  composer?: ReactNode;
  replySuggestions?: ReactNode;
  standaloneOverview?: ReactNode;
  introducing: boolean;
  showProgressExample?: boolean;
  initialAnchor?: Placement | null;
}) {
  const next = !standaloneOverview && stageAdvance;
  const { setRoot, ...placement } = usePlacement(
    view.id,
    true,
    initialAnchor,
    !!(composer || next),
  );
  const { t } = useI18n();
  const [touchAudioOpen, setTouchAudioOpen] = useState(false);
  return (
    <div
      ref={setRoot}
      style={placement.style}
      data-testid="pbl-companion"
      className="pbl-compact-companion pointer-events-none absolute z-40"
      data-companion-home={placement.atHome ? '' : undefined}
      data-tools-near-top={placement.nearTop || undefined}
      data-facing={placement.start ? 'right' : 'left'}
      data-introducing={introducing || undefined}
      data-dragging={placement.dragging || undefined}
    >
      <div className="pbl-face-tools">
        <CompanionFace
          view={view}
          statusId={statusId}
          showProgressExample={showProgressExample}
          showLayoutHint={!!standaloneOverview}
          onToggle={onOpen}
          onPointerDown={placement.onPointerDown}
        />
        {indicator(
          <span
            className="pbl-audio-orbit"
            data-pbl-tour="companion-audio"
            data-audio-open={touchAudioOpen || undefined}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setTouchAudioOpen(false);
            }}
            role="group"
            aria-label={t('mobileClassroom.soundSettings')}
          >
            <button
              type="button"
              className="pbl-touch-audio-toggle"
              aria-label={t('mobileClassroom.soundSettings')}
              aria-expanded={touchAudioOpen}
              onClick={() => setTouchAudioOpen((open) => !open)}
            >
              <SlidersHorizontal size={15} aria-hidden="true" />
            </button>
            {audio(placement.start ? 'right' : 'left')}
          </span>,
          (taskLabel || recovery || inStageAction) && (
            <span className="pbl-compact-actions">
              {recovery && (
                <button
                  type="button"
                  data-testid="pbl-companion-recovery"
                  disabled={recovery.disabled}
                  onClick={recovery.run}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  <span>{recovery.label}</span>
                </button>
              )}
              {taskLabel && (
                <button type="button" data-testid="pbl-companion-task" onClick={onOpenTask}>
                  <ClipboardList size={14} aria-hidden="true" />
                  <span>{taskLabel}</span>
                </button>
              )}
              {inStageAction}
            </span>
          ),
        )}
      </div>
      {standaloneOverview && <OpeningLetterSlot>{standaloneOverview}</OpeningLetterSlot>}
      {replySuggestions && !standaloneOverview && placement.replyRoom && (
        <div
          className="pbl-compact-replies"
          data-testid="pbl-companion-reply-suggestions"
          data-below={placement.replyRoom.below || undefined}
          data-footer={!!(composer || next) || undefined}
          style={
            {
              '--pbl-replies-area': `${placement.replyRoom.width}px`,
              '--pbl-replies-inward': `${placement.replyRoom.inward}px`,
              '--pbl-replies-height': `${placement.replyRoom.height}px`,
            } as CSSProperties
          }
        >
          {replySuggestions}
        </div>
      )}
      {(composer || next) && (
        <div className="pbl-avatar-footer" data-has-next={next ? true : undefined}>
          {next && <div className="pbl-stage-shortcut">{next}</div>}
          {composer}
        </div>
      )}
    </div>
  );
}
