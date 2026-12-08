'use client';
import {
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { TextBlock } from '@/components/workbench/chat/text-block';
import { parseFileReference, type FileReference } from '@/lib/pbl/v3/file-reference';
import { useI18n } from '@/lib/hooks/use-i18n';
import { learnerFacingRole } from '@/lib/pbl/v3/mentor-identity';
import type { LearningConversationEntry } from '@/lib/pbl/v3/conversation';
import {
  learnerTurn,
  suggestedReplies,
  type NarrationProgress,
  type NarrationTarget,
} from '@/lib/pbl/v3/narration';
import {
  continueActionLabel,
  stageCompletionCopy,
  TASK_DRAWER_LINK,
} from '@/lib/pbl/v3/presentation';
import type { LearningView } from '@/lib/pbl/v3/types';
import type { CompanionAnchor } from './companion-placement';
import { companionActivity } from './companion-activity';
import { CompanionIndicator, CompactCompanionIndicator } from './companion-indicator';
import { useSettingsStore } from '@/lib/store/settings';
import { Companion, CompactCompanion } from './companion';
import { createPortal } from 'react-dom';
import { AssistantAudioControls } from './assistant-audio-controls';
import { ExplainBoard } from './explain-board';
import { NarrationBubble } from './narration-bubble';
import { OverviewArrival } from './overview-arrival';
import { TeachingRunNotice, type OpeningFailure } from './teaching-run-notice';
import { Narrated, type useNarration } from './use-narration';

export interface NarrationCommands {
  stop?: () => void;
  togglePause?: () => void;
  /** Capture the local command before sending it and settle it with the HTTP outcome. */
  beginRetry?: (commandId: string) => (accepted: boolean) => void;
}

/** Keep learner interruptions on the same playhead in every panel layout. */
function NarrationInterruption({
  controlRef,
  stop,
  beginRetry,
  togglePause,
  playbackPaused,
  onPlaybackChange,
}: NarrationCommands & {
  controlRef: { current: NarrationCommands | null };
  playbackPaused: boolean | null;
  onPlaybackChange?: (paused: boolean | null) => void;
}) {
  useLayoutEffect(() => {
    controlRef.current = { stop, beginRetry, togglePause };
    return () => {
      controlRef.current = null;
    };
  }, [controlRef, stop, beginRetry, togglePause]);
  useLayoutEffect(() => {
    onPlaybackChange?.(playbackPaused);
    return () => onPlaybackChange?.(null);
  }, [onPlaybackChange, playbackPaused]);
  return null;
}

/** How the whole conversation is shown: put away, as a window, or docked beside the work. */
export type AssistantMode = 'closed' | 'window' | 'docked';

/**
 * The conversation as the role tells it, over the work area: the whiteboard window, and the
 * role as a companion at the corner with what it is saying, what the stage asks of the learner,
 * and the learner's way to answer. It is the same conversation stream the docked pane lists,
 * told through one playhead; `onTold` reports how far that has got, so the pane shows the same.
 */
export function CompanionLayer({
  view,
  board,
  boardOpen,
  onBoard,
  onPoint,
  onTold,
  waitingToStart,
  startAction,
  exitDisabled,
  replyWaitReason,
  openingFailure,
  task,
  onOpenTask,
  onOpenFile,
  assistantMode,
  audioSlot,
  indicatorSlot,
  compactComposer,
  standaloneOverview,
  faceAnchor,
  compactTaskLabel,
  compactTestAction,
  compactStageAdvance,
  compactTestResult,
  narrationCommand,
  onPlaybackChange,
  onAssistantMode,
  introducing,
  pendingAction,
  pendingMessage,
  pending,
  disabled,
  blockedReason,
  inputId,
  text,
  onTextChange,
  speechActive,
  onSpeechActiveChange,
  command,
}: {
  view: LearningView;
  board: NonNullable<LearningView['explainBoard']>;
  /** The whiteboard window is in view. */
  boardOpen: boolean;
  /** The role, or the learner, brings the whiteboard into view or puts it away. */
  onBoard: (show: boolean) => void;
  onPoint: (point: NarrationTarget | null) => void;
  onTold: (told: NarrationProgress | null) => void;
  /** Nothing has started yet: the role greets the learner and offers the way to begin. */
  waitingToStart: boolean;
  /** The full overview with its explicit start action, shared with both panel layouts. */
  startAction: ReactNode;
  exitDisabled?: boolean;
  replyWaitReason?: string;
  openingFailure?: OpeningFailure;
  /** What the stage asks of the learner here: a decision, the quiz, the tests and their result. */
  task: ReactNode;
  onOpenTask: () => void;
  onOpenFile?: (reference: FileReference) => void;
  assistantMode: AssistantMode;
  audioSlot?: HTMLDivElement | null;
  indicatorSlot?: HTMLSpanElement | null;
  compactComposer?: ReactNode;
  standaloneOverview?: ReactNode;
  faceAnchor?: CompanionAnchor | null;
  compactTaskLabel?: string;
  compactTestAction?: ReactNode;
  compactStageAdvance?: ReactNode;
  compactTestResult?: { label: string; detail: string; tone: 'success' | 'danger' | 'neutral' };
  narrationCommand?: { current: NarrationCommands | null };
  /** null when this tab has no delivery to pause or resume. */
  onPlaybackChange?: (paused: boolean | null) => void;
  onAssistantMode: (mode: AssistantMode) => void;
  /** The controls around the avatar are being introduced and stay out. */
  introducing: boolean;
  pendingAction: string | null;
  pendingMessage: LearningConversationEntry | null;
  /** A request is on its way. */
  pending: boolean;
  disabled: boolean;
  blockedReason: string | null;
  inputId: string;
  text: string;
  onTextChange: (update: React.SetStateAction<string>) => void;
  speechActive: boolean;
  onSpeechActiveChange: (active: boolean) => void;
  command: (type: string, payload?: Record<string, unknown>) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const audible = useSettingsStore((s) => !s.ttsMuted && s.ttsVolume > 0);
  // The bubble can be put away to see the work under it; the next reply brings it back.
  const [bubbleAway, setBubbleAway] = useState<string | null>(null);
  const stageKey = `${view.id}:${view.state.position.milestoneId}:${view.state.position.stageIndex}`;
  const conversation = useMemo(
    () => view.conversation?.filter((entry) => entry.currentStage) ?? [],
    [view.conversation],
  );
  const bubbleKey = `${stageKey}:${conversation.at(-1)?.id ?? ''}:${pendingMessage?.id ?? ''}`;
  const requesting = ['chat', 'begin', 'retry'].includes(pendingAction ?? '');
  const awaitingDecisionOpening =
    view.stage.kind === 'dialogue' && (view.needsOpening || pendingAction === 'begin');
  const testStage = view.stage.kind === 'check' && view.stage.checker === 'tests';
  const opening = pendingAction === 'begin' || (blockedReason === 'opening' && !view.roleRun);
  const role = learnerFacingRole(view.role ?? 'mentor', view.state.journey);
  const compactStatusId = useId();
  const fourStage = view.state.journey === 'four-stage';
  const decisionLabel =
    fourStage && compactTaskLabel && view.decisions.length ? compactTaskLabel : undefined;
  // Older interrupted openings may have a retry receipt but no explicit learner-stop marker.
  const needsOpeningRetry =
    fourStage &&
    view.state.status !== 'completed' &&
    view.roleRun?.status === 'cancelled' &&
    !view.actions.includes('chat') &&
    !view.canResumeOpening &&
    view.roleRun.canRetry;
  function recoveryAction() {
    if (openingFailure)
      return {
        label: t('pblV3.retryOpening'),
        run: openingFailure.onRetry,
        disabled: openingFailure.disabled,
      };
    if (view.canResumeOpening && !view.roleRun?.pausedByLearner)
      return {
        label: t('pblV3.resumeOpening'),
        run: () => void command('begin', { resumeOpening: true }),
        disabled,
      };
    if (view.roleRun?.status === 'missing' && view.canReconnectOpening)
      return { label: t('pblV3.run.reconnectOpening'), run: () => void command('begin'), disabled };
    const repair = view.repairAction;
    if (repair?.type === 'retry')
      return {
        label: t('pblV3.testResult.retryRepair'),
        run: () => void command(repair.type, { evaluationId: repair.evaluationId }),
        disabled: disabled || !!view.evaluation,
      };
    if (
      !view.roleRun?.pausedByLearner &&
      (needsOpeningRetry || (view.roleRun?.status === 'failed' && view.roleRun.canRetry))
    )
      return { label: t('pblV3.retryResponse'), run: () => void command('retry'), disabled };
  }
  const fallback: ComponentProps<typeof CompanionIndicator>['fallback'] = view.repairingTest
    ? { kind: 'repairing', label: t('pblV3.assistant.repairing') }
    : view.repairAction
      ? { kind: 'failed', label: t('pblV3.testResult.failed') }
      : view.planApprovalHash && blockedReason !== 'unsaved'
        ? { kind: 'planReady', label: t('pblV3.assistant.planReady') }
        : undefined;
  const renderIndicator = (
    narration: ReturnType<typeof useNarration>,
    compact = false,
    audio?: ReactNode,
    actions?: ReactNode,
  ) => {
    const activity = companionActivity(
      view,
      { ...narration, playing: narration.playing && !narration.failedNarration, audible },
      pendingAction,
    );
    if (compact) {
      const interrupted = view.roleRun?.status === 'failed' || view.roleRun?.status === 'missing';
      return (
        <CompactCompanionIndicator
          stageKey={stageKey}
          activity={activity}
          descriptionId={compactStatusId}
          audio={audio}
          actions={actions}
          testResult={compactTestResult && { ...compactTestResult, open: onOpenTask }}
          decision={decisionLabel ? { label: decisionLabel, open: onOpenTask } : undefined}
          fallback={
            openingFailure
              ? 'openingFailed'
              : ((compactTestResult && fallback?.kind === 'failed' ? undefined : fallback?.kind) ??
                (interrupted ? 'interrupted' : undefined))
          }
          onToggle={narration.togglePause}
          onRetry={narration.failedNarration ? narration.retryNarration : undefined}
        />
      );
    }
    return (
      <CompanionIndicator
        activity={activity}
        roleName={t(`pblV3.personas.${role}`)}
        fallback={fallback}
      />
    );
  };
  const lessonText = (markdown: string, streaming: boolean) => (
    <div
      className="pbl-teaching-prose min-w-0 max-w-full"
      onClick={(event) => {
        const control = (event.target as Element).closest('a,button');
        if (!control) return;
        event.stopPropagation(); // Following a link or copying code must not pause the voice.
        const href = control.getAttribute('href') ?? '';
        if (href === TASK_DRAWER_LINK) {
          event.preventDefault();
          onOpenTask();
          return;
        }
        if (!href.startsWith('#pbl-file=')) return;
        event.preventDefault();
        const ref = parseFileReference(href);
        if (ref && view.files.includes(ref.path)) onOpenFile?.(ref);
      }}
    >
      <TextBlock text={markdown} streaming={streaming} variant="lesson" lessonFiles={view.files} />
    </div>
  );
  const completion = stageCompletionCopy(view, t, exitDisabled ?? disabled);
  return (
    <Narrated
      journey={view.state.journey}
      resumableNarration={fourStage}
      roleVoices={view.roleVoices}
      files={view.files}
      conversation={conversation}
      stageKey={`${stageKey}:${view.role ?? ''}`}
      onBoard={onBoard}
      onPoint={onPoint}
      onTold={onTold}
      nextActionLabel={completion.afterMention?.label}
      completionConfirmation={completion.confirmation}
      nextInstruction={completion.instruction}
    >
      {(narration) => (
        <>
          {narrationCommand && (
            <NarrationInterruption
              controlRef={narrationCommand}
              stop={fourStage ? narration.stop : undefined}
              beginRetry={narration.beginRetry}
              togglePause={narration.togglePause}
              playbackPaused={
                fourStage && narration.playing && !narration.failedNarration
                  ? narration.paused
                  : null
              }
              onPlaybackChange={onPlaybackChange}
            />
          )}
          <ExplainBoard
            key={stageKey}
            open={boardOpen && !waitingToStart}
            playing={narration.playing}
            board={board}
            hidden={narration.hidden}
            clears={narration.clears}
            kept={narration.kept}
            onClose={() => onBoard(false)}
          />
          {fourStage &&
            audioSlot &&
            assistantMode !== 'closed' &&
            createPortal(
              <AssistantAudioControls
                retrying={narration.retryingNarration}
                playing={narration.playing}
                paused={narration.paused}
                onPause={narration.togglePause}
                onRetry={narration.failedNarration ? narration.retryNarration : undefined}
              />,
              audioSlot,
            )}
          {indicatorSlot &&
            assistantMode === 'window' &&
            createPortal(renderIndicator(narration), indicatorSlot)}
          {fourStage && assistantMode === 'closed' && (
            <div className="pbl-companion-content" data-companion-content>
              <CompactCompanion
                initialAnchor={faceAnchor}
                view={view}
                introducing={introducing}
                indicator={(audio, actions) => renderIndicator(narration, true, audio, actions)}
                composer={compactComposer}
                standaloneOverview={standaloneOverview}
                statusId={compactStatusId}
                taskLabel={decisionLabel ? undefined : compactTaskLabel}
                recovery={recoveryAction()}
                onOpen={() => onAssistantMode('window')}
                onOpenTask={onOpenTask}
                audio={(side) => <AssistantAudioControls side={side} />}
                inStageAction={compactTestAction}
                stageAdvance={compactStageAdvance}
              />
            </div>
          )}
          {!fourStage && assistantMode !== 'docked' && (
            <Companion
              view={view}
              bubbleAway={!waitingToStart && bubbleAway === bubbleKey}
              onShowBubble={() => setBubbleAway(null)}
              speech={
                waitingToStart ? (
                  // Opening: the role greets the learner in its bubble, and the project's card
                  // flies in under it. Both corner controls still work from here, so the learner
                  // can move the conversation into a window or into the workbench before starting.
                  <div className="flex min-h-0 flex-col gap-2">
                    <NarrationBubble
                      role={role}
                      speech={{
                        id: `greeting:${view.id}`,
                        text: t('pblV3.tour.greeting', { name: t(`pblV3.personas.${role}`) }),
                      }}
                      tools={[]}
                      playing={false}
                      waiting={false}
                      audio="idle"
                      onOpen={() => onAssistantMode('window')}
                      onDock={() => onAssistantMode('docked')}
                      onCollapse={() => setBubbleAway(bubbleKey)}
                    />
                    {startAction && (
                      <OverviewArrival
                        className="pbl-companion-overview"
                        pauseSway={introducing}
                        testId="pbl-project-start"
                      >
                        {startAction}
                      </OverviewArrival>
                    )}
                  </div>
                ) : (
                  <NarrationBubble
                    role={
                      narration.speaker && narration.speaker !== 'user' ? narration.speaker : role
                    }
                    speech={
                      narration.speech
                        ? {
                            ...narration.speech,
                            content: narration.speech.markdown
                              ? lessonText(narration.speech.markdown, !!narration.speech.streaming)
                              : undefined,
                          }
                        : opening && !narration.playing && view.state.status !== 'completed'
                          ? { id: stageKey, text: t('pblV3.pendingActions.begin') }
                          : undefined
                    }
                    learner={learnerTurn(conversation, pendingMessage, !!narration.speech)}
                    tools={narration.tools}
                    playing={narration.playing}
                    paused={narration.paused}
                    onPause={narration.togglePause}
                    waiting={narration.waiting || (!narration.playing && (view.busy || requesting))}
                    audio={narration.audio}
                    onOpen={() => onAssistantMode('window')}
                    onCollapse={() => setBubbleAway(bubbleKey)}
                  />
                )
              }
              historyOpen={assistantMode !== 'closed'}
              notice={
                (view.roleRun && ['failed', 'missing'].includes(view.roleRun.status)) ||
                needsOpeningRetry ? (
                  <TeachingRunNotice
                    run={view.roleRun}
                    disabled={disabled}
                    retrying={pendingAction === 'retry'}
                    blockedReason={blockedReason}
                    onReconnect={view.canReconnectOpening ? () => void command('begin') : undefined}
                    onRetry={() => void command('retry')}
                  />
                ) : undefined
              }
              onToggleHistory={() =>
                onAssistantMode(assistantMode === 'closed' ? 'window' : 'closed')
              }
              onOpenTask={onOpenTask}
              // The formal four-stage task owns test/retest; the separate exit only advances.
              continueLabel={
                view.actions.includes('next')
                  ? !fourStage && (narration.playing || view.busy)
                    ? undefined
                    : continueActionLabel(view, t)
                  : !fourStage && testStage && view.actions.includes('evaluate') && !view.evaluation
                    ? t('pblV3.runTests')
                    : undefined
              }
              onContinue={() => void command(view.actions.includes('next') ? 'next' : 'evaluate')}
              continuing={pendingAction === 'next' || pendingAction === 'evaluate'}
              disabled={disabled}
              exitDisabled={exitDisabled}
              replyWaitReason={replyWaitReason}
              canChat={!waitingToStart && view.actions.includes('chat')}
              active={(!fourStage && narration.playing) || view.busy || requesting}
              stopDisabled={pending}
              onStop={() => {
                // Cut in: the telling ends here, and so does the run behind it.
                narration.stop();
                if (view.busy) void command('cancel');
              }}
              inputId={inputId}
              text={text}
              onTextChange={onTextChange}
              speechActive={speechActive}
              onSpeechActiveChange={onSpeechActiveChange}
              onSend={(message) => {
                if (fourStage && narration.playing) narration.stop();
                void command('chat', { text: message });
              }}
              sending={pendingAction === 'chat'}
              showControls={introducing}
              // What the stage asks of the learner comes once the role has said so.
              task={
                fourStage
                  ? task
                  : awaitingDecisionOpening || narration.playing || view.busy
                    ? undefined
                    : task
              }
              suggestions={
                // What is on offer answers the last reply; once something is sent it is gone
                // at once, not when the server says so.
                narration.playing || view.busy || pending || pendingMessage
                  ? []
                  : suggestedReplies(conversation)
              }
            />
          )}
        </>
      )}
    </Narrated>
  );
}
