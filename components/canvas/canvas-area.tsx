'use client';

import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
  type ReactNode,
} from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { ArrowLeft, ClosedCaption, Ellipsis, Play, Pause } from 'lucide-react';
import { cn } from '@/lib/utils';
import { TechnicalDetails } from '@/components/technical-details';
import { SceneRenderer } from '@/components/stage/scene-renderer';
import { SceneProvider } from '@/lib/contexts/scene-context';
import { Whiteboard } from '@/components/whiteboard';
import { CanvasToolbar } from '@/components/canvas/canvas-toolbar';
import type { CanvasToolbarProps } from '@/components/canvas/canvas-toolbar';
import type { Scene, StageMode } from '@/lib/types/stage';
import { useI18n } from '@/lib/hooks/use-i18n';
import { ContainBox } from '@/components/edit/ContainBox';
import { useStageStore } from '@/lib/store';
import { useInWorkbenchPanel } from '@/lib/workbench/panel-context';
import { useWorkbenchShellExtensions } from '@/lib/workbench/shell-extensions';
import {
  CourseHostAction,
  CourseHostMenuItem,
  useCourseHostActions,
} from '@/components/workbench/CourseToolbar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { PPTElement, PPTElementLink } from '@openmaic/dsl';
import type { WhiteboardElementReference } from '@/lib/types/chat';
import { SlideElementPickOverlay } from '@/components/canvas/slide-element-pick-overlay';

interface CanvasAreaProps extends CanvasToolbarProps {
  readonly revealControlsRef?: Ref<() => void>;
  readonly mobileCourseName?: string;
  readonly onMobileBack?: () => void;
  readonly mobileSpeech?: string | null;
  readonly currentScene: Scene | null;
  readonly mode: StageMode;
  readonly hideToolbar?: boolean;
  readonly isPendingScene?: boolean;
  readonly isGenerationFailed?: boolean;
  readonly generationFailureMessage?: string;
  readonly generationFailureDetail?: { errorCode?: string; message?: string };
  /** The pending scene will never be produced (its generation was interrupted). */
  readonly isGenerationInterrupted?: boolean;
  readonly onRetryGeneration?: () => void;
  readonly elementPickActive?: boolean;
  readonly whiteboardElementReference?: WhiteboardElementReference;
  readonly onPickWhiteboardElement?: (element: PPTElement) => void;
  readonly onPickElement?: (element: PPTElement) => void;
  readonly onCancelElementPick?: () => void;
  /** A link on the slide was clicked. */
  readonly onLinkClick?: (link: PPTElementLink) => void;
}

/** The host's buttons in the row over the page on a phone: in its colour, as easy to hit. */
const MOBILE_HOST_BUTTON =
  'grid size-11 shrink-0 place-items-center rounded-lg disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60';

export function CanvasArea({
  mobile = false,
  revealControlsRef,
  mobileCourseName,
  onMobileBack,
  mobileSpeech,
  currentScene,
  currentSceneIndex,
  scenesCount,
  mode,
  engineState,
  isLiveSession,
  isSoftClosing,
  softCloseDeadline,
  whiteboardOpen,
  sidebarCollapsed,
  chatCollapsed,
  onToggleSidebar,
  onToggleChat,
  onPrevSlide,
  onNextSlide,
  onPlayPause,
  onWhiteboardClose,
  isPresenting,
  onTogglePresentation,
  showStopDiscussion,
  onStopDiscussion,
  onContinueDiscussion,
  hideToolbar,
  isPendingScene,
  isGenerationFailed,
  generationFailureMessage,
  generationFailureDetail,
  isGenerationInterrupted,
  onRetryGeneration,
  elementPickActive,
  whiteboardElementReference,
  onPickElement,
  onPickWhiteboardElement,
  onCancelElementPick,
  onLinkClick,
}: CanvasAreaProps) {
  const { t } = useI18n();
  const inWorkbenchPanel = useInWorkbenchPanel();
  const [mobileControls, setMobileControls] = useState(true);
  const [captions, setCaptions] = useState(false);
  const { sceneActions } = useWorkbenchShellExtensions();
  const courseId = useStageStore((s) => s.stage?.id);
  const courseName = useStageStore((s) => s.stage?.name);
  const host = useCourseHostActions(
    mobile && courseId ? { id: courseId, name: courseName ?? '' } : null,
  );
  const hostMenuItems = host?.menuItems ?? [];
  const mobileHideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // A tap that starts playback leaves the controls up until they hide by themselves.
  const canvasTapped = useRef(false);
  const revealMobileControls = useCallback((autoHide: boolean) => {
    clearTimeout(mobileHideTimer.current);
    setMobileControls(true);
    if (autoHide)
      mobileHideTimer.current = setTimeout(() => {
        canvasTapped.current = false;
        setMobileControls(false);
      }, 2000);
  }, []);
  useLayoutEffect(() => {
    if (!mobile) return;
    clearTimeout(mobileHideTimer.current);
    if (
      (engineState === 'playing' && !canvasTapped.current) ||
      currentScene?.type === 'quiz' ||
      whiteboardOpen
    ) {
      canvasTapped.current = false;
      // Keep the playing canvas, quiz and open whiteboard clear of the player overlay.
      // eslint-disable-next-line react-hooks/set-state-in-effect -- switch presentation chrome with the scene
      setMobileControls(false);
    } else {
      revealMobileControls(true);
    }
    return () => clearTimeout(mobileHideTimer.current);
  }, [
    mobile,
    engineState,
    currentScene?.id,
    currentScene?.type,
    whiteboardOpen,
    revealMobileControls,
  ]);
  const toggleMobileControls = useCallback(() => {
    clearTimeout(mobileHideTimer.current);
    setMobileControls((visible) => !visible);
  }, []);
  useImperativeHandle(
    revealControlsRef,
    () => () => {
      if (!mobile || whiteboardOpen || currentScene?.type === 'quiz') return;
      revealMobileControls(currentScene?.type === 'interactive');
    },
    [mobile, whiteboardOpen, currentScene?.type, revealMobileControls],
  );
  const showControls = mode === 'playback' && !whiteboardOpen;
  const reduceMotion = useReducedMotion();
  const [flash, setFlash] = useState<{ id: number; icon: 'play' | 'pause' } | null>(null);

  const handleSlideClick = useCallback(
    (e: React.MouseEvent) => {
      if (!showControls || (!mobile && isLiveSession) || currentScene?.type !== 'slide') return;
      // The speaker of a slide plays its own sound, not the page.
      if ((e.target as Element).closest('[data-audio-element]')) return;
      // Don't trigger page play/pause when clicking inside a video element's visual area.
      // Video elements may be visually covered by other slide elements (e.g. text),
      // so we check click coordinates against all video element bounding rects.
      const container = e.currentTarget as HTMLElement;
      const videoEls = container.querySelectorAll('[data-video-element]');
      for (const el of videoEls) {
        const rect = el.getBoundingClientRect();
        if (
          e.clientX >= rect.left &&
          e.clientX <= rect.right &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom
        ) {
          return;
        }
      }
      if (isLiveSession) {
        toggleMobileControls();
        return;
      }
      if (mobile) {
        canvasTapped.current = true;
        revealMobileControls(true);
      }
      if (!reduceMotion) {
        const icon = engineState === 'playing' ? 'pause' : 'play';
        setFlash((last) => ({ id: (last?.id ?? 0) + 1, icon }));
      }
      onPlayPause();
    },
    [
      showControls,
      isLiveSession,
      onPlayPause,
      currentScene?.type,
      mobile,
      toggleMobileControls,
      revealMobileControls,
      reduceMotion,
      engineState,
    ],
  );

  const whiteboardLayer = (
    <div className={cn('absolute inset-0 pointer-events-none', mobile ? 'z-[120]' : 'z-[110]')}>
      <SceneProvider>
        <Whiteboard
          isOpen={whiteboardOpen}
          onClose={onWhiteboardClose}
          mobile={mobile}
          elementPickActive={elementPickActive && whiteboardOpen}
          whiteboardElementReference={whiteboardElementReference}
          onPickElement={onPickWhiteboardElement}
          onCancelElementPick={onCancelElementPick}
        />
      </SceneProvider>
    </div>
  );

  const onQuiz = currentScene?.type === 'quiz';
  // In the row over the page, or on a quiz, which never shows that row, in its bar.
  const hostActions =
    mobile && courseId && (host || sceneActions) ? (
      <div
        className={cn('mobile-canvas-host', onQuiz && 'ms-auto shrink-0')}
        // Whoever uses one is not done with the row: it stays until the next tap.
        onClick={(event) => {
          event.stopPropagation();
          clearTimeout(mobileHideTimer.current);
        }}
      >
        {currentScene && !isPendingScene ? sceneActions?.(courseId, currentScene.id) : null}
        {host?.primary ? (
          <CourseHostAction
            action={host.primary}
            className={MOBILE_HOST_BUTTON}
            iconClassName="size-[22px]"
          />
        ) : null}
        {/* The host's More menu entries, a tap away: there is no More menu here. */}
        {hostMenuItems.length > 0 ? (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="mobile-course-host-menu"
                aria-label={t('stage.moreActions')}
                className={MOBILE_HOST_BUTTON}
              >
                <Ellipsis size={22} aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" sideOffset={8} className="min-w-[200px]">
              {hostMenuItems.map((item) => (
                <CourseHostMenuItem key={item.id} item={item} />
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
    ) : null;

  return (
    <div
      data-mobile-canvas={mobile || undefined}
      className="w-full h-full flex flex-col bg-gray-50 dark:bg-gray-900"
    >
      {mobile && onQuiz && !whiteboardOpen && (
        <div
          data-testid="mobile-quiz-navigation"
          className="flex h-11 shrink-0 items-center gap-1 bg-background px-1 text-foreground"
        >
          <button
            type="button"
            className="grid size-11 shrink-0 place-items-center rounded-lg active:bg-muted"
            onClick={onMobileBack}
            aria-label={t('common.back')}
          >
            <ArrowLeft size={20} aria-hidden="true" />
          </button>
          <span className="min-w-0 truncate pe-3 text-[13px] font-medium">{mobileCourseName}</span>
          {hostActions}
        </div>
      )}
      {/* Slide area — takes remaining space */}
      <div
        className={cn(
          'flex-1 min-h-0 relative overflow-hidden flex items-center justify-center p-2 transition-colors duration-500',
          currentScene?.type === 'interactive'
            ? 'bg-blue-50/30 dark:bg-blue-900/10'
            : 'bg-gray-50/30 dark:bg-gray-900/30',
        )}
      >
        <StageViewport
          workbench={inWorkbenchPanel}
          fillContainer={
            (mobile && currentScene?.type === 'quiz') ||
            currentScene?.type === 'interactive' ||
            (currentScene?.content.type === 'pbl' && !!currentScene.content.projectV3)
          }
          className={cn(
            // Only its colours ease, between scene types. Its size must not: a box
            // measured on mount would otherwise visibly shrink to 16:9 every time.
            'bg-white dark:bg-gray-800 shadow-2xl rounded-lg overflow-hidden relative transition-[background-color,box-shadow] duration-700',
            mobile && 'rounded-none shadow-none',
            showControls && !isLiveSession && currentScene?.type === 'slide' && 'cursor-pointer',
            currentScene?.type === 'interactive'
              ? 'shadow-blue-200/50 dark:shadow-blue-900/50 ring-1 ring-blue-900/5 dark:ring-blue-500/10'
              : 'shadow-gray-200/50 dark:shadow-gray-800/50 ring-1 ring-gray-950/5 dark:ring-white/5',
          )}
          onClick={handleSlideClick}
        >
          {!mobile && whiteboardLayer}

          {/* Scene Content */}
          {currentScene && !whiteboardOpen && (
            <div className="absolute inset-0">
              <SceneProvider>
                <SceneRenderer scene={currentScene} mode={mode} onLinkClick={onLinkClick} />
              </SceneProvider>
            </div>
          )}

          {elementPickActive &&
            !whiteboardOpen &&
            onPickElement &&
            onCancelElementPick &&
            currentScene?.type === 'slide' &&
            currentScene.content.type === 'slide' && (
              <SlideElementPickOverlay
                scene={currentScene}
                onPick={onPickElement}
                onCancel={onCancelElementPick}
              />
            )}

          {/* Pending Scene Loading Overlay */}
          <AnimatePresence>
            {isPendingScene && !currentScene && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.4, ease: 'easeOut' }}
                className="absolute inset-0 z-[105] flex flex-col items-center justify-center-safe overflow-y-auto bg-white dark:bg-gray-800"
              >
                {isGenerationFailed || isGenerationInterrupted ? (
                  <div className="flex flex-col items-center gap-3">
                    <div className="w-12 h-12 rounded-full bg-red-50 dark:bg-red-900/20 flex items-center justify-center">
                      <svg
                        className="w-6 h-6 text-red-400 dark:text-red-500"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={1.5}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z"
                        />
                      </svg>
                    </div>
                    <span className="max-w-md px-4 text-center text-sm text-red-500 dark:text-red-400 font-medium">
                      {isGenerationInterrupted
                        ? t('stage.generationInterrupted')
                        : (generationFailureMessage ?? t('stage.generationFailed'))}
                    </span>
                    {!isGenerationInterrupted && (
                      <div className="w-full max-w-md px-4">
                        <TechnicalDetails
                          code={generationFailureDetail?.errorCode}
                          message={generationFailureDetail?.message}
                          onRetry={onRetryGeneration}
                        />
                      </div>
                    )}
                    {onRetryGeneration && !isGenerationInterrupted && (
                      <button
                        onClick={onRetryGeneration}
                        className="mt-1 px-4 py-1.5 text-xs font-medium rounded-full bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/40 transition-colors active:scale-95"
                      >
                        {t('generation.retryScene')}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-4">
                    {/* Spinner */}
                    <div className="relative w-12 h-12">
                      <div className="absolute inset-0 rounded-full border-2 border-gray-100 dark:border-gray-700" />
                      <div className="absolute inset-0 rounded-full border-2 border-transparent border-t-purple-500 dark:border-t-purple-400 animate-spin" />
                    </div>
                    {/* Text */}
                    <motion.span
                      initial={{ opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ delay: 0.2, duration: 0.3 }}
                      className="text-sm text-gray-400 dark:text-gray-500 font-medium"
                    >
                      {t('stage.generatingNextPage')}
                    </motion.span>
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>

          {/* Scene Number Badge */}
          {currentScene && (
            <div
              data-canvas-page-number
              className="absolute top-4 right-4 text-gray-200 dark:text-gray-700 font-black text-4xl opacity-50 pointer-events-none select-none mix-blend-multiply dark:mix-blend-screen"
            >
              {(currentSceneIndex + 1).toString().padStart(2, '0')}
            </div>
          )}

          {/* What a click on the page just did: play or pause. */}
          {flash && (
            <div
              key={flash.id}
              data-testid="playback-flash"
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-[102] flex animate-out items-center justify-center fade-out fill-mode-forwards zoom-out-125 duration-500"
              onAnimationEnd={() => setFlash(null)}
            >
              <div className="flex size-14 items-center justify-center rounded-full bg-black/50 text-white">
                {flash.icon === 'play' ? (
                  <Play className="ml-0.5 size-6 fill-current" />
                ) : (
                  <Pause className="size-6 fill-current" />
                )}
              </div>
            </div>
          )}
        </StageViewport>
        {mobile && whiteboardLayer}
        {mobile && (
          <>
            <div
              className="mobile-canvas-chrome"
              data-visible={mobileControls}
              inert={!mobileControls}
            >
              <div className="mobile-canvas-header">
                <button type="button" onClick={onMobileBack} aria-label={t('common.back')}>
                  <ArrowLeft size={20} />
                </button>
                <span>{mobileCourseName}</span>
              </div>
              <div className="mobile-canvas-footer">
                {!onQuiz && hostActions}
                <button
                  type="button"
                  aria-label={t('mobileClassroom.captions')}
                  aria-pressed={captions}
                  onClick={() => setCaptions((value) => !value)}
                >
                  <ClosedCaption size={22} />
                </button>
                <button
                  type="button"
                  aria-label={t(isPresenting ? 'stage.exitFullscreen' : 'stage.fullscreen')}
                  aria-pressed={isPresenting}
                  onClick={onTogglePresentation}
                >
                  <svg
                    width="22"
                    height="22"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="3" y="2" width="12" height="20" rx="2.5" />
                    <path d="M19 8h1a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-1" />
                  </svg>
                </button>
              </div>
            </div>
            {currentScene?.type === 'interactive' && !mobileControls && !whiteboardOpen && (
              <button
                type="button"
                className="mobile-canvas-menu absolute top-0 right-0 z-[116] grid size-11 place-items-center text-violet-600"
                onClick={() => revealMobileControls(true)}
                aria-label={t('mobileClassroom.controls')}
                aria-expanded={false}
              >
                <Ellipsis size={20} />
              </button>
            )}
            {captions && mobileSpeech && !whiteboardOpen && currentScene?.type !== 'quiz' && (
              <div className="mobile-canvas-caption">{mobileSpeech}</div>
            )}
          </>
        )}
      </div>

      {/* ── Canvas Toolbar — in document flow, only when not merged into roundtable ── */}
      {!hideToolbar && (
        <CanvasToolbar
          className={cn(
            'shrink-0 h-9 px-2',
            'bg-white/80 dark:bg-gray-800/80 backdrop-blur-xl',
            'border-t border-gray-200/40 dark:border-gray-700/40',
          )}
          currentSceneIndex={currentSceneIndex}
          scenesCount={scenesCount}
          engineState={engineState}
          isLiveSession={isLiveSession}
          isSoftClosing={isSoftClosing}
          softCloseDeadline={softCloseDeadline}
          whiteboardOpen={whiteboardOpen}
          sidebarCollapsed={sidebarCollapsed}
          chatCollapsed={chatCollapsed}
          onToggleSidebar={onToggleSidebar}
          onToggleChat={onToggleChat}
          onPrevSlide={onPrevSlide}
          onNextSlide={onNextSlide}
          onPlayPause={onPlayPause}
          onWhiteboardClose={onWhiteboardClose}
          isPresenting={isPresenting}
          onTogglePresentation={onTogglePresentation}
          showStopDiscussion={showStopDiscussion}
          onStopDiscussion={onStopDiscussion}
          onContinueDiscussion={onContinueDiscussion}
        />
      )}
    </div>
  );
}

function StageViewport({
  workbench,
  fillContainer,
  className,
  onClick,
  children,
}: {
  readonly workbench: boolean;
  readonly fillContainer: boolean;
  readonly className?: string;
  readonly onClick?: (event: React.MouseEvent) => void;
  readonly children: ReactNode;
}) {
  if (fillContainer) {
    return (
      <div className={cn('h-full w-full', className)} onClick={onClick}>
        {children}
      </div>
    );
  }
  if (!workbench) {
    return (
      <div
        className={cn('aspect-[16/9] h-full max-h-full max-w-full', className)}
        onClick={onClick}
      >
        {children}
      </div>
    );
  }
  return (
    <ContainBox fit="contain" className={className}>
      <div className="relative h-full w-full" onClick={onClick}>
        {children}
      </div>
    </ContainBox>
  );
}
