'use client';

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ChevronDown,
  ChevronUp,
  Loader2,
  Maximize2,
  PanelRight,
  Pause,
  Play,
  Repeat,
  Volume2,
} from 'lucide-react';
import type { AudioIndicatorState } from '@/components/roundtable/audio-indicator';
import { DEFAULT_STUDENT_AVATAR, DEFAULT_TEACHER_AVATAR } from '@/components/roundtable/constants';
import { AvatarDisplay } from '@/components/ui/avatar-display';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { PlaybackView } from '@/lib/playback';
import type { Participant } from '@/lib/types/roundtable';
import { cn } from '@/lib/utils';

type BubbleRole = 'teacher' | 'agent' | 'user';
type BubbleSide = 'left' | 'right';
type BubbleButtonState = 'play' | 'bars' | 'restart' | 'none';

const BUBBLE_WIDTH_CLASS = 'w-[min(420px,calc(100cqw-3rem))]';

const VISIBLE_PLAYBACK_PHASES = new Set<PlaybackView['phase']>([
  'lecturePlaying',
  'lecturePaused',
  'discussionActive',
  'discussionPaused',
]);

const ROLE_VISUALS: Record<
  BubbleRole,
  {
    pillSurface: string;
    pillHoverSurface: string;
    cardSurface: string;
    avatarBorder: string;
    roleText: string;
    loadingDot: string;
    barsHex: string;
  }
> = {
  teacher: {
    pillSurface: 'bg-white/80 dark:bg-gray-900/85 border-gray-200/70 dark:border-gray-700/70',
    pillHoverSurface: 'hover:bg-gray-100 dark:hover:bg-gray-800/70',
    cardSurface: 'bg-white/62 dark:bg-gray-900/82 border-gray-200/70 dark:border-gray-700/70',
    avatarBorder: 'border-purple-200 dark:border-purple-700',
    roleText: 'text-purple-500 dark:text-purple-300',
    loadingDot: 'bg-purple-400 dark:bg-purple-500',
    barsHex: '#a855f7',
  },
  agent: {
    pillSurface: 'bg-blue-50/80 dark:bg-blue-950/70 border-blue-200/70 dark:border-blue-800/60',
    pillHoverSurface: 'hover:bg-blue-100 dark:hover:bg-blue-900/70',
    cardSurface: 'bg-blue-50/60 dark:bg-blue-950/55 border-blue-200/70 dark:border-blue-800/60',
    avatarBorder: 'border-blue-300 dark:border-blue-600',
    roleText: 'text-blue-500 dark:text-blue-300',
    loadingDot: 'bg-blue-400 dark:bg-blue-500',
    barsHex: '#3b82f6',
  },
  user: {
    pillSurface:
      'bg-violet-50/80 dark:bg-violet-950/70 border-violet-200/70 dark:border-violet-800/60',
    pillHoverSurface: 'hover:bg-violet-100 dark:hover:bg-violet-900/70',
    cardSurface:
      'bg-violet-50/60 dark:bg-violet-950/55 border-violet-200/70 dark:border-violet-800/60',
    avatarBorder: 'border-violet-300 dark:border-violet-600',
    roleText: 'text-violet-500 dark:text-violet-300',
    loadingDot: 'bg-violet-400 dark:bg-violet-500',
    barsHex: '#a855f7',
  },
};

const BREATHING_BAR_ANIMATIONS = [
  'breathing-bar-1 0.6s ease-in-out infinite',
  'breathing-bar-2 0.4s ease-in-out infinite',
  'breathing-bar-3 0.5s ease-in-out infinite',
] as const;

const HEADER_ACTION_BUTTON_CLASS =
  'absolute top-2 p-1.5 rounded-full text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100/80 dark:hover:bg-gray-800/80 transition-colors duration-200 cursor-pointer z-10';

const FOOTER_ACTION_BUTTON_CLASS =
  'absolute right-2.5 bottom-2.5 z-20 p-1.5 rounded-full bg-white/40 dark:bg-gray-800/40 backdrop-blur-sm group-hover/bubble:bg-purple-100 dark:group-hover/bubble:bg-purple-900/50 transition-all duration-300 cursor-pointer';

interface PresentationSpeechOverlayProps {
  readonly playbackView: PlaybackView;
  readonly participants: Participant[];
  readonly speakingAgentId: string | null;
  readonly isTopicPending: boolean;
  readonly userAvatar?: string;
  /** Selects whether this overlay renders the left (teacher) or right (agent/user) stream. */
  readonly side?: BubbleSide;
  readonly onBubbleClick?: () => void;
  readonly audioIndicatorState?: AudioIndicatorState;
  readonly buttonState?: BubbleButtonState;
  readonly isPaused?: boolean;
}

export interface PresentationBubbleModel {
  key: string;
  role: BubbleRole;
  side: BubbleSide;
  name: string;
  avatar: string;
  text: string;
  isLoading: boolean;
  isTopicPending: boolean;
  /** Custom role caption used when the speaker is outside the standard teacher/student roles. */
  roleLabel?: string;
  /** Enables auto-scrolling and edge fade masks for longer streaming utterances. */
  follow?: boolean;
}

interface BuildBubbleModelInput {
  playbackView: PlaybackView;
  participants: Participant[];
  speakingAgentId: string | null;
  isTopicPending: boolean;
  fallbackTeacherName: string;
  fallbackStudentName: string;
  fallbackUserName: string;
  userAvatar?: string;
}

export function buildPresentationBubbleModel({
  playbackView,
  participants,
  speakingAgentId,
  isTopicPending,
  fallbackTeacherName,
  fallbackStudentName,
  fallbackUserName,
  userAvatar,
}: BuildBubbleModelInput): PresentationBubbleModel | null {
  const { phase, bubbleRole, sourceText } = playbackView;
  if (!VISIBLE_PLAYBACK_PHASES.has(phase)) {
    return null;
  }
  if (bubbleRole !== 'teacher' && bubbleRole !== 'agent' && bubbleRole !== 'user') {
    return null;
  }

  const isLoading = phase === 'discussionActive' && sourceText === '';
  if (!sourceText && !isLoading) {
    return null;
  }

  if (bubbleRole === 'teacher') {
    const teacher = participants.find((entry) => entry.role === 'teacher');
    return {
      key: 'teacher',
      role: 'teacher',
      side: 'left',
      name: teacher?.name || fallbackTeacherName,
      avatar: teacher?.avatar || DEFAULT_TEACHER_AVATAR,
      text: sourceText,
      isLoading,
      isTopicPending,
    };
  }

  if (bubbleRole === 'user') {
    const learner = participants.find((entry) => entry.role === 'user');
    return {
      key: 'user',
      role: 'user',
      side: 'right',
      name: learner?.name || fallbackUserName,
      avatar: userAvatar || learner?.avatar || DEFAULT_STUDENT_AVATAR,
      text: sourceText,
      isLoading,
      isTopicPending,
    };
  }

  const activeAgent = speakingAgentId
    ? participants.find(
        (entry) =>
          entry.id === speakingAgentId && entry.role !== 'teacher' && entry.role !== 'user',
      )
    : undefined;

  return {
    key: `agent-${speakingAgentId || 'unknown'}`,
    role: 'agent',
    side: 'right',
    name: activeAgent?.name || fallbackStudentName,
    avatar: activeAgent?.avatar || DEFAULT_STUDENT_AVATAR,
    text: sourceText,
    isLoading,
    isTopicPending,
  };
}

function resolveScrollFadeMask(above: boolean, below: boolean): string | undefined {
  if (above && below) {
    return '[mask-image:linear-gradient(to_bottom,transparent,#000_28px,#000_calc(100%-28px),transparent)]';
  }
  if (above) {
    return '[mask-image:linear-gradient(to_bottom,transparent,#000_28px)]';
  }
  if (below) {
    return '[mask-image:linear-gradient(to_bottom,#000_calc(100%-28px),transparent)]';
  }
  return undefined;
}

function resolveDockOffsetClass(hasExpand: boolean, hasCollapse: boolean): string {
  if (hasExpand && hasCollapse) {
    return 'right-[4.75rem]';
  }
  if (hasExpand || hasCollapse) {
    return 'right-9';
  }
  return 'right-2';
}

function CollapsedSpeakerPill({
  bubble,
  onExpand,
  onPlayPause,
  isPaused,
}: {
  readonly bubble: PresentationBubbleModel;
  readonly onExpand: () => void;
  readonly onPlayPause?: () => void;
  readonly isPaused?: boolean;
}) {
  const visuals = ROLE_VISUALS[bubble.role];

  return (
    <div className="flex items-center gap-2" onClick={onExpand}>
      <div
        className={cn(
          'flex items-center gap-2 px-3 py-1.5 rounded-full border backdrop-blur-xl shadow-md cursor-pointer transition-all duration-200',
          'hover:shadow-lg hover:scale-[1.02] active:scale-[0.98]',
          visuals.pillSurface,
        )}
      >
        <div
          className={cn(
            'w-6 h-6 rounded-full overflow-hidden border shrink-0',
            visuals.avatarBorder,
          )}
        >
          <AvatarDisplay src={bubble.avatar} alt={bubble.name} />
        </div>
        <span className="text-xs font-medium text-gray-700 dark:text-gray-200 truncate max-w-[120px]">
          {bubble.name}
        </span>
        <ChevronUp className="w-3 h-3 text-gray-400 dark:text-gray-500 shrink-0" />
      </div>
      {onPlayPause && (
        <div
          onClick={(event) => {
            event.stopPropagation();
            onPlayPause();
          }}
          className={cn(
            'p-2 rounded-full border backdrop-blur-xl shadow-md cursor-pointer transition-all duration-200',
            'hover:shadow-lg hover:scale-[1.02] active:scale-[0.98]',
            visuals.pillSurface,
            visuals.pillHoverSurface,
          )}
        >
          {isPaused ? (
            <Play className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400 ml-0.5" />
          ) : (
            <Pause className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400" />
          )}
        </div>
      )}
    </div>
  );
}

function BubblePlaybackControl({
  role,
  buttonState,
  isPaused,
  onClick,
}: {
  readonly role: BubbleRole;
  readonly buttonState: Exclude<BubbleButtonState, 'none'>;
  readonly isPaused?: boolean;
  readonly onClick?: () => void;
}) {
  const barsColor = ROLE_VISUALS[role].barsHex;

  const handleControlClick = (event: React.MouseEvent) => {
    event.stopPropagation();
    onClick?.();
  };

  if (buttonState === 'play') {
    return (
      <div onClick={handleControlClick} className={FOOTER_ACTION_BUTTON_CLASS}>
        <Play className="w-3.5 h-3.5 text-gray-400 dark:text-gray-500 group-hover/bubble:text-purple-600 dark:group-hover/bubble:text-purple-400 ml-0.5" />
      </div>
    );
  }

  if (buttonState === 'restart') {
    return (
      <div onClick={handleControlClick} className={FOOTER_ACTION_BUTTON_CLASS}>
        <Repeat className="w-3.5 h-3.5 text-gray-400 dark:text-gray-500 group-hover/bubble:text-purple-600 dark:group-hover/bubble:text-purple-400" />
      </div>
    );
  }

  return (
    <div onClick={handleControlClick} className={FOOTER_ACTION_BUTTON_CLASS}>
      {isPaused ? (
        <Play className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400 group-hover/bubble:text-purple-600 dark:group-hover/bubble:text-purple-400 ml-0.5" />
      ) : (
        <>
          <div className="flex gap-0.5 items-end justify-center h-3.5 w-3.5 group-hover/bubble:hidden">
            {BREATHING_BAR_ANIMATIONS.map((animation) => (
              <div
                key={animation}
                className="w-1 rounded-full"
                style={{ backgroundColor: barsColor, animation }}
              />
            ))}
          </div>
          <Pause className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400 hidden group-hover/bubble:block" />
        </>
      )}
    </div>
  );
}

/** Shared speech bubble surface used by classroom playback and PBL narration overlays. */
export function PresentationBubbleCard({
  bubble,
  onClick,
  onCollapse,
  onExpand,
  onDock,
  footer,
  content,
  audioIndicatorState,
  buttonState,
  isPaused,
}: {
  readonly bubble: PresentationBubbleModel;
  readonly onClick?: () => void;
  readonly onCollapse?: () => void;
  /** Opens the full conversation thread associated with this bubble. */
  readonly onExpand?: () => void;
  /** Docks the conversation beside the workspace instead of floating over it. */
  readonly onDock?: () => void;
  /** Optional footer slot rendered beneath the utterance body (e.g., tool activity). */
  readonly footer?: ReactNode;
  /** Optional rich transcript slot replacing the plain text paragraph. */
  readonly content?: ReactNode;
  readonly audioIndicatorState?: AudioIndicatorState;
  readonly buttonState?: BubbleButtonState;
  readonly isPaused?: boolean;
}) {
  const { t } = useI18n();
  const visuals = ROLE_VISUALS[bubble.role];
  const [scrollEdges, setScrollEdges] = useState({ above: false, below: false });
  const bodyRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef({ pinnedToBottom: true, lastTextLength: 0 });

  const follow = Boolean(bubble.follow);
  const textLength = bubble.text.length;

  const syncScrollEdges = (node: HTMLDivElement) => {
    const above = node.scrollTop > 2;
    const below = node.scrollHeight - node.scrollTop - node.clientHeight > 2;
    setScrollEdges((prev) =>
      prev.above === above && prev.below === below ? prev : { above, below },
    );
  };

  useLayoutEffect(() => {
    const node = bodyRef.current;
    if (!node || !follow) {
      return;
    }
    if (textLength < autoScrollRef.current.lastTextLength) {
      autoScrollRef.current.pinnedToBottom = true;
    }
    autoScrollRef.current.lastTextLength = textLength;
    if (autoScrollRef.current.pinnedToBottom) {
      node.scrollTop = node.scrollHeight;
    }
    syncScrollEdges(node);
  }, [follow, textLength]);

  const roleCaption =
    bubble.roleLabel ??
    (bubble.role === 'user'
      ? t('roundtable.you')
      : bubble.role === 'agent'
        ? t('settings.agentRoles.student')
        : t('settings.agentRoles.teacher'));

  const showPlaybackControl =
    bubble.role !== 'user' && !bubble.isLoading && buttonState && buttonState !== 'none';

  return (
    <div
      aria-live="polite"
      onClick={onClick}
      className={cn(
        'relative w-full min-w-0 rounded-3xl border backdrop-blur-xl shadow-[0_18px_50px_-20px_rgba(0,0,0,0.45)] overflow-hidden group/bubble',
        onClick && 'cursor-pointer',
        visuals.cardSurface,
      )}
    >
      <div className="flex items-center gap-3 px-4 pt-3 pb-2">
        <div
          className={cn(
            'w-10 h-10 rounded-full overflow-hidden border-2 shadow-sm shrink-0',
            visuals.avatarBorder,
          )}
        >
          <AvatarDisplay src={bubble.avatar} alt={bubble.name} />
        </div>
        <div className="min-w-0">
          <div
            className={cn(
              'text-[11px] font-semibold uppercase tracking-[0.16em]',
              visuals.roleText,
            )}
          >
            {roleCaption}
          </div>
          <div className="flex items-center gap-1.5">
            <div className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
              {bubble.name}
            </div>
            {audioIndicatorState === 'generating' && (
              <Loader2 className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400 animate-spin" />
            )}
            {audioIndicatorState === 'playing' && (
              <Volume2 className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400" />
            )}
          </div>
        </div>

        {onDock && (
          <div
            role="button"
            data-testid="bubble-dock"
            title={t('pblV3.board.dock')}
            aria-label={t('pblV3.board.dock')}
            onClick={(event) => {
              event.stopPropagation();
              onDock();
            }}
            className={cn(
              HEADER_ACTION_BUTTON_CLASS,
              resolveDockOffsetClass(Boolean(onExpand), Boolean(onCollapse)),
            )}
          >
            <PanelRight className="w-3.5 h-3.5" />
          </div>
        )}
        {onExpand && (
          <div
            role="button"
            data-testid="bubble-expand"
            onClick={(event) => {
              event.stopPropagation();
              onExpand();
            }}
            className={cn(HEADER_ACTION_BUTTON_CLASS, onCollapse ? 'right-9' : 'right-2')}
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </div>
        )}
        {onCollapse && (
          <div
            role="button"
            data-testid="bubble-collapse"
            onClick={(event) => {
              event.stopPropagation();
              onCollapse();
            }}
            className={cn(HEADER_ACTION_BUTTON_CLASS, 'right-2')}
          >
            <ChevronDown className="w-4 h-4" />
          </div>
        )}
      </div>

      <div
        ref={bodyRef}
        onScroll={
          follow
            ? (event) => {
                const node = event.currentTarget;
                autoScrollRef.current.pinnedToBottom =
                  node.scrollHeight - node.scrollTop - node.clientHeight < 8;
                syncScrollEdges(node);
              }
            : undefined
        }
        className={cn(
          'ml-4 mr-10 mb-4 overflow-y-auto scrollbar-hide',
          follow ? 'max-h-[var(--bubble-room,min(26rem,55vh))]' : 'max-h-[140px]',
          follow && resolveScrollFadeMask(scrollEdges.above, scrollEdges.below),
        )}
      >
        {bubble.isLoading ? (
          <div className="flex gap-1 items-center py-1">
            {[0, 0.2, 0.4].map((delay) => (
              <motion.div
                key={delay}
                animate={{ opacity: [0.3, 1, 0.3] }}
                transition={{ repeat: Infinity, duration: 1, delay }}
                className={cn('w-1.5 h-1.5 rounded-full', visuals.loadingDot)}
              />
            ))}
          </div>
        ) : content ? (
          content
        ) : (
          <p className="text-[15px] leading-relaxed whitespace-pre-wrap break-words text-gray-800 dark:text-gray-100">
            {bubble.text}
            {bubble.isTopicPending && (
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-red-500 ml-1 align-middle" />
            )}
          </p>
        )}
      </div>

      {footer && <div className="mx-4 mb-4 -mt-1">{footer}</div>}

      {showPlaybackControl && (
        <BubblePlaybackControl
          role={bubble.role}
          buttonState={buttonState}
          isPaused={isPaused}
          onClick={onClick}
        />
      )}
    </div>
  );
}

export function PresentationSpeechOverlay({
  playbackView,
  participants,
  speakingAgentId,
  isTopicPending,
  userAvatar,
  side = 'left',
  onBubbleClick,
  audioIndicatorState,
  buttonState,
  isPaused,
}: PresentationSpeechOverlayProps) {
  const { t } = useI18n();
  const [isCollapsed, setIsCollapsed] = useState(false);

  const bubble = buildPresentationBubbleModel({
    playbackView,
    participants,
    speakingAgentId,
    isTopicPending,
    fallbackTeacherName: t('roundtable.teacher'),
    fallbackStudentName: t('settings.agentRoles.student'),
    fallbackUserName: t('roundtable.you'),
    userAvatar,
  });

  const activeBubble = bubble && bubble.side === side ? bubble : null;

  const renderCardOrPill = (model: PresentationBubbleModel) => (
    <AnimatePresence mode="wait" initial={false}>
      {isCollapsed ? (
        <motion.div
          key="collapsed"
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.9 }}
          transition={{ duration: 0.18 }}
        >
          <CollapsedSpeakerPill
            bubble={model}
            onExpand={() => setIsCollapsed(false)}
            onPlayPause={onBubbleClick}
            isPaused={isPaused}
          />
        </motion.div>
      ) : (
        <motion.div
          key="expanded"
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.95 }}
          transition={{ duration: 0.18 }}
          className={BUBBLE_WIDTH_CLASS}
        >
          <PresentationBubbleCard
            bubble={model}
            onClick={onBubbleClick}
            onCollapse={() => setIsCollapsed(true)}
            audioIndicatorState={audioIndicatorState}
            buttonState={buttonState}
            isPaused={isPaused}
          />
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (side === 'left') {
    return (
      <div className="absolute inset-0 pointer-events-none">
        <AnimatePresence mode="wait">
          {activeBubble && (
            <motion.div
              key={activeBubble.key}
              initial={{ opacity: 0, x: -20, y: 12 }}
              animate={{ opacity: 1, x: 0, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.22, ease: [0.21, 1, 0.36, 1] }}
              className="absolute bottom-6 left-6 z-30 pointer-events-auto @max-[36rem]:bottom-[4.75rem] @max-[36rem]:left-3"
            >
              {renderCardOrPill(activeBubble)}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  }

  return (
    <AnimatePresence mode="wait">
      {activeBubble && (
        <motion.div
          key={activeBubble.key}
          initial={{ opacity: 0, x: 20, y: 12 }}
          animate={{ opacity: 1, x: 0, y: 0 }}
          exit={{ opacity: 0, y: 8 }}
          transition={{ duration: 0.22, ease: [0.21, 1, 0.36, 1] }}
          className="pointer-events-auto"
        >
          {renderCardOrPill(activeBubble)}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
