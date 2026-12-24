'use client';
import { cn } from '@/lib/utils';
import type { FileReference } from '@/lib/pbl/v3/file-reference';
import { ApplicationPreview, ApplicationPreviewToggle } from './application-preview';
import { useApplicationPreview } from './use-application-preview';
import { usePblActivityGeneration } from './activity-provider';
import {
  ArrowRight,
  ArrowLeft,
  MessageSquareText,
  RefreshCw,
  RotateCcw,
  Moon,
  Sun,
  PanelLeft,
  PanelRight,
  LoaderCircle,
  ListChecks,
  BookOpen,
  Minus,
  PencilLine,
  Minimize2,
} from 'lucide-react';
import { useLearningStream } from './use-learning-stream';
import { DecisionResponseForm } from './decision-response';
import { useLearningObservation } from './use-learning-observation';
import { useLearnerMessage } from './use-learner-message';
import { useTheme } from '@/lib/hooks/use-theme';
import { acknowledgeDecisionDraft, hasEditorDraft, useStudyDraft } from './use-project-drafts';
import { ReplySuggestions } from './reply-suggestions';
import { CompanionFace } from './companion';
import { readCompanionAnchor, type CompanionAnchor } from './companion-placement';
import { WorkbenchSplit } from './workbench-split';
import {
  useCallback,
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  useMemo,
} from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { learnerFacingRole } from '@/lib/pbl/v3/mentor-identity';
import { useStageStore } from '@/lib/store/stage';
import type { LearningView, TeachingTurnReference } from '@/lib/pbl/v3/types';
import type { CodePointer, PreviewPointer, ReplyDisplayCursor } from '@/lib/pbl/v3/conversation';
import { stageOpened } from '@/lib/pbl/v3/domain/orchestration/transition';
import type { ProjectHeroDetails } from '@/lib/pbl/project-hero';
import { LearningWorkbenchPanel } from './workbench-panel';
import type { FileSaveReceipt } from './use-project-editor';
import { ProjectReport } from './project-report';
import { ProjectCompletionDialog } from './project-completion-dialog';
import { useProjectCompletion } from './use-project-completion';
import { reportHandoffTarget } from './report-handoff-target';
import { FileText, CheckCircle2 } from 'lucide-react';
import { LearningPanels } from './learning-panels';
import { LearningConversation } from './conversation';
import { WorkspaceFrame } from './workspace-frame';
import { singleFailedCheck } from '@/lib/pbl/v3/learner-actions';
import { displayedTestResult, recordedTestVerdict, TestEvaluation } from './test-evaluation';
import { TeachingRunNotice } from './teaching-run-notice';
import { PendingAction } from './pending-action';
import { TaskDock } from './task-dock';
import { StageActionButton } from './stage-action-button';
import { WorkspaceStatus } from './workspace-status';
import { ProjectOverview } from './project-overview';
import { CompanionOpeningLetter } from './companion-opening-letter';
import { ProductionContext } from './production-context';
import { useWorkbenchOnboarding } from './use-workbench-onboarding';
import { WorkbenchOnboarding } from './workbench-onboarding';
import { WorkspaceTour } from '@/components/workbench/workspace/WorkspaceTour';
import { projectTourSteps } from './tour-steps';
import { WorkbenchLoading } from './workbench-loading';
import { pblRequest } from './request';
import {
  continueActionLabel,
  endsProject,
  needsInitialStart,
  conversationSuggestions,
} from '@/lib/pbl/v3/presentation';
export { pblRequest } from './request';
import { SandboxRequestError } from '@/components/sandbox/client';
import { CompanionLayer, type AssistantMode } from './companion-layer';
import { TeachingDelivery, type NarrationCommands, type ReadingState } from './teaching-delivery';
import { LearnerComposer } from './learner-composer';
import { QuizForm } from './quiz-form';
import {
  hasUnreadOpeningText,
  toldConversation,
  type NarrationProgress,
  type NarrationTarget,
} from '@/lib/pbl/v3/narration';
import { ROLE_PERSONAS } from '@/lib/pbl/v3/personas';
import { AvatarDisplay } from '@/components/ui/avatar-display';

type CommandPayload = Record<string, unknown> & {
  expectedTurn?: TeachingTurnReference;
  displayCursor?: ReplyDisplayCursor | null;
};

interface WorkspaceProps {
  sceneId: string;
  projectHero?: ProjectHeroDetails;
  previewChecksum?: string;
  /** The project is taught by companions: the workbench holds its loading from the first frame. */
  companions?: boolean;
  onReturnToHero?: () => void;
  tourHost?: HTMLElement;
  autoOnboarding?: boolean;
  initialEntry?: boolean;
  layoutReady?: boolean;
  onOnboardingChange?: (open: boolean) => void;
  toolbarControl?: ReactNode;
}

const actionBarButtonClass =
  'pbl-stage-action flex min-h-10 w-full min-w-0 items-center justify-center gap-2 rounded-lg border px-3 py-1 text-center text-xs font-semibold transition-colors disabled:cursor-not-allowed';

const PREVIEW_LAUNCH_WAIT_MS = 90_000;
type CommandResponse = {
  view: LearningView;
  result?: {
    stale?: boolean;
    alreadyStarted?: true;
    evidence?: 'missing' | 'unavailable' | 'failed';
  };
};

/** Opening delivery can advance the revision while a learner is submitting a first-stage decision. */
function canRetryOpeningDecision(
  before: LearningView,
  after: LearningView | null,
  id: unknown,
): after is LearningView {
  const { milestoneId, stageIndex } = before.state.position;
  if (
    !milestoneId ||
    stageIndex !== 0 ||
    before.state.journey !== 'four-stage' ||
    before.stage.kind !== 'dialogue' ||
    !after ||
    before.id !== after.id ||
    before.environmentId !== after.environmentId ||
    after.state.position.milestoneId !== milestoneId ||
    after.state.position.stageIndex !== stageIndex ||
    after.state.status === 'completed' ||
    after.stage.kind !== 'dialogue' ||
    !after.environment?.ready ||
    !after.actions.includes('decide') ||
    !after.decisions.some((item) => item.id === id) ||
    (after.busy && !after.canSubmitDecisionDuringReply)
  )
    return false;
  const original = before.state.collected[milestoneId];
  const current = after.state.collected[milestoneId];
  if (original?.openedStages?.includes(stageIndex) || !current?.openedStages?.includes(stageIndex))
    return false;
  const priorDecision = original?.decisions.find((item) => item.id === id);
  const currentDecision = current.decisions.find((item) => item.id === id);
  return (
    priorDecision?.revision === currentDecision?.revision &&
    priorDecision?.chosen === currentDecision?.chosen &&
    priorDecision?.rationale === currentDecision?.rationale
  );
}

/** Retry an explicit admission conflict using the original opening receipt. */
async function beginWhenAdmitted(body: unknown, signal: AbortSignal) {
  const deadline = Date.now() + PREVIEW_LAUNCH_WAIT_MS;
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 500));
  for (;;) {
    signal.throwIfAborted();
    try {
      return await pblRequest<CommandResponse>('/api/pbl/v3', body, signal);
    } catch (error) {
      // Another tab's launch (or an interrupted local fetch) may still own the lock.
      // Only an explicit busy rejection is safe to replay with this original ID and revision.
      if (
        !(error instanceof SandboxRequestError) ||
        error.reason !== 'STUDY_BUSY' ||
        (error.status !== 409 && error.status !== 429) ||
        Date.now() >= deadline
      )
        throw error;
      await pause();
    }
  }
}

function PBLV3WorkspaceContent({
  sceneId,
  projectHero,
  previewChecksum,
  companions = false,
  onReturnToHero,
  tourHost,
  autoOnboarding = false,
  initialEntry = false,
  layoutReady = true,
  onOnboardingChange,
  toolbarControl,
}: WorkspaceProps) {
  const activityGeneration = usePblActivityGeneration(sceneId);
  const { resolvedTheme, setTheme } = useTheme();
  const { t, locale } = useI18n(),
    stageId = useStageStore((state) => state.stage?.id);
  const { view, workbench, latestView, updateView, receive, openView } = useLearningObservation();
  const [reportEntry, setReportEntry] = useState<'workspace' | 'completion' | null>(null);
  const reportOpen = reportEntry !== null;
  const [historyOpen, setHistoryOpen] = useState(false);
  const workspaceRoot = useRef<HTMLElement>(null);
  const assistant = useRef<HTMLElement>(null);
  const narrationCommand = useRef<NarrationCommands | null>(null);
  const [indicatorSlot, setIndicatorSlot] = useState<HTMLSpanElement | null>(null);
  const [audioSlot, setAudioSlot] = useState<HTMLDivElement | null>(null);
  const focusLayout = useRef<'assistant' | 'avatar' | 'task' | null>(null);
  const restoreStartFocus = useRef(false);
  const startButtonRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button || !restoreStartFocus.current) return;
    restoreStartFocus.current = false;
    if (document.activeElement === assistant.current) button.focus({ preventScroll: true });
  }, []);
  const [fileTarget, setFileTarget] = useState<
    (FileReference & { studyId: string; requestId: number }) | null
  >(null);
  const fileTargetSequence = useRef(0);
  // Lines the role points at while speaking; the whiteboard steps aside so they can be seen.
  const [pointer, setPointer] = useState<(NarrationTarget & { cue?: string }) | null>(null);
  const [visibleCode, setVisibleCode] = useState<CodePointer | null>(null);
  const [readyPreviewPoint, setReadyPreviewPoint] = useState<PreviewPointer | null>(null);
  const taskDock = useRef<{ open: () => void }>(null);
  const [failedStageCommand, setFailedStageCommand] = useState<{
    type: 'begin' | 'next';
    key: string;
    requestId: string;
    message: string;
  } | null>(null);
  const [notice, setError] = useState<string | { testId: string; message: string }>(''),
    [pending, setPending] = useState(false);
  const [preparationFailure, setPreparationFailure] = useState<{
    studyId: string;
    requestId: string;
    message: string;
  } | null>(null);
  const storageError = useCallback(() => setError(t('pblV3.draftStorageUnavailable')), [t]);
  const {
    text,
    setText,
    pendingMessage: savedMessage,
    quizAnswers,
    setQuizAnswers,
    decisionDrafts,
    setDecisionDrafts,
    showWorkspace,
    setShowWorkspace,
    showAssistant,
    setShowAssistant,
    restored: draftsRestored,
  } = useStudyDraft(view?.id, storageError);
  const {
    entry: pendingMessage,
    begin: beginMessage,
    finish: finishMessage,
    observe: observeMessage,
  } = useLearnerMessage(view, storageError, savedMessage);
  const [speechActive, setSpeechActive] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const fourStage = view?.state.journey === 'four-stage';
  // Explanation-board mode: the code keeps the whole work area; the board floats over it
  // like the classroom whiteboard, and the role lives at the corner as a companion whose
  // conversation opens as a window or docks into the side panel.
  // The whiteboard is out of view until the role calls for it, and away again when the role
  // or the learner puts it away. The toolbar pen is the learner's switch: off, it stays away.
  const [boardOff, setBoardOff] = useState(false);
  const [boardShown, setBoardShown] = useState(false);
  // Each stage begins with the board put away: it comes out when the role writes on it,
  // not as an empty window left over from the stage before.
  const boardStage = view
    ? `${view.id}:${view.state.position.milestoneId}:${view.state.position.stageIndex}`
    : '';
  const [boardFor, setBoardFor] = useState(boardStage);
  if (boardFor !== boardStage) {
    setBoardFor(boardStage);
    setBoardShown(false);
    setPointer(null);
  }
  const [assistantMode, setAssistantMode] = useState<AssistantMode>('closed');
  const [letter, setLetter] = useState<{
    studyId: string;
    phase: 'open' | 'returning' | 'returned';
  } | null>(null);
  const [faceAnchor, setFaceAnchor] = useState<CompanionAnchor | null>(null);
  const rememberFace = (anchor: CompanionAnchor) => {
    setFaceAnchor(anchor);
    if (!view) return;
    try {
      localStorage.setItem(
        `pbl-companion-place:${view.id}`,
        JSON.stringify({ ...anchor, version: 3 }),
      );
    } catch {
      // The current visit still retains its anchor.
    }
  };
  const changeAssistantMode = (mode: AssistantMode, focusTask = false) => {
    if (mode !== assistantMode) {
      // Returning from a visible introduction counts as reading it. Visiting an empty pane
      // during restoration must still leave the first letter for after the guide.
      if (
        view &&
        mode === 'closed' &&
        waitingToStart &&
        letterPhase !== 'returning' &&
        letterPhase !== 'returned' &&
        overview &&
        !onboarding.pendingAutoStart &&
        !modalActive &&
        !launchingApplication &&
        visibleForOpeningLetter()
      )
        setLetter({ studyId: view.id, phase: 'open' });
      if (returningLetter && view) setLetter({ studyId: view.id, phase: 'returned' });
      const anchor = readCompanionAnchor(
        workspaceRoot.current?.querySelector<HTMLElement>('[data-companion-area]'),
      );
      if (anchor) rememberFace(anchor);
    }
    focusLayout.current = mode === 'closed' ? 'avatar' : focusTask ? 'task' : 'assistant';
    if (mode === assistantMode) {
      if (focusTask) taskDock.current?.open();
      else assistant.current?.focus({ preventScroll: true });
      focusLayout.current = null;
    } else setAssistantMode(mode);
  };
  useLayoutEffect(() => {
    const requested = focusLayout.current;
    if (!requested) return;
    focusLayout.current = null;
    if (requested === 'avatar')
      workspaceRoot.current
        ?.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')
        ?.focus({ preventScroll: true });
    else if (requested === 'task') taskDock.current?.open();
    else assistant.current?.focus({ preventScroll: true });
  }, [assistantMode]);
  const [pendingDecision, setPendingDecision] = useState<{ id: string; chosen: string } | null>(
    null,
  );
  const [refreshing, setRefreshing] = useState(false);
  const commandInFlight = useRef(false);
  const [sent, setSent] = useState(0);
  const [dirtyFiles, setDirtyFiles] = useState(false);
  const applicationPreview = useApplicationPreview(
    view,
    workbench,
    dirtyFiles,
    true,
    previewChecksum,
  );
  const codePointer =
    pointer && 'path' in pointer && view?.files.includes(pointer.path) ? pointer : null;
  useEffect(() => {
    if (!codePointer) return;
    setFileTarget(null);
    setShowWorkspace(true);
  }, [codePointer, setShowWorkspace]);
  const observeCodeLine = useCallback((point: CodePointer, visible: boolean) => {
    setVisibleCode((previous) => (visible ? point : previous === point ? null : previous));
  }, []);
  const previewPointer =
    pointer && !('path' in pointer) && applicationPreview.open ? pointer : null;
  const previewPointReady = previewPointer !== null && previewPointer === readyPreviewPoint;
  const canPointAt = useCallback(
    (target: NarrationTarget, liveCue?: string) => {
      if (!('path' in target))
        return liveCue
          ? previewPointer?.cue === liveCue && previewPointReady
          : !!view?.application && applicationPreview.open;
      // Restore a settled board without replaying its pointer. A live handoff
      // requires the editor to have displayed this particular cue's target line.
      if (!liveCue) return !!view?.files.includes(target.path);
      return codePointer?.cue === liveCue && visibleCode === codePointer;
    },
    [
      view?.files,
      view?.application,
      applicationPreview.open,
      previewPointer,
      previewPointReady,
      codePointer,
      visibleCode,
    ],
  );
  const answerKey = `${view?.id}:${view?.state.position.milestoneId}:${view?.state.position.stageIndex}`;
  const openingKey = view ? `${answerKey}:${view.environmentId}:${view.role}` : '';
  const quiz = view?.state.collected[view.state.position.milestoneId ?? '']?.quiz;
  const recordedAnswers = quiz?.answers;
  const canSubmitQuiz = view?.actions.includes('quiz') ?? false;
  const answers =
    canSubmitQuiz && quizAnswers.key === answerKey ? quizAnswers.values : (recordedAnswers ?? []);
  const retry = useRef<{
    type: string;
    payload: CommandPayload;
    id: string;
    revision: number;
    uiLocale: string;
    milestoneId: string | null;
    stageIndex: number;
    studyId: string;
    settleDelivery?: (accepted: boolean) => void;
    continuingReplyId?: string;
    fromSuggestion?: boolean;
  } | null>(null);
  const [told, setTold] = useState<NarrationProgress | null>(null);
  const lastEntry = view?.conversation?.findLast((entry) => entry.currentStage && !entry.boundary);
  const reply = lastEntry?.speaker !== 'user' ? lastEntry : undefined;
  const [reading, setReading] = useState<ReadingState>('idle');
  const pausedInput = useRef<{
    stage: string;
    turn: TeachingTurnReference;
    cursor: ReplyDisplayCursor | null;
  } | null>(null);
  const observeReadingProgress = useCallback(
    (progress: NarrationProgress | null) => {
      const current = latestView.current;
      if (
        !current ||
        current.id !== view?.id ||
        current.role !== view?.role ||
        current.state.position.milestoneId !== view?.state.position.milestoneId ||
        current.state.position.stageIndex !== view?.state.position.stageIndex
      )
        return;
      setTold(progress);
    },
    [
      latestView,
      view?.id,
      view?.role,
      view?.state.position.milestoneId,
      view?.state.position.stageIndex,
    ],
  );
  const transcriptView = useMemo(() => {
    if (!view?.conversation || !told) return view;
    const entry = view.conversation.find((item) => item.id === told.id);
    if (!entry || entry.pausedByLearner || entry.retryCommandId !== told.retryCommandId)
      return view;
    return { ...view, conversation: [...toldConversation(view.conversation, told)] };
  }, [view, told]);
  const unreadOpening =
    fourStage && hasUnreadOpeningText(view?.conversation, transcriptView?.conversation);
  const studyId = view?.id;
  const firstOpening = useRef<AbortController | null>(null);
  useEffect(() => () => firstOpening.current?.abort(), [studyId, sceneId, view?.environmentId]);
  const completedApplication = view?.state.status === 'completed' && !!view.application;
  // The passed run already archived the work used by the recap and its quiz.
  const archivedRecap =
    view?.state.journey === 'four-stage' &&
    view.stage.kind === 'mentor_say' &&
    !view.needsOpening &&
    !!view.state.collected[view.state.position.milestoneId ?? '']?.openedStages?.includes(
      view.state.position.stageIndex,
    );
  const receiveSnapshot = useCallback(
    (snapshot: Parameters<typeof receive>[0]) => {
      observeMessage(snapshot.view);
      receive(snapshot);
    },
    [observeMessage, receive],
  );
  const stream = useLearningStream(studyId, receiveSnapshot);
  const refresh = useCallback(async () => {
    const baseline = latestView.current;
    if (studyId) {
      const refreshed = await pblRequest<LearningView>(
        `/api/pbl/v3?id=${encodeURIComponent(studyId)}`,
      );
      observeMessage(refreshed);
      updateView(refreshed, baseline);
    }
  }, [studyId, updateView, latestView, observeMessage]);
  const openAttempt = useRef(0);
  const open = useCallback(async () => {
    if (!stageId) return;
    const attempt = ++openAttempt.current;
    const baseline = latestView.current;
    setPending(true);
    setPendingAction('open');
    setError('');
    try {
      const opened = await pblRequest<LearningView>('/api/pbl/v3', {
        action: 'open',
        stageId,
        sceneId,
      });
      observeMessage(opened);
      if (attempt !== openAttempt.current) return;
      setDirtyFiles(hasEditorDraft(opened.id));
      openView(opened, baseline);
    } catch (e) {
      if (attempt === openAttempt.current) setError((e as Error).message);
    } finally {
      if (attempt === openAttempt.current) {
        setPending(false);
        setPendingAction(null);
      }
    }
  }, [stageId, sceneId, openView, latestView, observeMessage]);
  useEffect(() => {
    // Let StrictMode clean up its probe before sending the study open request.
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void open();
    });
    return () => {
      cancelled = true;
    };
  }, [open]);
  const command = useCallback(
    async (
      type: string,
      payload: CommandPayload = {},
      { repeat, fromSuggestion }: { repeat?: boolean; fromSuggestion?: boolean } = {},
    ) => {
      if (!view || commandInFlight.current) return false;
      if (unreadOpening && (repeat ? retry.current?.type : type) === 'next') return false;
      commandInFlight.current = true;
      setPending(true);
      setError('');
      let request = repeat ? retry.current : null;
      if (!request) {
        retry.current?.settleDelivery?.(false);
        const id = crypto.randomUUID();
        // A failed worker can also have a partial answer the host will continue in place.
        const continuingReplyId =
          fourStage &&
          type === 'retry' &&
          reply?.inputId !== undefined &&
          (payload.expectedTurn ||
            ((reply.status === 'failed' || reply.status === 'cancelled') &&
              reply.parts.some((part) =>
                part.kind === 'text'
                  ? !!part.text.trim()
                  : part.kind === 'tool' && part.status === 'succeeded' && !!part.name,
              )))
            ? reply.id
            : undefined;
        request = {
          continuingReplyId,
          fromSuggestion,
          type,
          payload: {
            ...payload,
            ...(type === 'next' &&
              view.planApprovalHash && { expectedHash: view.planApprovalHash }),
          },
          id,
          revision: view.revision,
          uiLocale: locale,
          milestoneId: view.state.position.milestoneId,
          stageIndex: view.state.position.stageIndex,
          studyId: view.id,
          // Remember which reply preceded this command. By the time we resend it after
          // a lost receipt, the stream may already contain its completed replacement.
          settleDelivery:
            type === 'retry' || (type === 'begin' && payload.resumeOpening)
              ? narrationCommand.current?.beginRetry(id)
              : type === 'chat' && fourStage
                ? narrationCommand.current?.beginQuestion(id)
                : undefined,
        };
        retry.current = request;
      }
      setPendingAction(request.type);
      if (request.type === 'begin' || request.type === 'next') setFailedStageCommand(null);
      if (request.type === 'decide')
        setPendingDecision({
          id: String(request.payload.decisionId),
          chosen: String(request.payload.chosen),
        });
      if (type === 'chat' && !repeat) setSent((n) => n + 1);
      if (request.type === 'chat')
        beginMessage(view, request.id, String(request.payload.text), request.fromSuggestion);
      const baseline = latestView.current;
      const openingAttempt =
        request.type === 'begin' && needsInitialStart(view) ? new AbortController() : null;
      if (openingAttempt) firstOpening.current = openingAttempt;
      try {
        const body = {
          studyId: view.id,
          command: {
            id: request.id,
            revision: request.revision,
            type: request.type,
            uiLocale: request.uiLocale,
            ...request.payload,
          },
        };
        let result: CommandResponse;
        try {
          result = openingAttempt
            ? await beginWhenAdmitted(body, openingAttempt.signal)
            : await pblRequest<CommandResponse>('/api/pbl/v3', body);
        } catch (error) {
          if (
            repeat ||
            request.type !== 'decide' ||
            view.state.journey !== 'four-stage' ||
            stageOpened(view.state) ||
            !(
              error instanceof SandboxRequestError &&
              error.status === 409 &&
              error.reason === 'PROGRESS_CHANGED'
            )
          )
            throw error;
          await refresh();
          const current = latestView.current;
          if (
            !canRetryOpeningDecision(view, current, request.payload.decisionId) ||
            current.revision <= request.revision
          )
            throw error;
          // The host refused before recording this command. Preserve its ID and the submitted answer.
          request.revision = current.revision;
          result = await pblRequest<CommandResponse>('/api/pbl/v3', {
            ...body,
            command: { ...body.command, revision: request.revision },
          });
        }
        if (
          request.type === 'decide' &&
          !acknowledgeDecisionDraft(
            view.id,
            `${request.milestoneId}:${request.payload.decisionId}`,
            { chosen: request.payload.chosen, rationale: request.payload.rationale },
          )
        )
          storageError();
        updateView(result.view, baseline);
        request.settleDelivery?.(!result.result?.alreadyStarted);
        if (result.result?.stale) setError(t('pblV3.testResult.stale'));
        if (result.result?.evidence) {
          const hint = {
            missing: 'evidenceRetry',
            unavailable: 'error',
            failed: 'failed',
          } as const;
          const test = displayedTestResult(result.view);
          if (test?.status === 'failed')
            setError({
              testId: test.id,
              message: t(`pblV3.testResult.hints.${hint[result.result.evidence]}`, {
                check: singleFailedCheck(test)?.label ?? '',
              }),
            });
        }
        retry.current = null;
        if (request.type === 'chat') finishMessage(request.id, true, latestView.current);
        return true;
      } catch (e) {
        if (openingAttempt?.signal.aborted) {
          request.settleDelivery?.(false);
          return false;
        }
        if (
          e instanceof SandboxRequestError &&
          ((request.type === 'chat' && e.status >= 400 && e.status < 500 && e.status !== 408) ||
            (e.status === 409 &&
              (request.type === 'cancel' ||
                !!request.payload.expectedTurn ||
                ['PROGRESS_CHANGED', 'PBL_TEST_ALREADY_RECORDED', 'PBL_REPAIR_STALE'].includes(
                  e.reason ?? '',
                ))))
        ) {
          request.settleDelivery?.(false);
          retry.current = null;
        }
        if (
          view.state.journey === 'four-stage' &&
          (request.type === 'next' ||
            (request.type === 'begin' && view.needsOpening && !needsInitialStart(view)))
        ) {
          setFailedStageCommand({
            type: request.type,
            key: openingKey,
            requestId: request.id,
            message: (e as Error).message,
          });
        } else if (request.type === 'prepare') {
          setPreparationFailure({
            studyId: view.id,
            requestId: request.id,
            message: (e as Error).message,
          });
        } else setError((e as Error).message);
        await refresh().catch(() => {});
        if (request.type === 'chat') finishMessage(request.id, false, latestView.current);
        return false;
      } finally {
        if (openingAttempt && firstOpening.current === openingAttempt) firstOpening.current = null;
        commandInFlight.current = false;
        setPendingAction(null);
        setPendingDecision(null);
        setPending(false);
      }
    },
    [
      view,
      updateView,
      refresh,
      t,
      locale,
      beginMessage,
      finishMessage,
      latestView,
      storageError,
      unreadOpening,
      openingKey,
      fourStage,
      reply,
    ],
  );
  const preparationError =
    preparationFailure && preparationFailure.studyId === view?.id && !view.environment?.ready
      ? preparationFailure.message
      : undefined;
  const preparationFailed = preparationError !== undefined;
  useEffect(() => {
    if (
      !preparationFailure ||
      !view ||
      (preparationFailure.studyId === view.id && !view.environment?.ready)
    )
      return;
    // Another tab can restore the environment while this tab is showing a failed attempt.
    if (retry.current?.id === preparationFailure.requestId) retry.current = null;
    setPreparationFailure(null);
  }, [preparationFailure, view]);
  const preparationAttempt = useRef('');
  const prepare = useCallback(
    async (repeat = false) => {
      if (commandInFlight.current) return;
      setPreparationFailure(null);
      await command('prepare', {}, { repeat });
    },
    [command],
  );
  const retryPreparation = () => void prepare(retry.current?.type === 'prepare');
  useEffect(() => {
    if (
      !view ||
      pending ||
      preparationFailed ||
      view.busy ||
      archivedRecap ||
      view.state.status === 'completed'
    )
      return;
    const key = `${view.id}:${activityGeneration}`;
    if (view.environment?.ready) {
      preparationAttempt.current = key;
      return;
    }
    if (preparationAttempt.current === key) return;
    // Only real learner input/entry can retry automatic restoration. SSE updates cannot.
    preparationAttempt.current = key;
    void prepare();
  }, [view, pending, preparationFailed, prepare, activityGeneration, archivedRecap]);
  // The event stream observes execution; a separate, idempotent command commits the verdict.
  // Collect terminal test runs automatically, including after refresh. A failed
  // collection offers a manual retry instead of an unbounded request loop.
  const collectionAttempt = useRef('');
  const [collectionFailed, setCollectionFailed] = useState('');
  const displayRole = learnerFacingRole(view?.role ?? 'mentor', view?.state.journey);
  const codeWithTests = fourStage && view.stage.kind === 'produce' && view.stage.writes === 'code';
  const testStage =
    codeWithTests || (view?.stage.kind === 'check' && view.stage.checker === 'tests');
  const evaluationKey = view?.evaluation ? `${view.id}:${view.evaluation.id}` : '';
  const buildWorking =
    !testStage &&
    (pendingAction === 'compile' ||
      (view?.evaluation?.purpose === 'compile' &&
        (pendingAction === 'collect' ||
          ['starting', 'running', 'unknown'].includes(view.evaluation.state))));
  useEffect(() => {
    if (
      !testStage ||
      !view?.evaluation ||
      pending ||
      view.busy ||
      dirtyFiles ||
      !view.environment?.ready ||
      !['exited', 'cancelled', 'timed_out', 'failed'].includes(view.evaluation.state) ||
      collectionAttempt.current === evaluationKey
    )
      return;
    collectionAttempt.current = evaluationKey;
    void command('collect', { evaluationId: view.evaluation.id }).then((ok) => {
      if (!ok) setCollectionFailed(evaluationKey);
    });
  }, [testStage, view, pending, dirtyFiles, evaluationKey, command]);
  const resultUnavailable =
    testStage &&
    !!view?.evaluation &&
    (collectionFailed === evaluationKey ||
      ['unknown', 'unavailable'].includes(view.evaluation.state));
  const initialStart = !!view && needsInitialStart(view);
  const startingProject = fourStage && initialStart && pendingAction === 'begin';
  const waitingToStart = initialStart && (fourStage || pendingAction !== 'begin');

  const boardVisible = !waitingToStart && !boardOff && boardShown;
  const paneOpen = assistantMode !== 'closed';
  const letterPhase = view && letter?.studyId === view.id ? letter.phase : undefined;
  const returningLetter = !paneOpen && letterPhase === 'returning';
  const finishLetterReturn = useCallback(() => {
    setLetter((current) =>
      current?.phase === 'returning' ? { ...current, phase: 'returned' } : current,
    );
    // Restore keyboard focus if the control that started learning has disappeared.
    if (
      document.activeElement === document.body ||
      document.activeElement?.closest('.pbl-opening-letter')
    )
      workspaceRoot.current
        ?.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')
        ?.focus({ preventScroll: true });
  }, []);
  const roleReplying = view?.roleRun?.status === 'queued' || view?.roleRun?.status === 'running';
  const pausedTurn =
    fourStage && view?.roleRun?.pausedByLearner && view.roleRun.canRetry
      ? view.roleRun.pausedTurn
      : undefined;
  const showPaneComposer =
    !waitingToStart &&
    (!!view?.actions.includes('chat') ||
      (fourStage && (roleReplying || reading !== 'idle')) ||
      !!pausedTurn);
  const [tourStep, setTourStep] = useState<string | null>(null);
  const tourSteps = useMemo(
    () => projectTourSteps({ paneOpen, waitingToStart, showPaneComposer, fourStage }),
    [paneOpen, waitingToStart, showPaneComposer, fourStage],
  );
  // The stage's decisions, answered in the task drawer of the conversation or, with the
  // conversation put away, in a card by the avatar: the same form on the same draft.
  const decisionForms = () =>
    !view
      ? null
      : view.decisions.map((decision) => {
          const draftKey = `${view.state.position.milestoneId}:${decision.id}`;
          const selected = view.state.collected[
            view.state.position.milestoneId ?? ''
          ]?.decisions.find((d) => d.id === decision.id);
          return (
            <DecisionResponseForm
              key={`${view.id}:${draftKey}`}
              decision={decision}
              selected={selected}
              confirmChoice={fourStage}
              draft={decisionDrafts[draftKey]}
              disabled={decisionSubmissionDisabled}
              pendingChosen={
                pendingDecision?.id === decision.id ? pendingDecision.chosen : undefined
              }
              onDraftChange={(draft) =>
                setDecisionDrafts((previous) => ({ ...previous, [draftKey]: draft }))
              }
              onSubmit={(chosen, rationale) =>
                command('decide', {
                  decisionId: decision.id,
                  chosen,
                  ...(rationale === undefined ? {} : { rationale }),
                })
              }
            />
          );
        });
  const undecided =
    !!view &&
    view.decisions.some(
      (decision) =>
        !view.state.collected[view.state.position.milestoneId ?? '']?.decisions.find(
          (made) => made.id === decision.id,
        ),
    );

  const opening = useRef('');
  useEffect(() => {
    if (
      initialStart ||
      !view?.needsOpening ||
      !view.environment?.ready ||
      view.busy ||
      pending ||
      dirtyFiles
    )
      return;
    if (opening.current === openingKey) return;
    opening.current = openingKey;
    void command('begin');
  }, [view, pending, dirtyFiles, command, initialStart, openingKey]);
  const quizUnchanged =
    !!recordedAnswers &&
    answers.length === recordedAnswers.length &&
    answers.every((answer, index) => answer === recordedAnswers[index]);
  // The stage's quiz, answered in the task drawer or in a card by the avatar: the same
  // questions on the same answers.
  const quizForm = () =>
    !view ? null : (
      <QuizForm
        questions={view.questions}
        answers={answers}
        quiz={quiz}
        canSubmit={canSubmitQuiz}
        disabled={exitDisabled}
        replyWaitReason={replyWaitReason}
        unchanged={quizUnchanged}
        submitting={pendingAction === 'quiz'}
        onAnswer={(question, option) =>
          setQuizAnswers((previous) => {
            const next = previous.key === answerKey ? [...previous.values] : [...answers];
            next[question] = option;
            return { key: answerKey, values: next };
          })
        }
        onSubmit={() => void command('quiz', { answers })}
      />
    );
  // All teaching actions share their prerequisites, with an explicit path out
  // of each blocked state. Draft input stays editable during recovery.
  const prerequisite =
    pending || stream.status !== 'connected'
      ? 'pending'
      : !view?.environment?.ready
        ? 'environment'
        : dirtyFiles
          ? 'unsaved'
          : view?.needsOpening
            ? 'opening'
            : null;
  // A lost acknowledgement can be followed by a snapshot proving that the next stage
  // was reached or its opening already started. Retire recovery once that is observed.
  const stageFailure =
    failedStageCommand?.key === openingKey &&
    view &&
    view.state.status !== 'completed' &&
    (failedStageCommand.type === 'next' || (view.needsOpening && !view.busy))
      ? failedStageCommand
      : null;
  const openingFailure =
    stageFailure?.type === 'begin' && view
      ? {
          message: stageFailure.message,
          disabled: prerequisite !== 'opening',
          onRetry: () =>
            void command(
              'begin',
              {},
              {
                repeat:
                  retry.current?.id === stageFailure.requestId &&
                  retry.current.revision === view.revision,
              },
            ),
        }
      : undefined;
  // A different tab can complete the assessment and replace the failed result.
  const otherError =
    typeof notice === 'string'
      ? notice
      : view?.testedVersion === 'current' && displayedTestResult(view)?.id === notice.testId
        ? notice.message
        : '';
  const error = otherError || preparationError || stageFailure?.message || '';
  const blockedReason = prerequisite ?? (view?.busy ? 'busy' : null);
  const disabled = blockedReason !== null;
  const submissionBlocked =
    prerequisite !== null && !(archivedRecap && prerequisite === 'environment' && !dirtyFiles);
  const decisionSubmissionDisabled =
    submissionBlocked ||
    (!!view?.busy && !view.canSubmitDecisionDuringReply) ||
    (fourStage && !view.actions.includes('decide'));
  const replyWaitReason =
    fourStage && (view.busy || ['begin', 'chat', 'retry', 'cancel'].includes(pendingAction ?? ''))
      ? t('pblV3.waitForReply')
      : undefined;
  const retryWaitReason =
    retry.current && ['next', 'evaluate', 'quiz'].includes(retry.current.type)
      ? (replyWaitReason ??
        (retry.current.type === 'next' && unreadOpening ? t('pblV3.waitForReply') : undefined))
      : undefined;
  const editingQuiz =
    canSubmitQuiz &&
    quizAnswers.key === answerKey &&
    !quizUnchanged &&
    answers.some((answer) => answer != null);
  const replySuggestions =
    transcriptView &&
    fourStage &&
    draftsRestored &&
    !disabled &&
    !pendingMessage &&
    !speechActive &&
    !editingQuiz
      ? conversationSuggestions(transcriptView, t('pblV3.guideFromBeginning'))
      : null;
  const boardMode = !!view?.explainBoard;
  const introducingApplication = fourStage && waitingToStart && boardMode && !!view?.application;
  // During a project introduction, wait for the work itself to appear. On later entries,
  // the existing preview grant releases the workbench while the application loads.
  const [launch, setLaunch] = useState<{ studyId: string; ready: boolean } | null>(null);
  const launchReady = launch?.studyId === studyId ? launch?.ready : undefined;
  if (studyId && !introducingApplication && applicationPreview.document && !launchReady)
    setLaunch({ studyId, ready: true });
  const settleFirstFrame = useCallback(
    (ready: boolean) => {
      if (!studyId) return;
      setLaunch((last) => (last?.studyId === studyId && last.ready ? last : { studyId, ready }));
    },
    [studyId],
  );
  // Completed studies restore compute only on request. Leave that button and
  // any failed open/prepare retry reachable until the learner starts it.
  const awaitingRestore =
    completedApplication && !view?.environment?.ready && pendingAction !== 'prepare';
  const applicationComing =
    !error &&
    !preparationFailed &&
    !awaitingRestore &&
    !(archivedRecap && !view?.environment?.ready) &&
    (!view
      ? companions
      : boardMode &&
        !!view.application &&
        !view.evaluation &&
        launchReady === undefined &&
        letter?.studyId !== view.id &&
        !applicationPreview.error &&
        !applicationPreview.applicationError &&
        !applicationPreview.expired);
  const launchingApplication = useLaunchHold(applicationComing, PREVIEW_LAUNCH_WAIT_MS);
  // The HTTP grant only mounts an iframe. Introduce the work when the frame actually
  // displays it. On failure/timeout, leave recovery and manual replay accessible.
  const awaitingFirstWork = introducingApplication && !launchReady;
  const onboardingBlocked =
    !!error ||
    preparationFailed ||
    !!view?.lifecycleError ||
    reportOpen ||
    !!(view?.roleRun && ['failed', 'missing', 'cancelled'].includes(view.roleRun.status));
  const onboardingAvailable =
    layoutReady &&
    !!view &&
    stream.status !== 'unavailable' &&
    (view.completedFilesAvailable ||
      (view.environment?.ready && workbench?.environmentId === view.environmentId));
  // A current snapshot is required to enter, but ordinary HTTP replies can
  // advance view.revision before SSE delivers its workspace. Keep an already
  // open guide through that metadata gap; only real unavailability interrupts.
  const onboardingReady =
    onboardingAvailable &&
    stream.status === 'connected' &&
    (view?.completedFilesAvailable ||
      (!['open', 'prepare'].includes(pendingAction ?? '') &&
        !!workbench &&
        workbench.revision >= view!.revision));
  // First entry includes the HTTP request AND its matching workspace snapshot.
  // Keep one barrier until the guide can take over before paint. Continue/recovery
  // and passive unavailable views remain usable.
  const [entrySettled, setEntrySettled] = useState(false);
  const [entrySlow, setEntrySlow] = useState(false);
  const entryReady = onboardingReady && draftsRestored;
  const entryLoading =
    initialEntry &&
    !entrySettled &&
    !archivedRecap &&
    !entryReady &&
    !view?.busy &&
    view?.state.status !== 'completed' &&
    !onboardingBlocked &&
    !['unavailable', 'retrying'].includes(stream.status);
  useEffect(() => {
    if (entryReady || onboardingBlocked || ['unavailable', 'retrying'].includes(stream.status))
      setEntrySettled(true);
  }, [entryReady, onboardingBlocked, stream.status]);
  useEffect(() => {
    if (!entryLoading) return;
    // A slow operation needs an exit, not an apparently usable workspace.
    // Returning to the Hero does not cancel or retry the unconfirmed request.
    const timer = window.setTimeout(() => setEntrySlow(true), 30_000);
    return () => window.clearTimeout(timer);
  }, [entryLoading]);
  const canReplayGuide = onboardingReady && !onboardingBlocked && !launchingApplication;
  const onboarding = useWorkbenchOnboarding({
    root: workspaceRoot,
    studyId: view?.id,
    autoStart:
      autoOnboarding &&
      !awaitingFirstWork &&
      letter?.studyId !== view?.id &&
      draftsRestored &&
      view?.state.status !== 'completed' &&
      !view?.recovery?.progressReset &&
      !view?.archiveDiscard &&
      (view?.state.position.milestoneIndex ?? 0) <= 0 &&
      (view?.state.position.stageIndex ?? 0) <= 0,
    completed: view?.onboardingCompleted === true,
    ready: !!onboardingReady,
    available: !!onboardingAvailable,
    blocked: onboardingBlocked || launchingApplication,
    hasDraft:
      !!text ||
      !!pendingMessage ||
      dirtyFiles ||
      quizAnswers.values.some((answer) => answer !== null) ||
      Object.values(decisionDrafts).some((draft) => !!draft.chosen || !!draft.rationale),
  });
  const exitHeld = fourStage ? unreadOpening : boardMode && (!!told || !!view?.busy);
  const changedDecision =
    fourStage &&
    view.decisions.some(({ id }) => {
      const milestoneId = view.state.position.milestoneId ?? '';
      const submitted = view.state.collected[milestoneId]?.decisions.find((item) => item.id === id);
      const draft = decisionDrafts[`${milestoneId}:${id}`];
      return (
        submitted &&
        draft &&
        (draft.chosen !== submitted.chosen || draft.rationale !== (submitted.rationale ?? ''))
      );
    });
  const exitDisabled = submissionBlocked || !!view?.busy || changedDecision;
  // Before the learner starts there is only the work to look at: the running application,
  // with the role introducing the project from its bubble.
  const openedOnPreview = useRef('');
  const startsOnPreview = boardMode && waitingToStart && draftsRestored && !!view?.application;
  const startKey = view?.id ?? '';
  useEffect(() => {
    // The preview opens itself for a declared application; only the code steps aside.
    if (!startsOnPreview || openedOnPreview.current === startKey) return;
    openedOnPreview.current = startKey;
    setShowWorkspace(false);
  }, [startsOnPreview, startKey, setShowWorkspace]);
  useEffect(() => {
    onOnboardingChange?.(onboarding.active || entryLoading);
    return () => onOnboardingChange?.(false);
  }, [onboarding.active, entryLoading, onOnboardingChange]);
  const startDisabled =
    !onboardingReady ||
    (blockedReason !== null && blockedReason !== 'opening') ||
    onboarding.active ||
    entryLoading;
  const startBlockedReasonKey = !startDisabled
    ? null
    : onboarding.active
      ? 'guide'
      : stream.status !== 'connected'
        ? stream.status
        : blockedReason && blockedReason !== 'opening'
          ? blockedReason
          : 'preparing';
  const startBlockedReason = startBlockedReasonKey
    ? t(`pblV3.overview.startBlocked.${startBlockedReasonKey}`)
    : null;
  const blockedId = `pbl-input-blocked-${sceneId}`;
  const readerPaused = fourStage && reading === 'paused';
  // Only hosts that expose a durable turn accept a guarded chat handoff.
  // Older hosts already expose activeTeachingTurn for playback while running.
  const hostTurn = view?.roleRun?.turn;
  const stoppedInput =
    readerPaused && pausedInput.current?.stage === openingKey ? pausedInput.current : null;
  const observedTurn = stoppedInput?.turn ?? hostTurn;
  // A paused, already-started opening may take a question before its normal chat
  // action appears. All other controls continue to use the host's normal permissions.
  const canInterrupt =
    readerPaused &&
    !!observedTurn &&
    !view?.evaluation &&
    !view?.repairingTest &&
    !!view &&
    (view.actions.includes('chat') ||
      (!stageOpened(view.state) &&
        !!view.roleRun &&
        ['queued', 'running', 'succeeded'].includes(view.roleRun.status)));
  const chatBlocked =
    canInterrupt && (blockedReason === 'busy' || prerequisite === 'opening') ? null : blockedReason;
  const chatAllowed = !!view?.actions.includes('chat') || !!pausedTurn || canInterrupt;
  const sendQuestion = (message: string, fromSuggestion = false) => {
    const prior = retry.current;
    if (
      prior?.type === 'chat' &&
      prior.payload.text === message &&
      !!prior.fromSuggestion === fromSuggestion &&
      prior.milestoneId === view?.state.position.milestoneId &&
      prior.stageIndex === view?.state.position.stageIndex &&
      prior.studyId === view?.id &&
      !view?.conversation?.some((item) => item.commandId === prior.id)
    )
      return command('chat', {}, { repeat: true });
    const expectedTurn = fourStage && reading !== 'idle' ? observedTurn : undefined;
    return command(
      'chat',
      {
        text: message,
        ...(expectedTurn && {
          expectedTurn,
          ...(stoppedInput
            ? { displayCursor: stoppedInput.cursor }
            : told?.cursor && { displayCursor: told.cursor }),
        }),
      },
      { fromSuggestion },
    );
  };
  const pickReplySuggestion = (label: string) => void sendQuestion(label, true);
  const composerBusy = fourStage
    ? reading === 'reading' && (!text.trim() || !!view?.busy || !chatAllowed)
    : !!view?.busy;
  const canSend = !chatBlocked && chatAllowed && !composerBusy && !speechActive && !!text.trim();
  const composerProps = {
    text,
    onTextChange: setText,
    onSend: sendQuestion,
    busy: composerBusy,
    localPause: !!fourStage,
    onStop: fourStage
      ? () => {
          pausedInput.current = hostTurn
            ? { stage: openingKey, turn: hostTurn, cursor: told?.cursor ?? null }
            : null;
          narrationCommand.current?.togglePause();
        }
      : () => void command('cancel'),
    onResume: readerPaused
      ? () => narrationCommand.current?.togglePause()
      : pausedTurn
        ? () => void command('retry', { expectedTurn: pausedTurn })
        : undefined,
    resumeDisabled: readerPaused ? false : undefined,
    stopDisabled: !fourStage && pending,
    sending: pendingAction === 'chat',
    disabled: !!chatBlocked || !chatAllowed,
    blockedTitle: chatBlocked ? t(`pblV3.inputBlocked.${chatBlocked}`) : undefined,
    speechActive,
    onSpeechActiveChange: setSpeechActive,
  };
  const button =
    'rounded-md border px-2 py-1.5 text-xs disabled:opacity-40 hover:bg-muted aria-pressed:bg-primary aria-pressed:text-primary-foreground';
  // Preview cues annotate the learner's chosen layout. File cues select their source.
  const openFile = (reference: FileReference) => {
    if (!view) return;
    setShowWorkspace(true);
    setFileTarget({ ...reference, studyId: view.id, requestId: ++fileTargetSequence.current });
  };
  const pointAt = (point: NarrationTarget | null, cue?: string) => {
    setPointer(point && ('path' in point || view?.application) ? { ...point, cue } : null);
  };
  // What the stage asks of the learner, as the card by the avatar shows it: a decision, the
  // quiz, or the tests and what they found. The task drawer holds the same forms.
  const legacyTask =
    !view || fourStage ? undefined : undecided ? (
      decisionForms()
    ) : view.questions.length > 0 && canSubmitQuiz ? (
      <div className="grid gap-3" data-testid="pbl-companion-quiz">
        {quizForm()}
      </div>
    ) : testStage &&
      (pendingAction === 'evaluate' ||
        pendingAction === 'collect' ||
        !!view.evaluation ||
        !!view.state.collected[view.state.position.milestoneId ?? '']?.tests) ? (
      <div data-testid="pbl-companion-tests">
        <TestEvaluation
          view={view}
          mode="details"
          collectionFailed={resultUnavailable}
          pendingAction={pendingAction}
          beside
        />
      </div>
    ) : undefined;
  const recordedResult = view && displayedTestResult(view);
  const verdict =
    codeWithTests &&
    recordedResult &&
    !view.evaluation &&
    pendingAction !== 'evaluate' &&
    pendingAction !== 'collect'
      ? recordedTestVerdict(recordedResult, t, view.testedVersion)
      : undefined;
  const versionTested = view?.testedVersion === 'current' && !view.actions.includes('evaluate');
  const testReason =
    !codeWithTests || view?.evaluation
      ? undefined
      : dirtyFiles
        ? t('pblV3.testResult.saveFirst')
        : versionTested
          ? t('pblV3.testResult.sameVersion')
          : view?.testedVersion === 'unavailable'
            ? t('pblV3.testResult.versionUnavailable')
            : undefined;
  const testActionDisabled =
    disabled ||
    (!!view?.evaluation && !resultUnavailable) ||
    (!view?.evaluation && !view?.actions.includes('evaluate'));
  const testAction =
    view && testStage ? (
      <StageActionButton
        className="inline-flex min-h-9 min-w-0 max-w-[55%] items-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-semibold text-primary hover:bg-accent disabled:text-muted-foreground"
        data-testid="pbl-run-tests"
        reason={testReason ?? replyWaitReason}
        showReason={!!testReason || !view.actions.includes('next')}
        label={t(
          pendingAction === 'evaluate'
            ? 'pblV3.testResult.running'
            : pendingAction === 'collect'
              ? 'pblV3.testResult.collecting'
              : resultUnavailable
                ? 'pblV3.testResult.retryCollect'
                : view.evaluation
                  ? view.evaluation.purpose === 'compile'
                    ? 'pblV3.build'
                    : 'pblV3.testResult.running'
                  : view.testedVersion
                    ? 'pblV3.testResult.retest'
                    : 'pblV3.runTests',
        )}
        disabled={testActionDisabled}
        data-state={testActionDisabled ? 'pending' : 'ready'}
        onClick={() => {
          if (view.evaluation) {
            // A manual retry must not re-arm the automatic collection for this run.
            setCollectionFailed('');
            void command('collect', { evaluationId: view.evaluation.id }).then((ok) => {
              if (!ok) setCollectionFailed(evaluationKey);
            });
          } else void command('evaluate');
        }}
      >
        {(view.evaluation && !resultUnavailable) ||
        pendingAction === 'evaluate' ||
        pendingAction === 'collect' ? (
          <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
        ) : codeWithTests ? (
          <ListChecks size={14} aria-hidden="true" />
        ) : null}
      </StageActionButton>
    ) : null;
  const advanceLabel = view ? continueActionLabel(view, t) : '';
  const compactStageAdvance =
    fourStage &&
    !exitHeld &&
    !waitingToStart &&
    !returningLetter &&
    view?.actions.includes('next') ? (
      <StageActionButton
        data-testid="pbl-companion-continue"
        className="pbl-stage-action"
        showReason={false}
        label={advanceLabel}
        restingLabel={t('pblV3.next')}
        reason={replyWaitReason}
        disabled={exitDisabled}
        aria-busy={pendingAction === 'next'}
        trailingIcon={
          <ArrowRight size={15} className="shrink-0 rtl:-scale-x-100" aria-hidden="true" />
        }
        onClick={() => void command('next')}
      >
        {pendingAction === 'next' && <LoaderCircle size={13} className="shrink-0 animate-spin" />}
      </StageActionButton>
    ) : undefined;
  const reportButton = (placement: 'header' | 'avatar' | 'conversation') =>
    view?.reportAvailable && (
      <button
        type="button"
        data-pbl-tour={placement === 'header' ? 'report' : undefined}
        data-pbl-assistant-report={placement !== 'header' || undefined}
        aria-label={t('pblV3.report')}
        className={
          placement === 'conversation'
            ? actionBarButtonClass
            : 'pbl-report-action inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold disabled:opacity-40'
        }
        disabled={view.busy}
        onClick={() => setReportEntry('workspace')}
      >
        {placement !== 'conversation' && <FileText size={14} aria-hidden="true" />}
        {t('pblV3.report')}
        {placement === 'conversation' && (
          <ArrowRight size={15} className="shrink-0 rtl:-scale-x-100" aria-hidden="true" />
        )}
      </button>
    );
  const avatarReport = fourStage && reportButton('avatar');
  const coderBuild = codeWithTests && view.evaluation?.purpose === 'compile';
  const showOfficialTest =
    codeWithTests &&
    !coderBuild &&
    (view.actions.includes('evaluate') ||
      view.testedVersion ||
      view.evaluation ||
      recordedResult ||
      view.repairAction ||
      view.repairingTest);
  const drawerActivity = fourStage && !waitingToStart && (
    <>
      {decisionForms()}
      {view.questions.length > 0 && quizForm()}
      {showOfficialTest && (
        <div className="grid gap-2">
          <TestEvaluation
            view={view}
            mode="details"
            collectionFailed={resultUnavailable}
            pendingAction={pendingAction}
            beside
          />
          <div className="flex flex-wrap items-center gap-2">
            {testAction}
            {view.repairAction && (
              <button
                type="button"
                className={button}
                data-testid="pbl-test-repair"
                disabled={disabled || !!view.evaluation}
                onClick={() => {
                  const repair = view.repairAction;
                  if (repair) void command(repair.type, { evaluationId: repair.evaluationId });
                }}
              >
                {t(
                  view.repairAction.type === 'retry'
                    ? 'pblV3.testResult.retryRepair'
                    : 'pblV3.testResult.requestRepair',
                )}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
  // The project's introduction and its start action: in the assistant pane, or said by the
  // role from its bubble where the workbench teaches with a whiteboard.
  // Once preparation is complete, a temporary blocker only disables Start. Keep the
  // material available even if this study subsequently has to restore its environment.
  const [preparedStudy, setPreparedStudy] = useState<string>();
  if (fourStage && waitingToStart && view.environment?.ready && preparedStudy !== view.id)
    setPreparedStudy(view.id);
  const showStartReason = fourStage || !boardMode;
  const compactOpening = fourStage && boardMode && !paneOpen;
  const startBusy = startingProject || returningLetter;
  const startAction =
    view && (waitingToStart || returningLetter) ? (
      <div
        className="space-y-2"
        title={showStartReason ? undefined : (startBlockedReason ?? undefined)}
      >
        <button
          ref={startButtonRef}
          data-pbl-tour="start"
          type="button"
          className="pbl-start-action flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 px-4 py-2 font-semibold transition-colors disabled:cursor-not-allowed"
          disabled={startDisabled || startBusy}
          aria-busy={startBusy}
          aria-describedby={
            startBlockedReason && !startBusy ? `pbl-start-blocked-${sceneId}` : undefined
          }
          onClick={() => {
            if (compactOpening) setLetter({ studyId: view.id, phase: 'returning' });
            else {
              restoreStartFocus.current = true;
              assistant.current?.focus({ preventScroll: true });
            }
            void command('begin').then((ok) => {
              if (ok) restoreStartFocus.current = false;
              else if (
                compactOpening &&
                latestView.current?.id === view.id &&
                needsInitialStart(latestView.current)
              ) {
                setLetter({ studyId: view.id, phase: 'open' });
                requestAnimationFrame(() => {
                  if (
                    document.activeElement === document.body ||
                    document.activeElement?.matches('[data-testid="pbl-companion-avatar"]')
                  )
                    workspaceRoot.current
                      ?.querySelector<HTMLButtonElement>(
                        '.pbl-opening-letter [data-pbl-tour="start"]',
                      )
                      ?.focus({ preventScroll: true });
                });
              }
            });
          }}
        >
          {startBusy ? (
            <LoaderCircle size={18} className="motion-safe:animate-spin" aria-hidden="true" />
          ) : (
            <ArrowRight size={18} aria-hidden="true" />
          )}
          {t(startBusy ? 'pblV3.pendingActions.begin' : 'pblV3.overview.startLearning')}
        </button>
        {startBlockedReason && !startBusy && (
          <p
            id={`pbl-start-blocked-${sceneId}`}
            className={showStartReason ? 'text-xs text-muted-foreground' : 'sr-only'}
          >
            {startBlockedReason}
          </p>
        )}
      </div>
    ) : undefined;
  const overview =
    view &&
    (!fourStage ||
      !waitingToStart ||
      (preparedStudy === view.id && !entryLoading && !onboarding.active)) ? (
      <ProjectOverview key={view.id} view={view} hero={projectHero} startAction={startAction} />
    ) : null;
  const finishOnboarding = () => {
    if (!view) return;
    onboarding.close();
    if (view.onboardingCompleted !== true) {
      void pblRequest(
        '/api/pbl/v3/onboarding',
        { studyId: view.id },
        AbortSignal.timeout(10_000),
      ).catch(() => {
        // Optional UI metadata must not block learning. A later entry can retry.
      });
    }
  };
  const completion = useProjectCompletion(view, {
    reportOpen,
    blocked:
      (!fourStage && !!told) ||
      pending ||
      historyOpen ||
      onboarding.active ||
      entryLoading ||
      launchingApplication,
  });
  const getReportTarget = useCallback(() => reportHandoffTarget(workspaceRoot.current), []);
  const modalActive = onboarding.active || entryLoading || completion.open;
  const letterOpen = !!view && letter?.studyId === view.id;
  const delivery = useOpeningLetterDelivery(
    compactOpening && waitingToStart && !letterOpen ? view?.id : undefined,
    entryReady === true &&
      !onboarding.pendingAutoStart &&
      !onboardingBlocked &&
      !modalActive &&
      !historyOpen &&
      !launchingApplication,
  );
  // If the launch failed or timed out, leave the overview and Start available beside the
  // preview's retry controls. Keep it open if the frame subsequently recovers.
  if (view && awaitingFirstWork && delivery.visible && !letterOpen)
    setLetter({ studyId: view.id, phase: 'open' });
  return (
    <section
      ref={workspaceRoot}
      tabIndex={-1}
      data-pbl-focus-owner
      // The chrome is a fixed viewport. Programmatic scrollIntoView (including
      // replay-button focus) must scroll inner panes, never this overlay coordinate root.
      className="relative flex h-full min-h-0 flex-col overflow-clip bg-background text-foreground"
      data-testid="pbl-v3-workspace"
      data-letter-after-guide={onboarding.dismissedThisVisit || undefined}
      data-journey={view?.state.journey}
      // Editor, terminal and teaching inputs own their keys, not the host's slide/chat shortcuts.
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header className="pbl-topbar flex shrink-0 items-center gap-2 border-b pbl-chrome py-2 pl-3 pr-3">
        {onReturnToHero && (
          <button
            type="button"
            onClick={onReturnToHero}
            className={button}
            aria-label={t('pbl.v2.workspace.returnToHero')}
            title={t('pbl.v2.workspace.returnToHero')}
          >
            <ArrowLeft size={14} />
          </button>
        )}
        <div className="pbl-project-heading @container/heading flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <h2 className="truncate text-sm font-semibold">{view?.title ?? t('pblV3.title')}</h2>
          {view?.reportAvailable && (
            <span
              role="status"
              data-testid="pbl-project-completed"
              title={t(
                view.busy ? 'pblV3.reportCopy.finalizing' : 'pblV3.reportCopy.completionHint',
              )}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-accent px-1.5 py-0.5 text-xs font-medium text-accent-foreground"
            >
              {view.busy ? (
                <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <CheckCircle2 size={13} aria-hidden="true" />
              )}
              <span className="sr-only @3xs/heading:not-sr-only">
                {t(view.busy ? 'pblV3.ide.saving' : 'pblV3.reportCopy.completedTitle')}
              </span>
            </span>
          )}
        </div>
        {view && (
          <>
            <button
              type="button"
              data-pbl-tour="replay"
              className="inline-flex shrink-0 items-center gap-1.5 rounded border px-2 py-1.5 text-xs hover:bg-muted disabled:opacity-40"
              aria-label={t('pblV3.onboarding.replay')}
              title={t(canReplayGuide ? 'pblV3.onboarding.replay' : 'pblV3.onboarding.waiting')}
              disabled={!canReplayGuide}
              onClick={onboarding.replay}
            >
              <BookOpen size={14} />
              <span className="hidden xl:inline">{t('pblV3.onboarding.replay')}</span>
            </button>
            {view.application && <ApplicationPreviewToggle preview={applicationPreview} />}
            <LearningPanels key={view.id} view={view} modalActive={modalActive} />
            {reportButton('header')}
          </>
        )}
        <WorkspaceStatus
          view={view}
          pending={pending}
          pendingAction={
            pendingAction === 'next' && view && endsProject(view)
              ? 'finish'
              : (pendingAction ?? (refreshing ? 'refresh' : null))
          }
          streamStatus={stream.status}
          error={error}
          preparationFailed={preparationFailed}
          failedCommandType={
            otherError
              ? retry.current?.type
              : preparationFailed
                ? 'prepare'
                : (stageFailure?.type ?? retry.current?.type)
          }
          retryCommand={
            openingFailure && !otherError
              ? { disabled: openingFailure.disabled, onClick: openingFailure.onRetry }
              : retry.current &&
                  retry.current.type !== 'prepare' &&
                  (!stageFailure || stageFailure.requestId === retry.current.id || !!otherError)
                ? {
                    disabled:
                      pending ||
                      !!retryWaitReason ||
                      (retry.current.type === 'chat' && speechActive),
                    disabledReason: retryWaitReason,
                    onClick: () => void command('', {}, { repeat: true }),
                  }
                : undefined
          }
          onPrepare={retryPreparation}
          onCheckpoint={() => void command('checkpoint')}
        />
        <button
          className={button}
          disabled={pending || refreshing}
          aria-busy={refreshing}
          aria-label={t('pblV3.refresh')}
          title={t('pblV3.refresh')}
          onClick={() => {
            stream.reconnect();
            setRefreshing(true);
            void (view ? refresh() : open())
              .catch((e) => setError(e.message))
              .finally(() => setRefreshing(false));
          }}
        >
          <RefreshCw size={14} className={refreshing ? 'animate-spin' : undefined} />
        </button>
        {view?.canReset && (
          <button
            type="button"
            data-testid="pbl-progress-reset"
            className={button}
            disabled={pending || refreshing}
            aria-label={t('pblV3.resetProgress')}
            title={t('pblV3.resetProgress')}
            onClick={() => {
              if (!window.confirm(t('pblV3.resetProgressConfirm'))) return;
              setPending(true);
              // The study leaves this scene on the server; reloading lands on the entrance,
              // where the next start opens a new one.
              void pblRequest('/api/pbl/v3', { action: 'reset', studyId: view.id })
                .then(() => window.location.reload())
                .catch((e) => {
                  setError(e.message);
                  setPending(false);
                });
            }}
          >
            <RotateCcw size={14} />
          </button>
        )}
        {boardMode && (
          <button
            type="button"
            data-testid="pbl-board-toggle"
            className="rounded border p-1.5 disabled:opacity-40 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
            data-pbl-tour="layout"
            aria-label={t('whiteboard.title')}
            title={t('whiteboard.title')}
            disabled={waitingToStart}
            aria-pressed={boardVisible}
            onClick={() => {
              // Opening the board ends the current highlight. A new narration cue may point again.
              if (!boardVisible) setPointer(null);
              setBoardOff(boardVisible);
              setBoardShown(!boardVisible);
            }}
          >
            <PencilLine size={14} />
          </button>
        )}
        <button
          data-pbl-tour="layout"
          data-pbl-tour-legacy="workspace-toggle"
          className="rounded border p-1.5 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
          aria-label={t('pblV3.ide.toggleWorkspace')}
          aria-pressed={showWorkspace}
          onClick={() => setShowWorkspace(!showWorkspace)}
        >
          <PanelLeft size={14} />
        </button>
        <button
          className="rounded border p-1.5 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
          data-pbl-tour="layout"
          aria-label={t('pblV3.ide.toggleAssistant')}
          aria-pressed={boardMode ? assistantMode === 'docked' : showAssistant}
          onClick={() => {
            if (boardMode) {
              (fourStage ? changeAssistantMode : setAssistantMode)(
                assistantMode === 'docked' ? 'closed' : 'docked',
              );
              return;
            }
            setShowAssistant(!showAssistant);
          }}
        >
          <PanelRight size={14} />
        </button>
        <div className="ms-auto flex shrink-0 items-center gap-2">
          <button
            type="button"
            className="rounded border p-1.5 hover:bg-muted"
            aria-label={t('pblV3.ide.theme')}
            onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
          >
            {resolvedTheme === 'dark' ? <Moon size={14} /> : <Sun size={14} />}
          </button>
          {toolbarControl}
        </div>
      </header>
      {completion.open && view && (
        <ProjectCompletionDialog
          key={`completion-${view.id}`}
          root={workspaceRoot}
          mentorClosing={
            fourStage && quiz?.passed
              ? (quiz.closing?.text ??
                t('pblV3.completion.quizProject', { score: quiz.score, total: quiz.total }))
              : undefined
          }
          getReportTarget={getReportTarget}
          onDismiss={completion.dismiss}
          onOpenReport={() => {
            completion.dismiss();
            setReportEntry('completion');
          }}
        />
      )}
      {view?.reportAvailable && (
        <ProjectReport
          key={view.id}
          studyId={view.id}
          title={view.title}
          open={reportOpen}
          onClose={() => setReportEntry(null)}
          onWorkbench={() => setReportEntry(null)}
          getReturnFocus={reportEntry === 'completion' ? getReportTarget : undefined}
        />
      )}
      {!view && <p className="p-4">{t('pblV3.loading')}</p>}
      {view && (
        <>
          <WorkbenchSplit
            preferLargerPreview={fourStage}
            keepAssistantMounted={fourStage && boardMode}
            assistantWindowKey={`pbl-assistant-window:${view.id}`}
            faceAnchor={faceAnchor}
            hasFaceFooter={
              !!(compactStageAdvance || avatarReport) || (showPaneComposer && !returningLetter)
            }
            onFacePlaced={rememberFace}
            floatingFace={
              fourStage && boardMode ? (
                <CompanionFace
                  view={view}
                  expanded
                  indicatorRef={setIndicatorSlot}
                  onToggle={() => changeAssistantMode('closed')}
                />
              ) : undefined
            }
            application={
              view.application ? (
                <ApplicationPreview
                  application={view.application}
                  preview={applicationPreview}
                  preparationRecovery={
                    preparationFailed
                      ? {
                          message: preparationError,
                          disabled: view.busy || pending,
                          retry: retryPreparation,
                        }
                      : undefined
                  }
                  onFrameSettled={settleFirstFrame}
                  onPointReady={setReadyPreviewPoint}
                  inputPaused={modalActive || reportOpen}
                  pointer={previewPointer}
                />
              ) : undefined
            }
            showApplication={applicationPreview.open}
            onCollapseApplication={applicationPreview.close}
            onCollapseWorkspace={() => setShowWorkspace(false)}
            onCollapseAssistant={() => {
              if (boardMode) {
                if (!applicationPreview.open) setShowWorkspace(true);
                (fourStage ? changeAssistantMode : setAssistantMode)('closed');
              } else {
                setShowAssistant(false);
              }
            }}
            showWorkspace={showWorkspace}
            showAssistant={boardMode ? assistantMode !== 'closed' : showAssistant}
            assistantWindow={boardMode && assistantMode === 'window'}
            overlay={
              boardMode && view.explainBoard ? (
                <CompanionLayer
                  view={view}
                  board={view.explainBoard}
                  boardOpen={boardVisible}
                  onBoard={setBoardShown}
                  onPoint={pointAt}
                  canPointAt={canPointAt}
                  onTold={observeReadingProgress}
                  onReading={fourStage ? setReading : undefined}
                  waitingToStart={waitingToStart}
                  startAction={overview}
                  standaloneOverview={
                    compactOpening &&
                    overview &&
                    !launchingApplication &&
                    !modalActive &&
                    letterPhase !== 'returned' &&
                    (delivery.visible || letterOpen) &&
                    (waitingToStart || returningLetter) ? (
                      <CompanionOpeningLetter
                        key={view.id}
                        animateArrival={!delivery.arrived}
                        onArrived={delivery.acknowledge}
                        phase={
                          returningLetter
                            ? 'returning'
                            : letter?.studyId === view.id
                              ? 'open'
                              : 'sealed'
                        }
                        projectTitle={projectHero?.title || view.title}
                        roleName={t(`pblV3.personas.${displayRole}`)}
                        overview={overview}
                        onReceive={() => setLetter({ studyId: view.id, phase: 'open' })}
                        onReturned={finishLetterReturn}
                      />
                    ) : undefined
                  }
                  exitDisabled={exitDisabled}
                  replyWaitReason={replyWaitReason}
                  task={legacyTask}
                  onOpenFile={openFile}
                  onOpenTask={() => {
                    if (fourStage) {
                      changeAssistantMode(
                        assistantMode === 'closed' ? 'window' : assistantMode,
                        !waitingToStart,
                      );
                      return;
                    }
                    if (assistantMode === 'closed') setAssistantMode('window');
                    // The drawer lives in the conversation; open it once that is mounted.
                    setTimeout(() => taskDock.current?.open(), 0);
                  }}
                  assistantMode={assistantMode}
                  audioSlot={audioSlot}
                  indicatorSlot={indicatorSlot}
                  compactComposer={
                    fourStage && showPaneComposer && !returningLetter ? (
                      <LearnerComposer
                        key={view.id}
                        id={`pbl-avatar-chat-${sceneId}`}
                        {...composerProps}
                        avatar
                        voice
                      />
                    ) : undefined
                  }
                  narrationCommand={narrationCommand}
                  faceAnchor={faceAnchor}
                  openingFailure={openingFailure}
                  compactTestResult={
                    verdict && {
                      label: verdict.compact,
                      detail: [verdict.title, verdict.count].filter(Boolean).join(' · '),
                      tone: verdict.tone,
                    }
                  }
                  compactReplySuggestions={
                    replySuggestions && (
                      <ReplySuggestions
                        labels={replySuggestions.labels}
                        onPick={pickReplySuggestion}
                      />
                    )
                  }
                  compactStageAdvance={avatarReport || compactStageAdvance}
                  compactTestAction={
                    codeWithTests &&
                    (coderBuild
                      ? resultUnavailable && !testActionDisabled
                      : !testActionDisabled || !!view.evaluation || pendingAction === 'evaluate')
                      ? testAction
                      : undefined
                  }
                  compactTaskLabel={
                    waitingToStart ||
                    returningLetter ||
                    (view.decisions.length > 0 && !stageOpened(view.state))
                      ? undefined
                      : view.decisions.length
                        ? t(
                            changedDecision
                              ? 'pblV3.decisionUnsaved'
                              : undecided
                                ? 'pblV3.journey.decisionForm'
                                : 'pblV3.decisionSaved',
                          )
                        : view.state.status !== 'completed' &&
                            view.questions.length &&
                            !quiz?.passed
                          ? t('classroomEnd.actions.doQuiz')
                          : undefined
                  }
                  onAssistantMode={fourStage ? changeAssistantMode : setAssistantMode}
                  introducing={onboarding.active}
                  showProgressExample={tourStep === 'compactProgress'}
                  pendingAction={pendingAction}
                  pendingMessage={pendingMessage}
                  pending={pending}
                  disabled={disabled}
                  blockedReason={blockedReason}
                  inputId={`pbl-companion-chat-${sceneId}`}
                  text={text}
                  onTextChange={setText}
                  speechActive={speechActive}
                  onSpeechActiveChange={setSpeechActive}
                  command={command}
                />
              ) : fourStage ? (
                <TeachingDelivery
                  view={view}
                  exitDisabled={exitDisabled}
                  onTold={observeReadingProgress}
                  onReading={setReading}
                  narrationCommand={narrationCommand}
                />
              ) : undefined
            }
            workspace={
              <LearningWorkbenchPanel
                key={view.id}
                view={view}
                fileTarget={fileTarget?.studyId === view.id ? fileTarget : null}
                pointer={codePointer}
                onPointerVisibility={observeCodeLine}
                onCloseLastFile={boardMode ? () => setShowWorkspace(false) : undefined}
                onFileTargetConsumed={(requestId) =>
                  setFileTarget((current) =>
                    current?.studyId === view.id && current.requestId === requestId
                      ? null
                      : current,
                  )
                }
                workbench={workbench}
                pending={pending || stream.status !== 'connected'}
                pendingAction={pendingAction}
                onDirtyChange={setDirtyFiles}
                onRefresh={refresh}
                onSave={async (path, text, hash, request): Promise<FileSaveReceipt> => {
                  // Autosave owns its request/receipt, independently of teaching-command retries.
                  const digest = await crypto.subtle.digest(
                    'SHA-256',
                    new TextEncoder().encode(text),
                  );
                  const selected = latestView.current;
                  if (
                    !selected ||
                    selected.id !== view.id ||
                    selected.environmentId !== view.environmentId
                  )
                    throw new Error(t('pblV3.workbench.staleBuffer'));
                  request.revision ??= selected.revision;
                  let result: { view: LearningView };
                  try {
                    result = await pblRequest('/api/pbl/v3', {
                      studyId: selected.id,
                      command: {
                        id: request.id,
                        revision: request.revision,
                        type: 'save',
                        path,
                        text,
                        expectedHash: hash,
                      },
                    });
                  } catch (error) {
                    if (
                      error instanceof SandboxRequestError &&
                      error.status === 409 &&
                      [
                        'PROGRESS_CHANGED',
                        'ENVIRONMENT_UNAVAILABLE',
                        'ENVIRONMENT_CHANGED',
                      ].includes(error.reason ?? '')
                    )
                      await refresh().catch(() => {});
                    throw error;
                  }
                  updateView(result.view, selected);
                  return {
                    hash: Array.from(new Uint8Array(digest), (b) =>
                      b.toString(16).padStart(2, '0'),
                    ).join(''),
                  };
                }}
              />
            }
            assistant={
              <>
                <section
                  ref={assistant}
                  tabIndex={-1}
                  aria-label={t('pblV3.learning')}
                  data-testid="pbl-assistant"
                  data-pbl-tour="conversation"
                  className="flex h-full min-h-0 flex-col bg-muted/10 focus-visible:outline-none focus-visible:[&>header]:ring-2 focus-visible:[&>header]:ring-inset focus-visible:[&>header]:ring-ring"
                >
                  <header
                    data-window-drag={assistantMode === 'window' ? '' : undefined}
                    className={cn(
                      'pbl-pane-header pbl-chrome relative z-30 flex shrink-0 items-center gap-2 border-b px-3 text-xs',
                      boardMode &&
                        assistantMode === 'window' &&
                        'cursor-grab active:cursor-grabbing',
                    )}
                  >
                    {boardMode && view.role ? (
                      <>
                        {!(fourStage && assistantMode === 'window') && (
                          <span
                            className={cn(
                              'shrink-0 overflow-hidden rounded-full bg-muted',
                              fourStage ? 'size-6 ring-1' : 'size-8 ring-2',
                            )}
                            style={
                              {
                                '--tw-ring-color': ROLE_PERSONAS[displayRole].color,
                              } as CSSProperties
                            }
                          >
                            <AvatarDisplay src={ROLE_PERSONAS[displayRole].avatar} alt="" />
                          </span>
                        )}
                        <h3
                          className={cn(
                            'min-w-0 leading-tight',
                            fourStage && 'flex items-baseline gap-1.5 overflow-hidden',
                          )}
                        >
                          <span className="block truncate text-sm font-semibold">
                            {t(`pblV3.personas.${displayRole}`)}
                          </span>
                          <span className="block truncate text-[11px] text-muted-foreground">
                            {t(`pblV3.roles.${displayRole}`)}
                          </span>
                        </h3>
                        <span className="ml-auto" />
                      </>
                    ) : (
                      <>
                        <MessageSquareText size={15} className="shrink-0" />
                        <h3 className="min-w-0 truncate font-semibold">{t('pblV3.learning')}</h3>
                        <span className="ml-auto truncate text-muted-foreground">
                          {view.role ? t(`pblV3.roles.${displayRole}`) : t('pblV3.checks')}
                        </span>
                      </>
                    )}
                    {boardMode && (
                      <>
                        {fourStage && (
                          <div ref={setAudioSlot} className="flex shrink-0 items-center" />
                        )}
                        <button
                          type="button"
                          className="flex min-h-8 min-w-8 items-center justify-center gap-1 rounded px-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                          data-testid="pbl-assistant-dock"
                          aria-label={t(
                            assistantMode === 'window'
                              ? 'pblV3.assistant.dock'
                              : 'pblV3.assistant.float',
                          )}
                          title={t(
                            assistantMode === 'window'
                              ? 'pblV3.assistant.dock'
                              : 'pblV3.assistant.float',
                          )}
                          onClick={() =>
                            (fourStage ? changeAssistantMode : setAssistantMode)(
                              assistantMode === 'window' ? 'docked' : 'window',
                            )
                          }
                        >
                          {assistantMode === 'window' ? (
                            <PanelRight size={14} />
                          ) : (
                            <Minimize2 size={14} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="flex min-h-8 min-w-8 items-center justify-center gap-1 rounded px-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                          data-testid="pbl-assistant-close"
                          aria-label={t('pblV3.board.collapse')}
                          title={t('pblV3.board.collapse')}
                          onClick={() =>
                            (fourStage ? changeAssistantMode : setAssistantMode)('closed')
                          }
                        >
                          <Minus size={14} />
                        </button>
                      </>
                    )}
                  </header>
                  <TeachingRunNotice
                    openingFailure={openingFailure}
                    run={
                      view.canResumeOpening && view.roleRun?.status === 'cancelled'
                        ? null
                        : view.roleRun
                    }
                    disabled={disabled}
                    retrying={pendingAction === 'retry'}
                    blockedReason={blockedReason}
                    onReconnect={view.canReconnectOpening ? () => void command('begin') : undefined}
                    onRetry={() => void command('retry')}
                  />

                  <div
                    className="pbl-task-area flex min-h-0 flex-1 flex-col"
                    data-quiz-available={canSubmitQuiz || undefined}
                  >
                    <LearningConversation
                      actionsDisabled={exitDisabled}
                      waitingToStart={waitingToStart}
                      overview={
                        compactOpening && (waitingToStart || returningLetter) ? null : overview
                      }
                      modalActive={modalActive}
                      view={transcriptView ?? view}
                      onOpenFile={openFile}
                      reportAction={
                        fourStage && (!boardMode || paneOpen) && reportButton('conversation')
                      }
                      onOpenReport={
                        view.reportAvailable && !view.busy
                          ? () => setReportEntry('workspace')
                          : undefined
                      }
                      suggestions={replySuggestions}
                      onPickSuggestion={pickReplySuggestion}
                      onHistoryOpenChange={setHistoryOpen}
                      onOpenTask={() => taskDock.current?.open()}
                      sent={sent}
                      pendingMessage={pendingMessage}
                      requesting={['chat', 'begin', 'retry'].includes(pendingAction ?? '')}
                      continuingReplyId={
                        pendingAction === 'retry' ? retry.current?.continuingReplyId : undefined
                      }
                    />
                    {fourStage && !waitingToStart && view.canResumeOpening && !pausedTurn && (
                      <button
                        type="button"
                        className={`${button} mx-2 mb-1 shrink-0 self-start`}
                        disabled={disabled}
                        onClick={() => void command('begin', { resumeOpening: true })}
                      >
                        {t('pblV3.resumeOpening')}
                      </button>
                    )}
                    <TaskDock
                      actionDisabled={exitDisabled}
                      modalActive={modalActive}
                      exitHeld={exitHeld}
                      key={`${view.id}:${view.state.position.milestoneIndex}:${view.state.position.stageIndex}`}
                      view={view}
                      ref={taskDock}
                      activity={drawerActivity}
                      decisionChanged={changedDecision}
                      pendingAction={pendingAction}
                      working={
                        buildWorking ||
                        (testStage &&
                          (pendingAction === 'evaluate' ||
                            pendingAction === 'collect' ||
                            (!!view.evaluation && !resultUnavailable)))
                      }
                      summary={
                        testStage &&
                        (!fourStage || showOfficialTest || pendingAction === 'evaluate') ? (
                          <TestEvaluation
                            view={view}
                            mode="summary"
                            collectionFailed={resultUnavailable}
                            pendingAction={pendingAction}
                          />
                        ) : buildWorking ? (
                          <PendingAction
                            action={pendingAction === 'collect' ? 'collect' : 'compile'}
                          />
                        ) : undefined
                      }
                      action={
                        testStage && !fourStage && !view.actions.includes('next')
                          ? testAction
                          : view.actions.includes('next') &&
                            !exitHeld && (
                              <StageActionButton
                                className={actionBarButtonClass}
                                data-state={exitDisabled ? 'disabled' : 'ready'}
                                disabled={exitDisabled}
                                label={advanceLabel}
                                reason={replyWaitReason}
                                trailingIcon={
                                  <ArrowRight
                                    size={15}
                                    className="shrink-0 rtl:-scale-x-100"
                                    aria-hidden="true"
                                  />
                                }
                                aria-busy={pendingAction === 'next'}
                                onClick={() => void command('next')}
                              >
                                {pendingAction === 'next' && (
                                  <LoaderCircle size={13} className="shrink-0 animate-spin" />
                                )}
                              </StageActionButton>
                            )
                      }
                    >
                      {view.stage.kind === 'produce' && <ProductionContext view={view} />}

                      {(view.actions.includes('compile') ||
                        (view.stage.kind !== 'check' &&
                          view.evaluation?.purpose === 'compile')) && (
                        <div className="space-y-2" data-testid="pbl-build-controls">
                          {view.actions.includes('compile') && (
                            <button
                              className={button}
                              disabled={disabled || !!view.evaluation}
                              aria-busy={pendingAction === 'compile'}
                              onClick={() => void command('compile')}
                            >
                              {pendingAction === 'compile' && (
                                <LoaderCircle
                                  size={13}
                                  className="animate-spin"
                                  aria-hidden="true"
                                />
                              )}
                              {t('pblV3.build')}
                            </button>
                          )}
                          {view.evaluation?.purpose === 'compile' &&
                            view.stage.kind !== 'check' && (
                              <>
                                {(['starting', 'running'].includes(view.evaluation.state) ||
                                  pendingAction === 'collect') && (
                                  <span
                                    role="status"
                                    aria-busy="true"
                                    data-testid="pbl-build-status"
                                    className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
                                  >
                                    <LoaderCircle
                                      size={13}
                                      className="animate-spin"
                                      aria-hidden="true"
                                    />
                                    {t(
                                      pendingAction === 'collect'
                                        ? 'pblV3.activity.collect'
                                        : 'pblV3.activity.build',
                                    )}
                                  </span>
                                )}
                                <button
                                  className={button}
                                  disabled={disabled}
                                  onClick={() => void command('collect')}
                                >
                                  {t('pblV3.collect')}
                                </button>
                                <pre className="whitespace-pre-wrap text-xs">
                                  {view.evaluation.stdout}
                                  {view.evaluation.stderr}
                                </pre>
                              </>
                            )}
                        </div>
                      )}

                      {!fourStage && testStage && (
                        <TestEvaluation
                          view={view}
                          mode="details"
                          collectionFailed={resultUnavailable}
                          pendingAction={pendingAction}
                        />
                      )}
                      {!fourStage && decisionForms()}
                      {!fourStage && quizForm()}
                    </TaskDock>
                  </div>
                  {showPaneComposer && (
                    <form
                      data-pbl-tour="composer"
                      className="shrink-0 border-t bg-background p-3"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (canSend) void sendQuestion(text);
                      }}
                    >
                      {blockedReason &&
                        blockedReason !== 'busy' &&
                        blockedReason !== 'unsaved' &&
                        blockedReason !== 'pending' && (
                          <div
                            id={blockedId}
                            role="status"
                            data-testid="pbl-input-blocked"
                            className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
                          >
                            <p className="min-w-0 flex-1">
                              {t(`pblV3.inputBlocked.${blockedReason}`)}
                            </p>
                            {blockedReason === 'opening' && (
                              <button
                                type="button"
                                className={button}
                                onClick={() => void command('begin')}
                              >
                                {t('pblV3.retryOpening')}
                              </button>
                            )}
                          </div>
                        )}
                      {(blockedReason === 'busy' ||
                        blockedReason === 'unsaved' ||
                        blockedReason === 'pending') && (
                        <span id={blockedId} className="sr-only">
                          {t(`pblV3.inputBlocked.${blockedReason}`)}
                        </span>
                      )}
                      <LearnerComposer
                        key={view.id}
                        id={`pbl-chat-${sceneId}`}
                        {...composerProps}
                        describedBy={blockedReason ? blockedId : undefined}
                        voice={boardMode ? assistantMode !== 'closed' : showAssistant}
                        classic={!boardMode}
                      />
                    </form>
                  )}
                </section>
              </>
            }
          />
        </>
      )}
      {entryLoading && (
        <WorkbenchLoading
          root={workspaceRoot}
          onReturnToHero={entrySlow ? onReturnToHero : undefined}
        />
      )}
      {launchingApplication && (
        // The work is the first thing to look at: nothing else is offered until it is up.
        <div
          role="status"
          aria-live="polite"
          data-testid="pbl-application-launching"
          className="absolute inset-0 z-[70] grid place-items-center bg-background/75 backdrop-blur-sm"
        >
          <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground">
            <span className="size-9 animate-spin rounded-full border-[3px] border-primary/25 border-t-primary" />
            {t('pblV3.application.starting')}
          </div>
        </div>
      )}
      {view && onboarding.active && boardMode && (
        <WorkspaceTour
          key={view.id}
          standaloneHost={tourHost}
          steps={tourSteps}
          onStepChange={setTourStep}
          copy="pblV3.tour"
          doneLabel={waitingToStart ? 'pblV3.tour.done' : 'pblV3.onboarding.finish'}
          exitBackdropClassName={
            compactOpening &&
            waitingToStart &&
            !letterOpen &&
            !awaitingFirstWork &&
            !launchingApplication &&
            !onboardingBlocked
              ? 'pbl-letter-curtain'
              : undefined
          }
          onNavigate={() => {}}
          onSendExample={() => {}}
          onEnd={finishOnboarding}
        />
      )}
      {view && onboarding.active && !boardMode && (
        <WorkbenchOnboarding
          key={view.id}
          view={view}
          root={workspaceRoot}
          returnFocus={onboarding.returnFocus}
          onFinish={finishOnboarding}
        />
      )}
    </section>
  );
}

export function PBLV3Workspace({ sceneId, ...props }: WorkspaceProps) {
  return (
    <WorkspaceFrame sceneId={sceneId}>
      <PBLV3WorkspaceContent sceneId={sceneId} {...props} />
    </WorkspaceFrame>
  );
}

function visibleForOpeningLetter() {
  if (document.visibilityState !== 'visible') return false;
  // Account dialogs and classroom overlays may portal outside this workspace.
  return !Array.from(
    document.querySelectorAll<HTMLElement>(
      'dialog[open], [aria-modal="true"], [role="alertdialog"]',
    ),
  ).some(
    (dialog) =>
      !dialog.hasAttribute('data-pbl-letter-spotlight') &&
      !dialog.closest('.ws-tour-leaving[data-keep-backdrop]') &&
      !dialog.closest('[hidden], [inert], [aria-hidden="true"]') &&
      dialog.checkVisibility?.({ visibilityProperty: true }) !== false,
  );
}

function observeLetterVisibility(changed: () => void) {
  document.addEventListener('visibilitychange', changed);
  const observer = new MutationObserver(changed);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['open', 'aria-modal', 'role', 'inert', 'hidden', 'aria-hidden'],
  });
  return () => {
    document.removeEventListener('visibilitychange', changed);
    observer.disconnect();
  };
}
const ignoreLetterVisibility = () => () => {};
const noLetterSurface = () => false;

/** Admission is per visit and study. After the first visible delivery the learner can keep
 * reading through reconnects, while replaying the guide can temporarily cover the letter. */
function useOpeningLetterDelivery(studyId: string | undefined, ready: boolean) {
  const [arrivedStudy, setArrivedStudy] = useState<string>();
  const arrived = !!studyId && arrivedStudy === studyId;
  const eligible = !!studyId && (ready || arrived);
  const visible = useSyncExternalStore(
    eligible ? observeLetterVisibility : ignoreLetterVisibility,
    eligible ? visibleForOpeningLetter : noLetterSurface,
    noLetterSurface,
  );
  return {
    visible,
    arrived,
    acknowledge: () => {
      if (visible && !arrived && visibleForOpeningLetter()) setArrivedStudy(studyId);
    },
  };
}

/** True while `active` holds, for at most `limit` ms: a stuck launch never locks the page. */
function useLaunchHold(active: boolean, limit: number) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setExpired(true), limit);
    return () => {
      clearTimeout(timer);
      setExpired(false);
    };
  }, [active, limit]);
  return active && !expired;
}
