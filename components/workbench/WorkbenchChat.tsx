'use client';

/**
 * WorkbenchChat — the Pro workbench conversation, and (until the first page
 * lands) the whole surface.
 *
 * The visual system is the OpenPBL kimi-chat vocabulary adapted to a
 * single-agent surface; see `chat/workbench-chat.css` for the token mapping
 * and `chat/chat-timeline.tsx` for the layout rules.
 *
 * The composer never closes: the session is a conversation, and a run ending
 * (succeeded/failed/cancelled) just means the agent is listening again.
 * Every submit goes to `POST /messages`, steered into a live run, or
 * driving a new run on an idle session. An `ask_user` question card's answer is
 * the same submit with the option's label as its text — the answer protocol is
 * "the next user message" and nothing more. While a question is UNANSWERED the
 * composer is TAKEN OVER by its form (`chat/question-form.tsx`): the run ended on
 * `ask_user`, so there is nothing to type into until it is answered, and its
 * transcript row is at the bottom of a long log and easy to scroll past. The
 * dismiss control hands the box back — the question stays open, the form just stops holding it
 * (`dismissedQuestionKey` below), and the transcript card offers the way back.
 * While a run is live the composer
 * shows STOP (POST cancel) instead of send; that ends the run, never the
 * session. Enter still barges in.
 * Send/cancel failures surface as a sonner toast, not inline chrome.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Clock3, Loader2, Send, Square } from 'lucide-react';
import { toast } from 'sonner';
import { useI18n } from '@/lib/hooks/use-i18n';
import { WORKBENCH_CHAT_MIN_PX } from '@/lib/edit/contain-box';
import { cn } from '@/lib/utils/cn';
import {
  useElementRefsForSession,
  useElementRefsOwnerLifecycle,
  useElementRefsStore,
} from '@/lib/store/element-refs';
import {
  useCourseRefsForSession,
  useCourseRefsOwnerLifecycle,
  useCourseRefsStore,
} from '@/lib/store/course-refs';
import type { ElementRef } from '@/lib/workbench/element-refs';
import { makeCourseRef, type CourseRef } from '@/lib/workbench/course-refs';
import {
  orderCourseMentionCandidates,
  replaceCourseMention,
  type CourseMentionCandidate,
} from '@/lib/workbench/course-mention';
import {
  useWorkbenchCourseNavigation,
  useWorkbenchDraftConversation,
} from '@/lib/workbench/panel-context';
import { ComposerInput, focusComposerWhenShown, type ComposerInputHandle } from './composer-input';
import { ComposerPillRow } from './composer-pill';
import { ElementRefPills } from './element-ref-pills';
import { CourseMentionMenu } from './course-mention-menu';
import { stagedMaterialOf, type MaterialMentionCandidate } from '@/lib/workbench/material-mention';
import { composerFilesFromClipboard } from '@/lib/workbench/composer-file-transfer';
import {
  blockSentence,
  ComposerAttachments,
  ComposerDropLabel,
  useComposerFileDrop,
} from './composer-attachments';
import {
  settleSessionStatus,
  useWorkbenchStore,
  type ChatNode,
  type PlannedPage,
  type SessionStatus,
  sentMaterialOf,
  type WorkbenchMaterial,
} from '@/lib/workbench/session-store';
import {
  commandFailureCode,
  commandFailureText,
  isQuestionClosed,
  newMessageCommand,
  workbenchSessions,
  type MessageCommand,
  type OutgoingMessage,
} from '@/lib/workbench/session-client';
import { useNewChatHost } from '@/lib/workbench/new-chat-host';
import { useTourActive } from '@/lib/workbench/onboarding';
import {
  AtSignButton,
  AttachButton,
  SkillButton,
  SkillSlashMenu,
  VoiceButton,
  useComposerMaterials,
  useMaterialMentions,
  useMaterialSeed,
  type AgentSkillInfo,
  type MaterialSeed,
} from './compose-extras';
import { insertSkillHandle, seedSlashQuery } from '@/lib/workbench/composer-skills';
import { useComposerDraft, useMenuDismissal, type UnsentMessage } from './use-composer-draft';
import { useInlineMentions } from './use-inline-mentions';
import {
  expandMentions,
  stripMentions,
  type InlineMention,
} from '@/lib/workbench/composer-mentions';
import { resolveComposerMenu } from '@/lib/workbench/composer-menus';
import {
  isComposerLive,
  shouldPromptForRefInstruction,
  shouldDropPendingSend,
  shouldDropPendingStop,
} from './chat/composer-send-state';
import {
  COMPOSER_SEND_ARIA_KEYSHORTCUTS,
  composerKeyEventOf,
  shouldSendComposerKey,
} from '@/lib/workbench/composer-keys';
import { useDoubleEscapeStop } from './chat/composer-escape';
import { useWorkbenchAutoscroll } from './chat/autoscroll';
import { chatColumn, composerLayout, wbStyles as styles } from './chat/chat-styles';
import { ChatTimeline } from './chat/chat-timeline';
import { useQueueWait } from '@/lib/workbench/use-queue-wait';
import { queuedOpeningMessage } from '@/lib/workbench/queued-session';
import { type SeedCourseAsk, seedIsTitleOnlyChange } from '@/lib/workbench/draft-course-title';
import { pendingQuestion } from './chat/question-card-state';
import { QuestionForm } from './chat/question-form';
import { useQuestionDrafts, useQuestionHost, writtenAnswer } from '@/lib/workbench/question-host';
import { composerAnswerFor, type QuestionAnswer } from '@/lib/workbench/question-answer';
import { sessionScopedKey } from '@/lib/workbench/request-scope';
import { composerTakeover } from './chat/question-form-state';
import {
  shouldRetainTranscript,
  shouldShowWorkbenchEmptyState,
  WorkbenchChatEmptyState,
} from './chat/empty-state';
import { whileSending } from '@/lib/workbench/conversation-activity';
import { invalidateAgentSkills } from '@/lib/workbench/agent-skills';
import type { AgentFixDraftSeed } from '@/lib/workbench/agent-fix-handoff';
import { settleSentElementRefs } from '@/lib/workbench/element-ref-send-result';
import { useWorkbenchShellExtensions } from '@/lib/workbench/shell-extensions';

/**
 * Deliver a message, or the answer it is. An answer is text alone: one that
 * brings files or references goes as a message, which closes the question too.
 */
async function deliver(
  sessionId: string,
  message: OutgoingMessage,
  answer: QuestionAnswer | undefined,
): Promise<{ accepted: true; elementRefsAccepted: true; settled: boolean }> {
  const bare = ![message.materials, message.elementRefs, message.courseRefs].some((l) => l?.length);
  const receipt = await whileSending(
    sessionId,
    answer && bare
      ? workbenchSessions.answerQuestion(sessionId, answer, message.command)
      : workbenchSessions.sendMessage(sessionId, message),
  );
  return {
    accepted: true,
    elementRefsAccepted: true,
    // Delivered by an earlier try, and on the transcript already.
    settled: receipt.duplicate && receipt.seq <= useWorkbenchStore.getState().lastEventId,
  };
}

/** What a user bubble shows of a message that is not in the log. */
function bubbleOf({
  text,
  materials,
  elementRefs = [],
  courseRefs = [],
}: Pick<UnsentMessage, 'text' | 'materials' | 'elementRefs' | 'courseRefs'>) {
  return {
    text,
    ...(materials.length ? { materials: materials.map(sentMaterialOf) } : {}),
    ...(elementRefs.length ? { elementRefs: [...elementRefs] } : {}),
    ...(courseRefs.length ? { courseRefs: [...courseRefs] } : {}),
  };
}

/** The unsent messages without an option picked for the question `answer` is to. */
const withoutPick = (unsent: readonly UnsentMessage[], answer: QuestionAnswer | undefined) =>
  answer
    ? unsent.filter(
        (message) =>
          !message.answer ||
          !!message.answer.written ||
          message.answer.questionSeq !== answer.questionSeq,
      )
    : unsent;

const NO_ELEMENT_REFS: ElementRef[] = [];
const NO_COURSE_REFS: CourseRef[] = [];
const NO_UNSENT: readonly UnsentMessage[] = [];
/** How long another conversation's transcript may stay up while the next one loads. */
const TRANSCRIPT_RETENTION_GRACE_MS = 1_000;

export function WorkbenchChat({
  hosted = false,
  adjacentPanelOpen = false,
  covered = false,
  materialSeed,
  onMaterialSeedConsumed,
  agentFixSeed,
  onAgentFixSeedConsumed,
  newConversation = 0,
  conversation,
  onStartNewChat,
}: {
  /**
   * Rendered inside the workspace's conversation pane, which supplies the
   * header, the collapse and the way back to everything else. The chat then
   * carries none of its own navigation — a second back arrow floating over
   * the transcript would point somewhere the navigation tree already is.
   */
  hosted?: boolean;
  /**
   * Actual workspace layout, supplied by the shell. The attached conversation
   * fold briefly starts from its initial `panelOpen` value whenever Chat
   * changes, so a hosted chat must not use that value to size its transcript.
   */
  adjacentPanelOpen?: boolean;
  /**
   * Another page covers this conversation (the knowledge base). Its Escapes
   * close that page's own search, menus and dialogs; none of them is the
   * teacher asking to stop a run they cannot see.
   */
  covered?: boolean;
  /** A knowledge base hand-over; this composer takes the ones for its own owner key. */
  materialSeed?: MaterialSeed | null;
  onMaterialSeedConsumed?: (key: number) => void;
  /**
   * A "Fix with agent" hand-off: draft text for one composer. Like the
   * material seed it is an event, not state — applied once, never sent.
   */
  agentFixSeed?: AgentFixDraftSeed | null;
  onAgentFixSeedConsumed?: (key: number) => void;
  /**
   * Bumped each time a new chat is asked for. On a draft that is already
   * empty the owner key stays the same, but it is still another conversation.
   */
  newConversation?: number;
  /**
   * The conversation the workspace has navigated this pane to: a session id,
   * or the draft's owner key. It changes in the same commit as the teacher's
   * click, while the store attaches the session only in a later effect.
   * Without it, the composer's own owner is the fence.
   */
  conversation?: string | null;
  /**
   * The workspace's way out of a context-limit block, offered on the terminal
   * notice (see `new-chat-host`). A ref-backed stable callback; this component
   * only republishes it to the host store.
   */
  onStartNewChat?: () => void;
}) {
  const { t } = useI18n();
  const { composerNotice } = useWorkbenchShellExtensions();
  const sessionId = useWorkbenchStore((s) => s.sessionId);
  /**
   * No conversation yet — the workspace is showing an empty composer and the
   * session will be minted by the first message (see
   * `lib/workbench/first-message-session`). Everything below treats this as a
   * conversation that simply has no id yet: the composer is live, drafts are
   * staged against `composerOwnerId`, and `submit` routes through `start`.
   */
  const draftConversation = useWorkbenchDraftConversation();
  const composerOwnerId = sessionId ?? draftConversation?.ownerKey ?? null;
  /**
   * Is the store on the conversation the pane was navigated to? Not for a
   * moment after a switch: the workspace attaches the session in an effect,
   * and until it does `sessionId` is still the conversation just left. A send
   * or a stop then would reach that one, so the composer waits, draft kept.
   */
  const ownerAttached = conversation === undefined || conversation === composerOwnerId;
  const replaying = useWorkbenchStore((s) => s.replaying);
  /**
   * Is this pane waiting for a conversation's log?
   *
   * NOT the store's raw `replaying`. A pane holding a DRAFT conversation has no
   * session yet — the first message creates it — so there is nothing to catch up
   * to, and the stream hook that would eventually clear `replaying` never runs
   * without a session id.
   *
   * The `sessionId === null` term covers a deep link's first render, before the
   * store has attached to the id already present in workspace state.
   */
  const catchingUp = !draftConversation && (replaying || sessionId === null);
  /**
   * The conversation's history is too large even to be summarized: no resend
   * can fit, so the composer stays closed with a placeholder that says why,
   * and the way out is the notice's new-chat action.
   */
  const contextBlocked = useWorkbenchStore((s) => s.contextBlocked);
  /**
   * A blocked conversation must not take a message while its log is still
   * replaying: the block is only known once the terminal `session_end` has been
   * applied, so without this a reload would let one more message into a
   * conversation that cannot continue.
   */
  const canSend =
    ownerAttached &&
    !catchingUp &&
    !contextBlocked &&
    (sessionId !== null || draftConversation !== null);
  // Publish the terminal notice's way out (the context-limit block's new
  // chat). `undefined` unpublishes: a hosted chat with no workspace behind it
  // keeps the notice's explanation and simply offers no action.
  useEffect(() => {
    useNewChatHost.getState().setStart(onStartNewChat ?? null);
    return () => {
      if (useNewChatHost.getState().start === (onStartNewChat ?? null)) {
        useNewChatHost.getState().setStart(null);
      }
    };
  }, [onStartNewChat]);
  const chat = useWorkbenchStore((s) => s.chat);
  const status = useWorkbenchStore((s) => s.status);
  const plan = useWorkbenchStore((s) => s.plan);
  const panelOpen = useWorkbenchStore((s) => s.panelOpen);
  const effectivePanelOpen = hosted ? adjacentPanelOpen : panelOpen;
  /**
   * Switching conversations rebuilds the attached fold from its event log. The
   * old implementation replaced the whole transcript with a blank, centred
   * spinner for that interval; when chat owned the wide column this read as a
   * full-screen flash. Keep the last settled transcript painted but inert while
   * the next fold is on its way, for a moment: its stream can wait behind other
   * requests on a slow connection. After that, and on an initial deep link with
   * no previous content to retain, the pane gets the ordinary loader.
   */
  /**
   * A draft's first message, on screen from the moment it is sent. The draft
   * has no conversation yet — the message is what creates it — so nothing in
   * the store can show it until the new conversation is attached and its log
   * replayed; without this the column sat empty in between. It steps aside
   * the moment the store shows a message of the teacher's own.
   */
  const [openingMessage, setOpeningMessage] = useState<ChatNode | null>(null);
  const [openingOwner, setOpeningOwner] = useState(composerOwnerId);
  if (openingOwner !== composerOwnerId) {
    setOpeningOwner(composerOwnerId);
    // The draft becoming its own conversation keeps the bubble; another
    // conversation, or a new draft, does not.
    if (!(openingOwner?.startsWith('draft:') && !composerOwnerId?.startsWith('draft:'))) {
      setOpeningMessage(null);
    }
  }
  // A request still waiting for a runner has no events yet, its own message
  // included: show what was asked from the start (see `queuedOpeningMessage`).
  const sessionPrompt = useWorkbenchStore((s) => s.sessionPrompt);
  const queuedOpening = useMemo(
    () => queuedOpeningMessage({ status, chat, prompt: sessionPrompt }),
    [status, chat, sessionPrompt],
  );
  const queued = status === 'queued';
  const showQueued = useQueueWait(sessionId, queued);
  const liveChat = useMemo(() => {
    const opening = openingMessage ?? queuedOpening;
    return opening && !chat.some((node) => node.kind === 'user') ? [...chat, opening] : chat;
  }, [chat, openingMessage, queuedOpening]);
  const settledTranscriptRef = useRef<{
    readonly sessionId: string | null;
    readonly chat: ChatNode[];
    readonly plan: PlannedPage[];
  } | null>(null);
  useEffect(() => {
    if (catchingUp) return;
    settledTranscriptRef.current = { sessionId, chat: liveChat, plan };
  }, [catchingUp, sessionId, liveChat, plan]);
  const [retentionGraceOver, setRetentionGraceOver] = useState(false);
  useEffect(() => {
    if (!catchingUp) return;
    const timer = setTimeout(() => setRetentionGraceOver(true), TRANSCRIPT_RETENTION_GRACE_MS);
    return () => {
      clearTimeout(timer);
      setRetentionGraceOver(false);
    };
  }, [catchingUp, sessionId]);
  const retainedTranscript = shouldRetainTranscript({
    catchingUp,
    settledSessionId: settledTranscriptRef.current?.sessionId,
    sessionId,
    // A draft turning into its conversation keeps its opening bubble until the
    // replay lands: the retained transcript is that same conversation's.
    graceOver: retentionGraceOver && !openingMessage,
  })
    ? settledTranscriptRef.current
    : null;
  // While a just-created conversation replays, the bubble already sent stays.
  const displayedChat = useMemo(
    () =>
      catchingUp && openingMessage && retainedTranscript
        ? retainedTranscript.chat.some((node) => node.key === openingMessage.key)
          ? retainedTranscript.chat
          : [...retainedTranscript.chat, openingMessage]
        : (retainedTranscript?.chat ?? liveChat),
    [catchingUp, openingMessage, retainedTranscript, liveChat],
  );
  const displayedPlan = retainedTranscript?.plan ?? plan;

  const fenceOwner = conversation === undefined ? composerOwnerId : conversation;
  const shownOwner = useRef(fenceOwner);
  const createdHere = useRef<string | null>(null);
  const draftOwner =
    fenceOwner === null && createdHere.current !== null ? shownOwner.current : fenceOwner;
  const promoteFrom =
    draftOwner !== null && draftOwner === createdHere.current ? shownOwner.current : null;
  const composer = useComposerDraft(draftOwner, promoteFrom);
  const { draft, caret, caretBesideChip, slashDismissed, mentionDismissed } = composer.fields;
  const {
    setDraft,
    setCaret,
    setCaretBesideChip,
    setSlashDismissed,
    setMentionDismissed,
    pendingCaret,
    pickedMaterials,
    seededCourse,
    seededAsk,
  } = composer;
  useMenuDismissal(draft, slashDismissed, setSlashDismissed);
  useMenuDismissal(draft, mentionDismissed, setMentionDismissed);
  const reportCaret = useCallback(
    (next: number, besideChip: boolean) => {
      setCaret(next);
      setCaretBesideChip(besideChip);
    },
    [setCaret, setCaretBesideChip],
  );
  /**
   * Put text in the box, caret at its end — the ONE door for a write that replaces
   * the whole draft (cleared on send, restored when the send is refused).
   *
   * The pair has to move together: `caret` is what both triggers read the token
   * around, so a draft swapped in under a caret that belongs to the previous one
   * can open a menu the user never asked for — a restored `/handle …` message with
   * the caret still at 0 would pop the skill menu open over the failure toast.
   */
  const replaceDraft = useCallback(
    (text: string) => {
      setDraft(text);
      setCaret(text.length);
      setCaretBesideChip(false);
    },
    [setDraft, setCaret, setCaretBesideChip],
  );
  const [busy, setBusy] = useState(false);
  // Optimistic send: the composer must show STOP the instant send is pressed,
  // not when the runner's next claim scan surfaces `session_resumed` in the
  // fold. `pendingSend` bridges that gap; `sendStartedStatus` is the fold
  // status at send time, and the effect below drops the flag the moment the
  // fold moves off it (the runner confirmed, or a terminal `session_end`
  // settled the send) — or the POST failure path clears it directly.
  const [pendingSend, setPendingSend] = useState(false);
  const sendStartedStatus = useRef<SessionStatus | null>(null);
  /**
   * Which draft a send belongs to. A knowledge base hand-over starts a new
   * draft in this same composer (often under the same `draft:<course>` key)
   * while the previous draft's first message may still be on its way; that
   * send's completion must then leave the new draft alone -- no restored text,
   * no settling of its picks, no busy or STOP state of its own.
   */
  const sendDraft = useRef(0);
  /** What the send in flight carries, until it settles or is released. */
  const removeSendingMaterials = useRef<(() => void) | null>(null);
  /** The unsent messages that have been on screen (see `resetComposer`). */
  const shownUnsent = useRef(new WeakSet<UnsentMessage>());
  /**
   * Leave the send in flight to finish on its own: its completion no longer
   * restores text, settles picks or holds the busy and STOP state (see
   * `submit`). The message itself still goes where it was sent.
   */
  const releaseSend = () => {
    sendDraft.current += 1;
    removeSendingMaterials.current = null;
    createdHere.current = null;
    setBusy(false);
    sendStartedStatus.current = null;
    setPendingSend(false);
  };
  /**
   * Bumped when the composer leaves a conversation; a stop in flight belongs
   * to the one it was pressed in.
   */
  const conversationTurn = useRef(0);
  const stopping = useRef(false);
  /**
   * The one question whose form the user waved off, by node key. Local and
   * deliberately shallow: it is a "not now", not an answer, so nothing about it
   * is persisted and nothing about the question changes. Keying it by node means
   * a NEW question takes the composer over again on its own — there is no flag to
   * remember to reset.
   */
  // Node keys repeat across conversations and this component outlives a
  // switch, so both question markers are held with their conversation
  // (`sessionScopedKey`) and read back only for the attached one.
  const [dismissedQuestion, setDismissedQuestion] = useState<string | null>(null);
  // The question whose form was brought back to write a free-text answer.
  const [freeTextQuestion, setFreeTextQuestion] = useState<string | null>(null);
  const questionMark = (key: string) => sessionScopedKey(sessionId, key);
  const setDismissedQuestionKey = (key: string | null) =>
    setDismissedQuestion(key === null ? null : questionMark(key));
  // Only the waiting question can have been waved off.
  // The question an answer was refused for: closed, whatever the transcript says yet.
  const [closedQuestion, setClosedQuestion] = useState<string | null>(null);
  const asked = pendingQuestion(chat);
  const waiting = asked && closedQuestion !== questionMark(asked.key) ? asked : null;
  const dismissedQuestionKey =
    waiting && dismissedQuestion === questionMark(waiting.key) ? waiting.key : null;
  const waitingKey = waiting?.key ?? null;
  /** The question a message from here answers, or was about to. */
  const answeredHere = useRef<string | null>(null);
  /** An answer that was not sent goes to the composer; whether to send it is the user's call. */
  const keepUnsent = useCallback(
    (text: string) => {
      composer.setDraft([composer.fields.draft, text].filter(Boolean).join('\n'));
      composer.setCaret(composer.fields.draft.length);
      toast.info(t('workbench.question.answeredElsewhereKept'));
    },
    [composer, t],
  );
  // Answered in another tab or by another client while an answer was being
  // written here. Read on the way out: the transcript's card drops the draft next.
  useEffect(() => {
    if (!sessionId || !waitingKey) return;
    const mark = sessionScopedKey(sessionId, waitingKey);
    return () => {
      const shown = useWorkbenchStore.getState();
      const node = shown.sessionId === sessionId && shown.chat.find((n) => n.key === waitingKey);
      if (!node || !node.questionAnswered || answeredHere.current === mark) return;
      const written = writtenAnswer(useQuestionDrafts.getState().drafts[mark]);
      if (written) keepUnsent(written);
    };
  }, [keepUnsent, sessionId, waitingKey]);
  const composerRef = useRef<ComposerInputHandle | null>(null);
  // A fresh editor keeps undo local. Restore the saved selection without
  // taking focus away from the conversation list.
  useLayoutEffect(() => {
    const offset = composer.fields.caret;
    if (offset) composerRef.current?.setSelectionRange(offset, offset);
  }, [composer, fenceOwner]);
  // While a guided tour is playing it owns the keyboard: the composer must not
  // pull focus into itself behind the modal card (the Edit tour's last step
  // reveals this pane, so the seeding below would otherwise steal the focus the
  // card needs for Enter to finish the guide).
  const tourActive = useTourActive();
  const [speechActive, setSpeechActive] = useState(false);
  const handleTranscription = useCallback((text: string) => {
    composerRef.current?.insertTranscription(text);
  }, []);
  // The mirror flag for stop: `POST /cancel` answers 202 ("asked"), and the run
  // only actually ends when the loop notices between steps — after the tool in
  // flight returns, which can be tens of seconds. Without this the button just
  // sat there and stopping read as broken.
  const [pendingStop, setPendingStop] = useState(false);
  // Durable material assets can be attached mid-conversation too.
  const materials = useComposerMaterials([], composer);
  const seedTargeted =
    materialSeed?.target.kind === 'chat' && materialSeed.target.ownerKey === fenceOwner;
  // A hand-over from the knowledge base starts a new conversation: what was
  // typed or staged for the one before stays behind. This composer is not
  // remounted for it -- the same draft key, or a session it showed before --
  // so it is cleared here, once per hand-over. Declared before
  // `useMaterialSeed`: in the same commit it clears, then the source is staged.
  const handOverKey = seedTargeted ? materialSeed.key : null;
  const resetComposer = () => {
    releaseSend();
    replaceDraft('');
    pendingCaret.current = null;
    pickedMaterials.clear();
    seededCourse.current = null;
    seededAsk.current = null;
    inlineMentions.reset();
    setSlashDismissed(null);
    setMentionDismissed(null);
    // One that failed while the teacher was elsewhere has not been seen yet.
    composer.setUnsent(
      composer.fields.unsent.filter((message) => !shownUnsent.current.has(message)),
    );
    setMentionOpen(false);
    materials.startOver();
    const elementRefs = useElementRefsStore.getState();
    if (elementRefs.ownerSessionId === fenceOwner) elementRefs.clear();
    const courseRefs = useCourseRefsStore.getState();
    if (courseRefs.ownerSessionId === fenceOwner) courseRefs.clear();
  };
  // Another conversation in this composer: the teacher switched, or a
  // background change moved the column. A send or an upload still on its way
  // belongs to the conversation it was started in, so it must not land in
  // this one -- no restored text, no settled or added pills, no busy or STOP
  // state left over. What the send carried leaves the staging list with it.
  // Layout, so a completion arriving right after the switch already finds
  // itself fenced off.
  const leaveConversation = () => {
    createdHere.current = null;
    conversationTurn.current += 1;
    if (removeSendingMaterials.current) {
      removeSendingMaterials.current();
      releaseSend();
    }
    if (stopping.current) {
      stopping.current = false;
      setBusy(false);
    }
    setPendingStop(false);
  };
  // Fenced by where the pane was navigated, not by the store, which still
  // holds the previous session until its attachment effect runs: a request
  // failing in between would otherwise refill the next conversation.
  useLayoutEffect(() => {
    if (fenceOwner === shownOwner.current) return;
    if (fenceOwner === null) {
      // Between two conversations. Once a draft's session exists, this may be
      // the way to it: decide when the next one is known.
      if (createdHere.current !== null) return;
    } else if (fenceOwner === createdHere.current) {
      // The draft's own conversation, created and now open: the same one.
      createdHere.current = null;
      shownOwner.current = fenceOwner;
      return;
    }
    shownOwner.current = fenceOwner;
    leaveConversation();
    // Once per owner change; the helpers are read as they are then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fenceOwner]);
  // A new chat asked for on a draft keeps the draft's owner key, but the
  // shell no longer opens what the earlier draft creates: the same release.
  const shownNewConversation = useRef(newConversation);
  useLayoutEffect(() => {
    if (newConversation === shownNewConversation.current) return;
    shownNewConversation.current = newConversation;
    leaveConversation();
    resetComposer();
    // A tour is playing: its card owns the keyboard (see `tourActive` above).
    if (tourActive) return;
    // A new chat is for typing: the box takes focus once it is on screen.
    return focusComposerWhenShown(composerRef, 'workbench-chat-composer');
    // Once per request; the helpers are read as they are then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newConversation]);
  useLayoutEffect(() => {
    if (handOverKey !== null) resetComposer();
    // Once per hand-over, before useMaterialSeed stages the new material.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handOverKey]);
  // While the material handed over is waiting for the gate, a send would
  // leave without it: the button and Enter (via `send`) both wait.
  const awaitingMaterial = useMaterialSeed({
    seed: materialSeed,
    targeted: seedTargeted,
    materials,
    onConsumed: onMaterialSeedConsumed,
  });
  // Slide elements the user pointed at on the canvas (the edit dock's lasso).
  // The staging lives in its own store because the picker is on the other side
  // of the workspace; this surface only reads it and clears it on send.
  useElementRefsOwnerLifecycle(composerOwnerId);
  const elementRefs = useElementRefsForSession(fenceOwner);
  // The courses the user named with `@` for THIS turn. Same owner-fenced draft
  // discipline as the element refs above, and the same lifecycle owner: this
  // component. The classroom pane never writes it — the whole point of the
  // mention is that the agent is told, not that it infers from what is open.
  useCourseRefsOwnerLifecycle(composerOwnerId);
  const courseRefs = useCourseRefsForSession(fenceOwner);
  /**
   * The `@` picks, written into the draft as inline mentions (see
   * `use-inline-mentions`); taking one out of the text takes its reference too.
   */
  const inlineMentions = useInlineMentions(
    (dropped: InlineMention) => {
      if (dropped.kind === 'course') useCourseRefsStore.getState().remove(dropped.id);
      else materials.remove(dropped.id);
    },
    (revived: InlineMention) => {
      if (revived.kind === 'course') {
        const ref = makeCourseRef(revived.id, revived.name);
        if (ref) useCourseRefsStore.getState().add(ref);
      } else {
        const material = pickedMaterials.get(revived.id);
        if (material) materials.addExisting(material);
      }
    },
    composer.mentions,
  );
  // The reference store detaches on navigation. Rebuild the active draft's
  // course picks only once the store has caught up with the pane.
  useEffect(() => {
    if (!ownerAttached) return;
    const mentions = composer.mentions.read();
    if (!mentions.some((mention) => mention.kind === 'course')) return;
    const courses = useCourseRefsStore.getState();
    const kept = mentions.filter((mention) => {
      if (mention.kind !== 'course') return true;
      if (courses.ownerSessionId !== composerOwnerId) return false;
      if (courses.refs.some((ref) => ref.stageId === mention.id)) return true;
      const accessible = (navigation?.courseOptions ?? []).some(
        (course) => course.id === mention.id,
      );
      const ref = accessible ? makeCourseRef(mention.id, mention.name) : null;
      if (!ref) return false;
      courses.add(ref);
      return true;
    });
    if (kept.length !== mentions.length) inlineMentions.restore(kept);
    // Once per owner change; the mentions and options are read as they are then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerOwnerId, ownerAttached]);
  /**
   * An empty conversation opened FOR a course (`draftConversation.course`)
   * starts with that course named, exactly as an `@` pick would name it: one
   * mention in the text, one course reference beside it, the caret after it.
   * That mention is the conversation's whole binding to the course
   * (`boundCourseId` at send); deleting it leaves an ordinary new conversation.
   *
   * Asked again (the same button, or another course's tab while the draft is
   * open), the named course is swapped only while the composer still holds
   * nothing but what was written here: once the user has typed, their mentions
   * are theirs.
   */
  const seedCourse = sessionId ? null : (draftConversation?.course ?? null);
  useEffect(() => {
    if (!ownerAttached) return;
    if (!seedCourse) {
      seededAsk.current = null;
      // Nothing named any more (a conversation now, or New chat): nothing
      // bound, and a mention that is all the composer holds goes with it.
      const seeded = seededCourse.current;
      seededCourse.current = null;
      if (seeded && draft === seeded.text) {
        const courses = useCourseRefsStore.getState();
        if (courses.ownerSessionId === composerOwnerId) courses.remove(seeded.stageId);
        inlineMentions.reset();
        replaceDraft('');
      }
      return;
    }
    const ask: SeedCourseAsk = {
      stageId: seedCourse.stageId,
      title: seedCourse.title,
      ownerId: composerOwnerId,
      ask: newConversation,
    };
    // Only the title changed (it arrived after the course opened): rewrite the
    // mention in place, but leave focus and the caret where the user has them.
    const titleOnly = seedIsTitleOnlyChange(seededAsk.current, ask);
    seededAsk.current = ask;
    const seeded = seededCourse.current;
    const untouched =
      composer.fields.draft === '' ||
      (seeded !== null &&
        draft === seeded.text &&
        inlineMentions.mentions.every((m) => m.kind === 'course' && m.id === seeded.stageId));
    if (!untouched) return;
    const ref = makeCourseRef(seedCourse.stageId, seedCourse.title);
    if (!ref) return;
    const courses = useCourseRefsStore.getState();
    if (courses.ownerSessionId !== composerOwnerId) return;
    if (seeded) courses.remove(seeded.stageId);
    inlineMentions.reset();
    courses.add(ref);
    const written = inlineMentions.add('', 0, 0, {
      kind: 'course',
      id: ref.stageId,
      name: ref.title,
    });
    if (!written) return;
    seededCourse.current = { stageId: ref.stageId, text: written.draft };
    const composerFocused = !!document.activeElement?.closest(
      '[data-testid="workbench-chat-composer"]',
    );
    // The caret effect focuses the composer: a title-only rewrite moves the
    // caret only when the composer already holds focus.
    if (!titleOnly || composerFocused) pendingCaret.current = written.caret;
    setCaret(written.caret);
    setDraft(written.draft);
    // The mention just written must not open the menu it would come from.
    setMentionDismissed(written.draft);
    setSlashDismissed(written.draft);
    if (titleOnly) return;
    // A tour is playing: its card owns the keyboard (see `tourActive` above).
    if (tourActive) return;
    return focusComposerWhenShown(composerRef, 'workbench-chat-composer');
    // Once per ask and per course: the draft and mentions are read as they are then.
    // Also when the course's title arrives late (a course outside the viewer's
    // list, named by its document once loaded): an untouched mention is rewritten.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedCourse?.stageId, seedCourse?.title, composerOwnerId, ownerAttached, newConversation]);
  /**
   * A "Fix with agent" hand-off (`lib/workbench/agent-fix-handoff`): the issue
   * arrives as draft text for the empty conversation opened for its course. It
   * opens the way "Edit with AI" does — the course named first — and the
   * prefill follows the mention, the caret at its end. What was typed before is
   * replaced (with the mentions it carried); it is never sent: the owner
   * reviews it and sends it themselves.
   *
   * Declared after the course mention above and applied only once that course
   * is the one this composer names, so the mention's own seeding never lands
   * on top of the prefill.
   */
  const fixSeed =
    agentFixSeed &&
    agentFixSeed.ownerKey === composerOwnerId &&
    seedCourse?.stageId === agentFixSeed.courseId
      ? agentFixSeed
      : null;
  const fixSeedFocus = useRef<(() => void) | null>(null);
  useEffect(() => () => fixSeedFocus.current?.(), []);
  useEffect(() => {
    if (!fixSeed || !seedCourse) return;
    const courses = useCourseRefsStore.getState();
    if (courses.ownerSessionId !== composerOwnerId) return;
    const ref = makeCourseRef(seedCourse.stageId, seedCourse.title);
    if (!ref) return;
    onAgentFixSeedConsumed?.(fixSeed.key);
    courses.clear();
    inlineMentions.reset();
    materials.startOver();
    const elementRefs = useElementRefsStore.getState();
    if (elementRefs.ownerSessionId === composerOwnerId) elementRefs.clear();
    courses.add(ref);
    const written = inlineMentions.add('', 0, 0, {
      kind: 'course',
      id: ref.stageId,
      name: ref.title,
    });
    if (!written) return;
    // The mention alone is what was seeded: with the prefill after it the
    // draft counts as the owner's, so nothing rewrites it from here on.
    seededCourse.current = { stageId: ref.stageId, text: written.draft };
    const text = `${written.draft}${fixSeed.text}`;
    pendingCaret.current = text.length;
    replaceDraft(text);
    // Nothing in the prefill opens a menu it happens to resemble.
    setMentionDismissed(text);
    setSlashDismissed(text);
    // Not this effect's cleanup: dropping the consumed seed re-runs it, and
    // must not cancel the focus the hand-off asked for.
    fixSeedFocus.current?.();
    fixSeedFocus.current = focusComposerWhenShown(composerRef, 'workbench-chat-composer');
    // Once per hand-off key, with no guard of its own: when development
    // replays effects, the course mention above is replayed from the same
    // render and rewritten bare, and this must land after it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fixSeed?.key]);
  const refreshedCreateCalls = useRef(new Set<string>());

  // The durable completed tool node is the source of truth: replay and a live
  // stream take the same path, and each tool call invalidates the shared
  // registry at most once even though several composer surfaces consume it.
  useEffect(() => {
    for (const node of chat) {
      if (
        node.kind !== 'tool' ||
        node.toolName !== 'create_skill' ||
        node.toolState !== 'done' ||
        !node.toolDetails ||
        refreshedCreateCalls.current.has(sessionScopedKey(sessionId, node.key))
      ) {
        continue;
      }
      // Keyed with the conversation: a tool call's key repeats in another one.
      refreshedCreateCalls.current.add(sessionScopedKey(sessionId, node.key));
      void invalidateAgentSkills().catch(() => {
        // The durable success card remains the receipt. Menus expose their own
        // retry state if this refresh fails.
      });
    }
  }, [chat, sessionId]);

  // At the end of the transcript, once it is this conversation's.
  const failed = !catchingUp && ownerAttached ? composer.fields.unsent : NO_UNSENT;
  const unsent = useMemo(() => {
    if (!failed.length) return failed;
    // The event can arrive before the POST fails, or later on replay.
    const accepted = new Set<string>();
    for (const node of chat) {
      if (node.kind === 'user' && node.clientRequestId) accepted.add(node.clientRequestId);
    }
    return failed.filter((message) => !accepted.has(message.command.key));
  }, [chat, failed]);
  useEffect(() => {
    for (const message of unsent) shownUnsent.current.add(message);
  }, [unsent]);
  const sendAgainRef = useRef(sendAgain);
  sendAgainRef.current = sendAgain;
  const shownChat = useMemo(
    () =>
      unsent.length === 0
        ? displayedChat
        : [
            ...displayedChat,
            ...unsent.flatMap((message): ChatNode[] => [
              { key: `unsent-${message.command.key}`, kind: 'user', ...bubbleOf(message) },
              {
                key: `unsent-notice-${message.command.key}`,
                kind: 'system',
                tone: 'error',
                text: '',
                copyKey: 'workbench.chat.sendFailed',
                errorCode: message.errorCode,
                onRetry: () => void sendAgainRef.current(message),
              },
            ]),
          ],
    [displayedChat, unsent],
  );
  const { scrollRef, viewportRef, contentRef, isNearBottom, scrollToBottom } =
    useWorkbenchAutoscroll(shownChat);
  // The transcript's column centers inside the scroll viewport, whose content box
  // is narrower than the footer's by however much the scrollbar reserves — 0 with
  // overlay scrollbars, ~15px classic. The footer pads its right by that MEASURED
  // width, so both columns center inside boxes of the same width and their left
  // edges are equal at every pane width. Measured, never assumed: guessing a
  // scrollbar width is exactly the class of numeric fix that already failed here.
  const [scrollbarWidth, setScrollbarWidth] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const readScrollbar = () => setScrollbarWidth(el.offsetWidth - el.clientWidth);
    readScrollbar();
    const observer = new ResizeObserver(readScrollbar);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRef, catchingUp, retainedTranscript]);
  // How to put a classroom on screen. There is deliberately no derived list of
  // "the classrooms this conversation is involved with" any more: a classroom is
  // picked per answer, and what an answer touched is a row in the transcript
  // (`lib/workbench/run-courses`), not a standing property of the chat.
  const navigation = useWorkbenchCourseNavigation();
  /**
   * The classroom picker: one menu, ONE open state, two ways in.
   *
   * Typing `@` opens it on the token in the draft (`mention`); the `@` BUTTON
   * (between attach and skill) opens it with no token at all (`mentionOpen`).
   * Both feed `mentionMenuOpen`, and every way out goes through `closeMention`
   * — Escape, a press outside the menu, picking a row, sending, and switching
   * conversation.
   *
   * Closing NEVER touches the draft: `mentionDismissed` remembers the text the
   * menu was dismissed on, so the same `@` token does not immediately reopen it,
   * and typing anything else brings it back.
   */
  const [mentionOpen, setMentionOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const {
    menu: openMenu,
    slash,
    mention,
  } = resolveComposerMenu({
    draft,
    caret,
    caretBesideChip,
    slashDismissedOn: slashDismissed,
    mentionDismissedOn: mentionDismissed,
    courseMenuRequested: mentionOpen,
    // The `@` keystroke and the `@` button hold the same bar: no courses to
    // name means no menu at all, not an empty one.
    // Classrooms, or the knowledge base when materials are enabled.
    courseMenuAvailable: (navigation?.courseOptions?.length ?? 0) > 0 || materials.enabled,
  });
  const mentionQuery = mentionOpen ? pickerQuery : (mention?.query ?? '');
  const mentionMenuOpen = openMenu === 'course';
  const mentionMenuId = useId();
  const untitledCourse = t('workspace.untitledCourse');
  const mentionCandidates = useMemo(
    () =>
      !mentionMenuOpen
        ? []
        : orderCourseMentionCandidates({
            query: mentionQuery ?? '',
            activeCourseId: navigation?.activeCourseId ?? null,
            courses: navigation?.courseOptions ?? [],
            referencedIds: courseRefs.map((ref) => ref.stageId),
            excludedIds: navigation?.generatingCourseIds,
            untitled: untitledCourse,
          }),
    [
      courseRefs,
      mentionMenuOpen,
      mentionQuery,
      navigation?.activeCourseId,
      navigation?.courseOptions,
      navigation?.generatingCourseIds,
      untitledCourse,
    ],
  );
  const closeMention = useCallback(() => {
    setMentionOpen(false);
    // The draft is untouched — this only stops the token in it from reopening
    // the menu that was just dismissed.
    setMentionDismissed(draft);
    composerRef.current?.focus();
  }, [draft, setMentionDismissed]);
  /**
   * The toolbar opens the shared picker; its search field takes focus on mount.
   */
  const openMention = useCallback(() => {
    composerRef.current?.focus();
    setMentionDismissed(null);
    setPickerQuery('');
    setMentionOpen(true);
  }, [setMentionDismissed]);
  /**
   * A pick names the course for THIS turn, and that is all it does. The trigger
   * text is not part of the sentence, so it goes; a menu opened from the button
   * has no trigger to remove and leaves the draft alone.
   */
  /** What every pick leaves behind: the token out of the draft, the menu shut. */
  const finishMentionPick = useCallback(
    (pick?: Parameters<typeof inlineMentions.add>[3]) => {
      // The splice can land mid-sentence now, so the caret goes back where the
      // token was rather than wherever a shrinking controlled value leaves it.
      const removal = !mentionOpen && mention ? replaceCourseMention(draft, mention) : null;
      let next = removal?.draft ?? draft;
      let nextCaret = removal?.caret ?? composerRef.current?.selectionStart ?? draft.length;
      // The pick goes into the sentence where the `@` was, as an inline mention.
      const written = pick ? inlineMentions.add(next, nextCaret, nextCaret, pick) : null;
      if (written) {
        next = written.draft;
        nextCaret = written.caret;
      }
      if (next !== draft) {
        pendingCaret.current = nextCaret;
        setCaret(nextCaret);
        setDraft(next);
      }
      // The mention just written must not reopen the menu it came from.
      setMentionDismissed(next);
      setMentionOpen(false);
      // The other direction of the same rule: what the splice leaves behind may
      // be a live `/handle`, and finishing with one menu must not open another.
      setSlashDismissed(next);
      composerRef.current?.focus();
    },
    [
      draft,
      inlineMentions,
      mention,
      mentionOpen,
      pendingCaret,
      setCaret,
      setDraft,
      setMentionDismissed,
      setSlashDismissed,
    ],
  );
  const pickMention = useCallback(
    (candidate: CourseMentionCandidate) => {
      const ref = makeCourseRef(candidate.stageId, candidate.title);
      if (!ref) return finishMentionPick();
      useCourseRefsStore.getState().add(ref);
      finishMentionPick({ kind: 'course', id: ref.stageId, name: ref.title });
    },
    [finishMentionPick],
  );
  /**
   * A knowledge-base pick stages the material as one more pill, exactly like a
   * finished upload: nothing is attached until the message is sent.
   */
  const materialMentions = useMaterialMentions({
    open: mentionMenuOpen,
    enabled: materials.enabled,
    query: mentionQuery ?? '',
    chat: draftConversation ? undefined : chat,
    staged: materials.materials,
  });
  const pickMaterialMention = useCallback(
    (candidate: MaterialMentionCandidate) => {
      const staged = stagedMaterialOf(candidate);
      const outcome = materials.addExisting(staged);
      pickedMaterials.set(staged.materialId, staged);
      finishMentionPick(
        outcome === 'staged' || outcome === 'already'
          ? { kind: 'material', id: staged.materialId, name: staged.name }
          : undefined,
      );
    },
    [finishMentionPick, materials, pickedMaterials],
  );

  /**
   * A `/` query takes the composer's one popover slot, so the button's request is
   * spent rather than merely hidden — otherwise it would resurface the instant the
   * query ended.
   */
  useEffect(() => {
    if (slash !== null) setMentionOpen(false);
  }, [slash]);

  /**
   * A different conversation (or this surface unmounting) leaves no menu behind.
   * Without this the picker would still be hanging over a composer whose owner,
   * candidates and draft all just changed.
   */
  useEffect(() => {
    setMentionOpen(false);
    return () => setMentionOpen(false);
  }, [fenceOwner]);

  const live = isComposerLive({ status, pendingSend });
  // The agent's open question, if it is waiting on one. Derived from the same
  // fold the timeline renders, so the composer's form and the transcript's card
  // can never disagree about what was asked or whether it still needs an answer.
  const pending = waiting;
  // The composer IS the question while one waits, unless this exact question's
  // form was dismissed. One derived value, so the swap below and the card's way
  // back cannot describe different states.
  // While the request preview shows this question as its form, the composer
  // stays a composer and the transcript row points across to it.
  const previewQuestionKey = useQuestionHost((s) => s.previewKey);
  const previewHostsQuestion =
    pending !== null && sessionScopedKey(sessionId, pending.key) === previewQuestionKey;
  const takeover = previewHostsQuestion
    ? null
    : composerTakeover({ pending, dismissedKey: dismissedQuestionKey });
  // Pure-derived: the idle placeholder owns the rail only while it is truly
  // empty — no messages, not catching up, no run live. It disappears the
  // instant a bubble lands or a send flips the composer to STOP.
  const showEmptyState = shouldShowWorkbenchEmptyState({ chat: shownChat, catchingUp, live });
  // Where the composer sits, and therefore how much of the viewport the
  // transcript gets. See `composerLayout`.
  const layout = composerLayout(takeover !== null);
  // Is anything attached to the next message? The context block inside the input
  // box exists only when it has something to hold, so an empty composer is the
  // same height it always was. A loaded skill is NOT one of these things: it is
  // text in the box, not something staged beside it.
  // A course is only ever named in the text; a material picked from the `@`
  // menu is too, so it has no card.
  const mentionedMaterial = (materialId: string) => inlineMentions.has('material', materialId);
  const attachmentBlockReason = materials.sendBlock
    ? blockSentence(materials.sendBlock, t)
    : undefined;
  const sendLabel = t('workbench.common.send');
  const drop = useComposerFileDrop({
    enabled: materials.enabled,
    disabled: !canSend,
    onFiles: materials.addFiles,
  });

  /**
   * A skill handle was written into the draft (picked from the `/` menu, opened
   * by typing one or by the skill button): put the caret after it so the user
   * can keep typing. After the controlled value has landed, hence an effect on
   * `draft` rather than a write inside the handler.
   */
  useEffect(() => {
    const caret = pendingCaret.current;
    if (caret === null) return;
    pendingCaret.current = null;
    const input = composerRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(caret, caret);
  }, [draft, pendingCaret]);

  /**
   * Write a skill handle into the draft, and leave NO menu open behind it —
   * neither the `/` menu it was picked from (the inserted handle ends the query)
   * nor the `@` menu (whose open state must not survive the slash query that hid
   * it). Both dismissals are recorded against the resulting draft, so nothing
   * reopens until the user types something new.
   */
  const loadSkill = useCallback(
    (skill: AgentSkillInfo) => {
      // The live selection, not the tracked state: the element is the freshest
      // answer either way.
      const at = composerRef.current?.selectionStart ?? null;
      const next = insertSkillHandle(draft, skill.name, at ?? draft.length);
      pendingCaret.current = next.caret;
      setCaret(next.caret);
      setMentionOpen(false);
      setMentionDismissed(next.draft);
      setSlashDismissed(next.draft);
      setDraft(next.draft);
    },
    [draft, pendingCaret, setCaret, setDraft, setMentionDismissed, setSlashDismissed],
  );
  /**
   * The skill button's way in: seed a `/` token at the caret and the menu
   * machinery (`resolveComposerMenu`) opens the slash menu over the input with
   * the full list — the same flow typing `/` has, minus the typing. An
   * Esc-dismissed query reopens; an active one is already open, so the click is
   * spent. Focus first: the menu's keyboard contract (↑/↓/Enter) lives on the
   * input.
   */
  const openSkillMenu = useCallback(() => {
    composerRef.current?.focus();
    // An Esc-dismissed query reopens (the menu's Escape records the dismissal
    // against the draft); an undismissed live one is already open, so the
    // click is spent. Both are decided by the token, not by the menu's
    // visibility — clear first, then look.
    setSlashDismissed(null);
    if (slash !== null) return;
    // seedSlashQuery normalizes word-end/word-internal carets (lead space) so
    // the seeded `/` is a real query token — the naive splice glued it onto
    // the preceding word and the menu never opened.
    const seed = seedSlashQuery(draft, composerRef.current?.selectionStart ?? draft.length);
    if (!seed) return;
    pendingCaret.current = seed.caret;
    setCaret(seed.caret);
    setDraft(seed.draft);
  }, [draft, slash, pendingCaret, setCaret, setDraft, setSlashDismissed]);
  /** The slash menu's one exit, mirroring `closeMention`: record the draft the
   *  dismissal landed on, so the same token does not immediately reopen it. */
  const closeSkillMenu = useCallback(() => {
    setSlashDismissed(draft);
  }, [draft, setSlashDismissed]);

  useEffect(() => {
    if (shouldDropPendingSend({ pendingSend, status, startedStatus: sendStartedStatus.current })) {
      sendStartedStatus.current = null;
      setPendingSend(false);
    }
  }, [pendingSend, status]);

  /**
   * The composer coming back — waved off OR answered — puts the caret where the
   * user's next keystroke should land. Guarded on the transition rather than the
   * state, so a page that simply has no question does not steal focus on mount.
   */
  const formWasOpen = useRef(false);
  useEffect(() => {
    if (formWasOpen.current && !takeover) composerRef.current?.focus();
    formWasOpen.current = takeover !== null;
  }, [takeover]);

  /**
   * The form takes real height out of the timeline's viewport (it is in the
   * layout, not floating over it), so the tail of the transcript has to be
   * re-anchored when it opens — otherwise the last thing the agent said before
   * handing over sits just above the fold. A hand-over is the one agent event
   * that earns a scroll, for the same reason a send does: it is now the user's
   * move, and the question is about what was just said.
   */
  const takeoverKey = takeover?.key ?? null;
  const scrollToBottomRef = useRef(scrollToBottom);
  scrollToBottomRef.current = scrollToBottom;
  useEffect(() => {
    if (takeoverKey) void scrollToBottomRef.current();
  }, [takeoverKey]);

  // The event stream is what lifts the stopping label: whatever terminal status
  // lands (cancelled normally, or succeeded/failed if the run beat the cancel to
  // the finish line) means the run is no longer live, and the composer goes back
  // to being a composer.
  // being a composer.
  useEffect(() => {
    if (shouldDropPendingStop({ pendingStop, status })) setPendingStop(false);
  }, [pendingStop, status]);

  const stop = useCallback(async () => {
    if (!sessionId || !ownerAttached || busy || pendingStop) return;
    const turnAtStop = conversationTurn.current;
    // The composer moved to another conversation meanwhile: its busy and
    // stopping state are not this cancel's (see `leaveConversation`).
    const left = () => turnAtStop !== conversationTurn.current;
    stopping.current = true;
    setBusy(true);
    try {
      const over = await workbenchSessions.cancelSession(sessionId);
      if (over) {
        // It had ended already, and the log's word for it may have been fenced:
        // show how, and invent no event id.
        settleSessionStatus(sessionId, over);
        return;
      }
      // 202: the runner has been ASKED. The terminal state still arrives through
      // the event stream, so the button says stopping until it does — silence
      // for tens of seconds is exactly what made stopping feel ignored.
      if (!left()) setPendingStop(true);
    } catch (err) {
      // Nothing was accepted, so the button springs back to a pressable STOP.
      toast.error(commandFailureText(err, t, 'workbench.chat.stopFailed'));
    } finally {
      if (!left()) {
        stopping.current = false;
        setBusy(false);
      }
    }
  }, [busy, ownerAttached, pendingStop, sessionId, t]);

  useDoubleEscapeStop({
    generating: live && !busy && !pendingStop && !!sessionId && ownerAttached && !covered,
    onStop: () => {
      void stop();
    },
  });

  /**
   * The one way a user message leaves this surface — typed into the composer or
   * clicked on an `ask_user` question card. Everything that makes a send a send
   * lives here: the optimistic STOP flip (the fold's status cannot move until
   * the runner's next claim scan), the busy guard against a double submit, and
   * the failure toast. Returns whether the message was accepted, so a caller
   * can decide what to restore.
   */
  const submit = useCallback(
    async (
      text: string,
      attachments: WorkbenchMaterial[],
      refs: readonly ElementRef[] = [],
      courses: readonly CourseRef[] = [],
      /** Set when the message is the answer to an `ask_user` question. */
      questionAnswer?: QuestionAnswer,
      /** Set when the message failed before: it is the same one. */
      command: MessageCommand = newMessageCommand(),
    ): Promise<{
      accepted: boolean;
      elementRefsAccepted: boolean;
      /** The question was answered elsewhere first: this answer was not sent. */
      closed?: true;
      /**
       * A hand-over started a new draft, or the composer moved to another
       * conversation, while this was on its way: leave what it shows alone.
       */
      superseded?: true;
    }> => {
      if (!canSend) {
        return { accepted: false, elementRefsAccepted: false };
      }
      if (busy) {
        return { accepted: false, elementRefsAccepted: false };
      }
      const draftAtSend = sendDraft.current;
      const superseded = () => draftAtSend !== sendDraft.current;
      removeSendingMaterials.current = () => materials.removeSent(attachments);
      setBusy(true);
      // Optimistic: flip the composer to STOP right now. The fold's status only
      // moves once the runner claims the requeued row (`session_resumed`) — up
      // to a claim-scan interval later — and waiting for that reads as a dead
      // send button. The effect above drops the flag the moment an
      // authoritative event moves the status; a failed POST clears it here.
      sendStartedStatus.current = status;
      setPendingSend(true);
      const answering = sessionId && waitingKey ? sessionScopedKey(sessionId, waitingKey) : null;
      answeredHere.current = answering;
      try {
        // No session yet: the first message is what creates one, and the
        // workspace navigates to it. Everything staged rides along — the draft
        // path posts an ordinary message, so refs and materials are not a
        // special case.
        const result = sessionId
          ? await deliver(
              sessionId,
              { command, text, materials: attachments, elementRefs: refs, courseRefs: courses },
              questionAnswer,
            )
          : await draftConversation!.start({
              command,
              text,
              materials: attachments,
              elementRefs: refs,
              courseRefs: courses,
              // The course the composer opened naming, while its mention is
              // still in this message.
              ...(seededCourse.current &&
              courses.some((course) => course.stageId === seededCourse.current?.stageId)
                ? { boundCourseId: seededCourse.current.stageId }
                : {}),
              onCreated: (createdId) => {
                if (!superseded()) createdHere.current = createdId;
              },
            });
        // An option picked again after it failed to go is not left to send twice.
        if (questionAnswer) composer.setUnsent(withoutPick(composer.fields.unsent, questionAnswer));
        // The busy and STOP state now belong to the new draft or the other
        // conversation (`releaseSend` reset them); the message itself went
        // where it went.
        if (superseded()) {
          return {
            accepted: result.accepted,
            elementRefsAccepted: false,
            superseded: true,
          };
        }
        if (!result.accepted) {
          sendStartedStatus.current = null;
          setPendingSend(false);
          return { accepted: false, elementRefsAccepted: false };
        }
        if ('settled' in result && result.settled) {
          sendStartedStatus.current = null;
          setPendingSend(false);
        }
        return {
          accepted: true,
          elementRefsAccepted: result.elementRefsAccepted,
        };
      } catch (err) {
        if (isQuestionClosed(err)) {
          setClosedQuestion(
            questionAnswer ? sessionScopedKey(sessionId, `e${questionAnswer.questionSeq}`) : null,
          );
          if (questionAnswer?.written) keepUnsent(questionAnswer.written);
          // The countdown answered for nobody: another tab's was first.
          else if (questionAnswer?.source !== 'auto_confirm') {
            toast.info(t('workbench.question.answeredElsewhere'));
          }
          if (!superseded()) {
            sendStartedStatus.current = null;
            setPendingSend(false);
          }
          return { accepted: false, elementRefsAccepted: false, closed: true };
        }
        answeredHere.current = null;
        // Said in the conversation it was for, whichever is on screen: `composer`
        // is the draft it was sent from, and shows it with a way to send it again.
        composer.setUnsent([
          ...withoutPick(composer.fields.unsent, questionAnswer),
          {
            command,
            sessionId: sessionId ?? null,
            text,
            materials: attachments,
            elementRefs: refs,
            courseRefs: courses,
            answer: questionAnswer,
            errorCode: commandFailureCode(err),
          },
        ]);
        if (superseded()) {
          return {
            accepted: false,
            elementRefsAccepted: false,
            superseded: true,
          };
        }
        // A session created for a message that did not go is not opened: the
        // draft stays this composer's conversation.
        createdHere.current = null;
        sendStartedStatus.current = null;
        setPendingSend(false);
        return { accepted: false, elementRefsAccepted: false };
      } finally {
        // A send the new draft started meanwhile owns `busy` now.
        if (!superseded()) {
          removeSendingMaterials.current = null;
          setBusy(false);
        }
      }
    },
    [
      busy,
      canSend,
      composer,
      draftConversation,
      keepUnsent,
      materials,
      seededCourse,
      sessionId,
      status,
      t,
      waitingKey,
    ],
  );

  /**
   * A question card's answer. The SAME send path as typing it out: the server
   * makes it an ordinary user message, and takes the first of several answers
   * (`question-answer.ts`).
   */
  const answerQuestion = useCallback(
    async (text: string, questionAnswer?: QuestionAnswer): Promise<boolean> => {
      const answer = text.trim();
      if (!answer) return false;
      return (await submit(answer, [], [], [], questionAnswer)).accepted;
    },
    [submit],
  );

  // Publish the one answer path for the preview's question form.
  useEffect(() => {
    useQuestionHost.getState().setAnswer(answerQuestion);
    return () => {
      if (useQuestionHost.getState().answer === answerQuestion) {
        useQuestionHost.getState().setAnswer(null);
      }
    };
  }, [answerQuestion]);

  /** A draft's first message is on screen at once (see `openingMessage`). */
  const showOpening = (
    message: Pick<UnsentMessage, 'text' | 'materials' | 'elementRefs' | 'courseRefs'>,
  ) => {
    if (sessionId || !draftConversation) return;
    setOpeningMessage({ key: `opening-${Date.now()}`, kind: 'user', ...bubbleOf(message) });
  };

  async function sendAgain(message: UnsentMessage) {
    const { text, materials: files, elementRefs: refs, courseRefs, answer } = message;
    if (!canSend || busy || !composer.fields.unsent.includes(message)) return;
    composer.setUnsent(composer.fields.unsent.filter((other) => other !== message));
    showOpening(message);
    // A command is for one target. If a later message started this conversation,
    // the one that was to start it is now an ordinary message to it.
    const command =
      message.sessionId === (sessionId ?? null) ? message.command : newMessageCommand();
    const result = await submit(text, [...files], refs, courseRefs, answer, command);
    if (!result.accepted && !result.superseded) setOpeningMessage(null);
  }

  async function send() {
    // What is in the box IS the message — skill handles included — with each
    // `@` mention written out in full; the references go beside it as before.
    const text = expandMentions(draft, inlineMentions.mentions);
    const hasWords = !!stripMentions(draft, inlineMentions.mentions);
    if (
      (!hasWords && materials.attachments.length === 0) ||
      busy ||
      speechActive ||
      !canSend ||
      awaitingMaterial ||
      // A click on the send button must respect an open menu exactly as Enter
      // does (onKeyDown returns early) — sending a half-typed `/query` is the
      // alternative.
      openMenu !== null
    ) {
      return;
    }
    // A failed upload, or one still on its way, holds the message: it would
    // leave without that file. Parsing or transcription can continue after sending.
    if (materials.sendBlock) return;
    const selectedMaterials = materials.materials;
    // Snapshot the staged element references: a reference is part of THIS
    // message, and the picker stays usable while the POST is in flight.
    const refsState = useElementRefsStore.getState();
    const selectedRefs =
      refsState.ownerSessionId === composerOwnerId ? refsState.refs : NO_ELEMENT_REFS;
    // Same snapshot rule for the named courses.
    const coursesState = useCourseRefsStore.getState();
    const selectedCourses =
      coursesState.ownerSessionId === composerOwnerId ? coursesState.refs : NO_COURSE_REFS;
    // The named courses go WITH this message: out of the composer now, so the
    // next message does not carry them and nothing is left behind as a pill.
    if (selectedCourses.length > 0) useCourseRefsStore.getState().clear();
    showOpening({
      text,
      materials: selectedMaterials,
      elementRefs: selectedRefs,
      courseRefs: selectedCourses,
    });
    // Clear first so Enter does not freeze the box on the in-flight POST.
    replaceDraft('');
    inlineMentions.reset();
    // Both dismissal memories go with the draft they named.
    setSlashDismissed(null);
    setMentionDismissed(null);
    setMentionOpen(false);
    // A message sent while a question waits answers it.
    const result = await submit(
      text,
      selectedMaterials,
      selectedRefs,
      selectedCourses,
      composerAnswerFor(pending, text),
    );
    // A hand-over started a new draft meanwhile and already cleared this one's
    // text, picks and references, or the composer moved to another
    // conversation: nothing it shows now is this send's to settle or restore.
    // A refused answer is back in the composer already (see `keepUnsent`).
    if (result.superseded || result.closed) return;
    // One that failed is in the transcript with all it carried (`sendAgain`).
    if (!result.accepted) setOpeningMessage(null);
    // removeSent matches the sent objects, so later picks stay.
    materials.removeSent(selectedMaterials);
    // Remove only this request's snapshot. Picks added while POST was pending
    // belong to the next message and must survive; an owner change meanwhile
    // also fences this completion from session B's draft. On the draft path the
    // owner key is the draft's, and the switch to the real session clears it
    // anyway — settling by the same key keeps the two paths one path.
    settleSentElementRefs({
      sessionId: composerOwnerId!,
      sent: selectedRefs,
      elementRefsAccepted: result.elementRefsAccepted || !result.accepted,
      warnUnsupported: () => toast.warning(t('workbench.chat.elementRefsNotAccepted')),
    });
  }

  // The transcript and the composer share ONE column class — see `chatColumn`.
  // The scroll viewport stays full pane width so the scrollbar sits on the
  // pane's edge, and the footer pads its right by the MEASURED scrollbar width
  // (`scrollbarWidth` above), so both copies of the column center inside boxes
  // of the same width: one shared class + one measured compensation, no pair of
  // numbers to keep equal by hand.
  const column = chatColumn(!effectivePanelOpen);

  return (
    <div
      data-testid="workbench-chat"
      data-panel-open={effectivePanelOpen ? 'true' : 'false'}
      className="wbchat flex h-full min-w-0 flex-1 flex-col bg-background"
      style={effectivePanelOpen && !hosted ? { minWidth: WORKBENCH_CHAT_MIN_PX } : undefined}
    >
      {/* Nothing the user has not read may sit under the composer: `composerLayout`
          is where that rule lives, and `data-composer` is it, visible. */}
      <div
        className="relative flex min-h-0 flex-1 flex-col"
        data-composer={layout.mode}
        data-testid="workbench-chat-column"
      >
        <div className="relative min-h-0 flex-1">
          {catchingUp && !retainedTranscript ? (
            <div
              className={cn('flex h-full items-center justify-center', layout.scrollPadding)}
              data-testid="workbench-replay-loading"
            >
              <Loader2
                className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none"
                aria-label={t('workbench.common.loading')}
              />
            </div>
          ) : (
            <div
              ref={viewportRef}
              data-testid="workbench-chat-scroll"
              aria-busy={catchingUp ? 'true' : undefined}
              inert={retainedTranscript ? true : undefined}
              // Full pane width — the scrollbar belongs on the pane's edge. The
              // column (gutter + measure) is on the content wrapper below, and
              // the footer mirrors it against the measured scrollbar width.
              className={cn(
                'h-full overflow-y-auto pt-3',
                layout.scrollPadding,
                retainedTranscript ? 'pointer-events-none select-none' : undefined,
              )}
            >
              <div
                ref={contentRef}
                className={cn(
                  'min-h-full',
                  column,
                  showEmptyState ? 'flex flex-col items-center justify-center' : undefined,
                )}
              >
                {shownChat.length > 0 ? (
                  <ChatTimeline
                    sessionId={retainedTranscript ? retainedTranscript.sessionId : sessionId}
                    chat={shownChat}
                    plan={displayedPlan}
                    turnActive={live}
                    onAnswer={answerQuestion}
                    dismissedQuestionKey={dismissedQuestionKey}
                    onReviveQuestion={(freeText) => {
                      setFreeTextQuestion(
                        freeText && dismissedQuestionKey
                          ? questionMark(dismissedQuestionKey)
                          : null,
                      );
                      setDismissedQuestionKey(null);
                    }}
                    takenOverQuestionKey={
                      takeoverKey ?? (previewHostsQuestion ? (pending?.key ?? null) : null)
                    }
                    questionPointer={previewHostsQuestion ? 'preview' : 'below'}
                    t={t}
                  />
                ) : showEmptyState ? (
                  <WorkbenchChatEmptyState t={t} />
                ) : null}
                {showQueued && !catchingUp ? <QueuedNotice t={t} /> : null}
              </div>
            </div>
          )}
          {retainedTranscript ? (
            <div
              className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center"
              data-testid="workbench-replay-loading"
            >
              <span className="inline-flex items-center rounded-full border border-border/60 bg-background/90 px-2 py-1 shadow-sm backdrop-blur-sm">
                <Loader2
                  className="size-3.5 animate-spin text-muted-foreground motion-reduce:animate-none"
                  aria-label={t('workbench.common.loading')}
                />
              </span>
            </div>
          ) : null}
          {!catchingUp && !isNearBottom ? (
            <button
              type="button"
              data-testid="workbench-scroll-bottom"
              onClick={() => void scrollToBottom()}
              // Inside the SCROLL REGION, so it clears the floating composer in one
              // layout and sits at the viewport's own edge in the other.
              className={cn(styles.scrollToBottom, layout.jumpButtonOffset)}
            >
              <ArrowDown size={12} />
              {t('workbench.chat.jumpToBottom')}
            </button>
          ) : null}
        </div>

        <footer
          data-testid="workbench-composer-footer"
          className={cn('inset-x-0 z-20', layout.footer)}
          // The transcript's copy of the column centers inside the scroll
          // viewport's content box, which is narrower than this footer by the
          // scrollbar. Reserve that MEASURED width here so both copies center
          // inside boxes of the same width — left edges equal at every pane
          // width, whatever the platform's scrollbar is (0 when overlay).
          style={scrollbarWidth ? { paddingRight: scrollbarWidth } : undefined}
        >
          <div className={styles.composer.seamFade} aria-hidden="true" />
          <div className={cn('pointer-events-auto relative', column)}>
            {composerNotice && !takeover ? <div className="mb-2">{composerNotice}</div> : null}
            {/* The agent's open question, IN PLACE OF the composer rather than
                stacked above it: there is nothing else to type while it waits,
                and one surface with one focus beats two that both look live. The
                transcript keeps its own row for the same question, and both read
                the same folded node. */}
            {takeover ? (
              <QuestionForm
                node={takeover}
                onAnswer={answerQuestion}
                startInFreeText={freeTextQuestion === questionMark(takeover.key)}
                onDismiss={() => setDismissedQuestionKey(takeover.key)}
                t={t}
              />
            ) : (
              <div
                className={styles.composer.inputBox}
                data-attach-dragging={drop.dragging ? 'true' : undefined}
                data-attach-variant="chat"
                {...drop.handlers}
              >
                {drop.dragging ? <ComposerDropLabel /> : null}
                {/* Everything attached to the next message, INSIDE the box it is
                    attached to so it can never overlap the transcript: the
                    files as cards (see `composer-attachments`), then the slide
                    elements it is about, in the pill vocabulary
                    (`composer-pill`).

                    A loaded skill is deliberately NOT here. Its `/handle` is
                    text the model reads, so it lives in the box as text — see
                    `lib/workbench/composer-skills`. */}
                <ComposerAttachments
                  key={`attachments:${composer.id}`}
                  variant="chat"
                  materials={materials}
                  hidden={mentionedMaterial}
                  dropping={drop.fileCount}
                  onFocusInput={() => composerRef.current?.focus()}
                />
                {elementRefs.length > 0 ? (
                  <ComposerPillRow
                    testId="workbench-composer-context"
                    className={styles.composer.context}
                  >
                    <ElementRefPills
                      inline
                      refs={elementRefs}
                      onRemove={useElementRefsStore.getState().removeRef}
                    />
                  </ComposerPillRow>
                ) : null}
                {openMenu === 'skill' && slash !== null ? (
                  <SkillSlashMenu
                    key={slash}
                    filter={slash}
                    title={t('workspace.composer.skillMenuTitle')}
                    // A completion, not a picker: the half-typed `/query` becomes
                    // the real handle and the caret lands after it.
                    onPick={loadSkill}
                    onDismiss={closeSkillMenu}
                  />
                ) : null}
                {mentionMenuOpen ? (
                  <CourseMentionMenu
                    id={mentionMenuId}
                    search={
                      mentionOpen ? { query: pickerQuery, onChange: setPickerQuery } : undefined
                    }
                    candidates={mentionCandidates}
                    onClose={closeMention}
                    onPick={pickMention}
                    materials={materialMentions}
                    onPickMaterial={pickMaterialMention}
                  />
                ) : null}
                <ComposerInput
                  key={`input:${composer.id}`}
                  inputRef={composerRef}
                  testId="workbench-chat-composer"
                  rows={2}
                  value={draft}
                  onCaretChange={reportCaret}
                  mentions={inlineMentions.mentions}
                  onMentionRestored={inlineMentions.revive}
                  onValueChange={(text) => {
                    setDraft(text);
                    inlineMentions.afterEdit(text);
                  }}
                  onPaste={(event) => {
                    if (!canSend || !materials.enabled || !event.clipboardData) return;
                    const files = composerFilesFromClipboard(event.clipboardData);
                    if (files.length === 0) return;
                    event.preventDefault();
                    materials.addFiles(files);
                  }}
                  onKeyDown={(e) => {
                    if (openMenu === 'skill') return; // the slash menu owns Enter while open
                    if (mentionMenuOpen) return; // …and so does the `@` course menu
                    if (!shouldSendComposerKey(composerKeyEventOf(e))) return;
                    e.preventDefault();
                    void send();
                  }}
                  disabled={!canSend}
                  ariaKeyShortcuts={COMPOSER_SEND_ARIA_KEYSHORTCUTS}
                  placeholder={t(
                    contextBlocked
                      ? 'workbench.chat.contextBlockedPlaceholder'
                      : shouldPromptForRefInstruction({
                            hasElementRefs: elementRefs.length > 0,
                            hasText: !!draft.trim(),
                          })
                        ? 'workbench.chat.refsNeedInstruction'
                        : queued
                          ? 'workbench.chat.queuedPlaceholder'
                          : live
                            ? 'workbench.chat.interruptPlaceholder'
                            : 'workbench.chat.continuePlaceholder',
                  )}
                  className={styles.composer.input}
                />
                <div className={styles.composer.actionsLeft}>
                  {/* Three glyphs, three attachments for a message: a file, a
                      classroom, a skill. The file opens its picker directly;
                      the classroom and skill both open the popovers their
                      keystrokes (`@` / `/`) open. */}
                  <AttachButton
                    testId="workbench-attach"
                    disabled={busy || !canSend}
                    label={t('workspace.composer.attach')}
                    onFiles={materials.addFiles}
                  />
                  {/* Shown exactly when the menu can open: classrooms to name,
                      or the knowledge base to pick from. */}
                  {(navigation?.courseOptions?.length ?? 0) > 0 || materials.enabled ? (
                    <AtSignButton
                      testId="workbench-mention-button"
                      disabled={busy || !canSend}
                      label={t(
                        materials.enabled
                          ? 'workspace.composer.mentionCourseOrMaterial'
                          : 'workspace.composer.mentionCourse',
                      )}
                      onClick={openMention}
                    />
                  ) : null}
                  <SkillButton
                    testId="workbench-skill-button"
                    disabled={busy || !canSend}
                    label={t('workspace.composer.loadSkill')}
                    onClick={openSkillMenu}
                  />
                </div>
                <div className={styles.composer.actionsRow}>
                  {/* Reset the recorder across conversation switches and hand-overs
                      so an in-flight dictation never lands in a different chat. */}
                  <VoiceButton
                    key={`${composer.id}:${newConversation}:${handOverKey ?? ''}`}
                    testId="workbench-voice-button"
                    disabled={busy || !canSend}
                    onActiveChange={setSpeechActive}
                    onTranscription={handleTranscription}
                  />
                  {live ? (
                    // One button, two faces: pressing it swaps the square for a
                    // spinner in place, so the stop lands on the control the
                    // cursor is already on instead of moving under it.
                    <button
                      type="button"
                      data-testid="workbench-stop"
                      data-stopping={pendingStop ? 'true' : undefined}
                      onClick={() => void stop()}
                      disabled={busy || pendingStop || !ownerAttached}
                      aria-busy={pendingStop}
                      title={t(
                        pendingStop
                          ? 'workbench.chat.stopping'
                          : queued
                            ? 'workbench.chat.cancelQueued'
                            : 'workbench.chat.stop',
                      )}
                      aria-label={t(
                        pendingStop
                          ? 'workbench.chat.stoppingAria'
                          : queued
                            ? 'workbench.chat.cancelQueued'
                            : 'workbench.chat.stop',
                      )}
                      className={styles.composer.stopAction}
                    >
                      {pendingStop ? (
                        <Loader2 size={12} className="animate-spin motion-reduce:animate-none" />
                      ) : (
                        <Square size={12} fill="currentColor" />
                      )}
                    </button>
                  ) : (
                    // The send button, plain: the credit/wallet hover card is a
                    // live-only affordance and is dropped in this port.
                    <button
                      type="button"
                      data-testid="workbench-send"
                      // Exempt from the popovers' outside-press close: a
                      // pointerdown here must NOT dismiss an open menu before
                      // the click, or the click would send a half-typed
                      // `/query` that Enter correctly refuses. `send()`'s
                      // openMenu guard needs the menu still open to match.
                      data-mention-keep-open=""
                      onClick={() => void send()}
                      disabled={
                        busy ||
                        speechActive ||
                        (!stripMentions(draft, inlineMentions.mentions) &&
                          materials.attachments.length === 0) ||
                        !canSend ||
                        awaitingMaterial
                      }
                      aria-disabled={attachmentBlockReason ? true : undefined}
                      title={attachmentBlockReason ?? sendLabel}
                      aria-label={
                        attachmentBlockReason ? `${sendLabel}. ${attachmentBlockReason}` : sendLabel
                      }
                      aria-keyshortcuts={COMPOSER_SEND_ARIA_KEYSHORTCUTS}
                      className={styles.composer.sendAction}
                    >
                      <Send size={13} />
                    </button>
                  )}
                </div>
              </div>
            )}
            {/* No permanent strip under the box any more. The classrooms this
                conversation is involved with used to sit here on their own line,
                where they wrapped against the pane's bottom edge and read as a
                second, quieter attachment row. Both of its jobs moved into the
                `@` control beside `+`: the count onto its badge, the list into the
                menu's pinned section, where opening one is still one click and
                still names nothing. */}
          </div>
        </footer>
      </div>
    </div>
  );
}

/**
 * The request is waiting for a free runner: nothing has started yet. Said once,
 * in the system notice's quiet register, under the request it is about; it goes
 * the moment the runner claims the run.
 */
function QueuedNotice({ t }: { readonly t: (key: string) => string }) {
  return (
    <div
      className={cn(styles.systemNotice.row, 'mt-2')}
      data-tone="info"
      role="status"
      data-testid="workbench-queued-notice"
    >
      <span className={styles.systemNotice.icon} data-tone="info" aria-hidden="true">
        <Clock3 size={13} />
      </span>
      <div className={styles.systemNotice.body}>
        <span className={styles.systemNotice.text} data-tone="info">
          {t('workbench.chat.queued')}
        </span>
      </div>
    </div>
  );
}
