'use client';

/**
 * Chat timeline — the folded chat as render rows.
 *
 * One grouping rule, computed on render (no grouping state is stored, so a
 * replayed log groups identically to a live one): everything the agent did
 * between two things that mean something on their own (thinking, tools, the
 * pre-token wait) is one row. Prose ends the row; so do a question, a notice, a
 * course card, a stop or the user speaking, none of which is ever folded away.
 * Consecutive identical system notices collapse too, into one row with a count.
 *
 * Single-agent layout, after the PR5 supervision-layer removal: the
 * assistant's prose floats (no container), actions (tool cards, thinking
 * bars) are boxed, the user is a solid right-side bubble, and system markers
 * are a small icon with one muted line (a tinted notice card when they carry a
 * failure). There are deliberately no skill announcements and no
 * constraint-violation chips — the agent says what it picked in prose, and
 * machine-check results stay in tool results for the agent.
 *
 * The one row that is not a record of something that happened is the `ask_user`
 * question card: it is a hand-over, so it gets its own line and the host's send
 * path (`onAnswer`).
 */
import { useMemo, useState, type ReactNode } from 'react';
import { Archive, ChevronDown, ChevronRight, CircleSlash2 } from 'lucide-react';
import { courseCardExclusions } from '@/lib/workbench/course-link';
import type { ChatNode, PlannedPage } from '@/lib/workbench/session-store';
import { useWorkbenchShellExtensions } from '@/lib/workbench/shell-extensions';
import { defaultWorkbenchTranslator, type WorkbenchTranslator } from '@/lib/i18n/workbench';
import { wbStyles as styles } from './chat-styles';
import { ActionCluster } from './action-cluster';
import { SessionCourseLink } from './course-link';
import { QuestionCard, type QuestionPointer } from './question-card';
import { SystemNode } from './system-node';
import { isSameNotice, presentSystemNotice, repeatLabel, repeatTitle } from './system-notice';
import { TextBlock } from './text-block';
import { UserBubble } from './user-bubble';
import { isHiddenWorkbenchTool } from './tool-presentation';
import type { QuestionAnswerHandler } from '@/lib/workbench/question-answer';

interface ChatRow {
  key: string;
  node?: ChatNode;
  group?: ChatNode[];
  /**
   * How many identical consecutive system notices this row stands for (1 for
   * every other row). Computed here rather than folded: the timeline data keeps
   * every marker, so a replay re-derives the same count instead of inheriting a
   * collapsed history.
   */
  repeat?: number;
}

function isActionBar(node: ChatNode): boolean {
  return node.kind === 'tool' || node.kind === 'thinking' || node.kind === 'waiting';
}

export function groupChat(chat: ChatNode[]): ChatRow[] {
  const rows: ChatRow[] = [];
  let run: ChatNode[] = [];
  const flush = () => {
    if (run.length === 0) return;
    if (run.length === 1) rows.push({ key: run[0].key, node: run[0] });
    else rows.push({ key: `g-${run[0].key}`, group: run });
    run = [];
  };
  for (const node of chat) {
    if (node.kind === 'tool' && isHiddenWorkbenchTool(node.toolName)) continue;
    if (isActionBar(node)) {
      run.push(node);
      continue;
    }
    flush();
    // A retry loop appends one failure marker per attempt, so five attempts
    // against the same broken provider used to print five byte-identical rows.
    // Same notice, back to back → one row carrying the count (see
    // `isSameNotice`: a different cause is different news and keeps its row).
    const prev = rows.at(-1);
    if (prev?.node && isSameNotice(prev.node, node)) {
      prev.repeat = (prev.repeat ?? 1) + 1;
      continue;
    }
    rows.push({ key: node.key, node });
  }
  flush();
  return rows;
}

/**
 * Hidden tools leave thinking bars adjacent. Each tool-call turn also mints
 * its own bar. Collapse a run of thinking into one: keep the latest text,
 * span startedAt..endedAt so the duration is the whole stretch.
 *
 * One hard bound from the timing contract: a bar whose duration is already
 * frozen (ended, not streaming) must never be merged with a still-streaming
 * one — the merged bar would inherit the frozen number and then KEEP GROWING
 * when the streaming side settles, i.e. a finished bar's duration changing
 * after the fact. Streaming merges with streaming, frozen with frozen.
 */
export function collapseAdjacentThinking(nodes: ChatNode[]): ChatNode[] {
  const out: ChatNode[] = [];
  for (const node of nodes) {
    const prev = out.at(-1);
    if (
      node.kind === 'thinking' &&
      prev?.kind === 'thinking' &&
      Boolean(node.streaming) === Boolean(prev.streaming)
    ) {
      out[out.length - 1] = {
        ...node,
        key: prev.key,
        startedAt: prev.startedAt ?? node.startedAt,
        endedAt: node.endedAt ?? prev.endedAt,
        streaming: node.streaming || prev.streaming,
      };
      continue;
    }
    out.push(node);
  }
  return out;
}

export function rowsForRender(chat: ChatNode[]): ChatRow[] {
  const rows: ChatRow[] = [];
  for (const row of groupChat(chat)) {
    if (row.node && !isActionBar(row.node)) {
      rows.push(row);
      continue;
    }
    const group = collapseAdjacentThinking(row.group ?? [row.node!]);
    // One key for the row however many bars it comes to hold, so it stays one row
    // as a run streams in.
    const key = `a-${group[0].key}`;
    rows.push(group.length === 1 ? { key, node: group[0] } : { key, group });
  }
  return rows;
}

/** Send an answer to an `ask_user` question as a user message. */
export type ChatAnswerHandler = QuestionAnswerHandler;

/**
 * The cancel caption. Centered and faint — the run stopped because the user
 * said so, so it is a receipt, not a warning: an icon, one clause, and a count
 * if a stop was repeated back to back.
 */
function RunBoundary({
  node,
  repeat,
  t,
}: {
  node: ChatNode;
  repeat: number;
  t: WorkbenchTranslator;
}) {
  const notice = presentSystemNotice(node, t);
  return (
    <div className={styles.boundary.row} data-testid="workbench-run-boundary">
      <span className={styles.boundary.inner}>
        <span className={styles.boundary.icon} aria-hidden="true">
          <CircleSlash2 size={11} />
        </span>
        <span>{notice.summary}</span>
        {repeat > 1 ? (
          <span
            className={styles.boundary.count}
            title={repeatTitle(repeat, t)}
            aria-label={repeatTitle(repeat, t)}
          >
            {repeatLabel(repeat)}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/**
 * The compaction divider: everything above this row the agent now knows only
 * through the summary behind it. A centered caption like the cancel boundary's
 * (a fact, not a warning), with a chevron because — unlike a boundary — there
 * is something to open: the summary itself, as prose. Open state is render
 * state only; the transcript records the fact, not the reader's curiosity.
 */
function CompactionDivider({ node, t }: { node: ChatNode; t: WorkbenchTranslator }) {
  const [open, setOpen] = useState(false);
  const caption = node.copyKey ? t(node.copyKey) : node.text;
  const {
    compactionMessagesBefore: messagesBefore,
    compactionMessagesAfter: messagesAfter,
    compactionTokensBefore: tokensBefore,
    compactionTokensAfter: tokensAfter,
  } = node;
  // Only rendered once opened (never server-side), so the browser's own
  // grouping cannot cause a hydration mismatch.
  const meta =
    messagesBefore !== undefined &&
    messagesAfter !== undefined &&
    tokensBefore !== undefined &&
    tokensAfter !== undefined
      ? t('workbench.system.contextCompactedMeta', {
          messagesBefore,
          messagesAfter,
          tokensBefore: tokensBefore.toLocaleString(),
          tokensAfter: tokensAfter.toLocaleString(),
        })
      : '';
  return (
    <div className={styles.compaction.row} data-testid="workbench-compaction-divider">
      <button
        type="button"
        className={styles.compaction.toggle}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.compaction.icon} aria-hidden="true">
          <Archive size={11} />
        </span>
        <span>{caption}</span>
        <span className={styles.compaction.car} aria-hidden="true">
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </span>
      </button>
      {open ? (
        <div className={styles.compaction.body}>
          {meta ? <p className={styles.compaction.meta}>{meta}</p> : null}
          <p className={styles.compaction.summary}>{node.compactionSummary}</p>
        </div>
      ) : null}
    </div>
  );
}

function ChatNodeView({
  node,
  plan,
  onAnswer,
  onRevive,
  collapsedQuestion = false,
  questionPointer = 'below',
  repeat = 1,
  excludeCourseCards,
  actions,
  t,
}: {
  node: ChatNode;
  /** The host's `messageActions`, under the text. */
  actions?: ReactNode;
  /** Courses that get no card under this text (`courseCardExclusions`). */
  excludeCourseCards?: ReadonlySet<string>;
  plan: PlannedPage[];
  onAnswer?: ChatAnswerHandler;
  onRevive?: (freeText?: boolean) => void;
  collapsedQuestion?: boolean;
  questionPointer?: QuestionPointer;
  repeat?: number;
  t: WorkbenchTranslator;
}) {
  switch (node.kind) {
    case 'user':
      return (
        <UserBubble
          text={node.text}
          materials={node.materials}
          elementRefs={node.elementRefs}
          courseRefs={node.courseRefs}
          t={t}
        />
      );
    case 'system':
      return <SystemNode node={node} repeat={repeat} t={t} />;
    case 'question':
      // The agent is waiting on the user. Its own row, never inside an action
      // cluster: a question is not something the agent DID, it is a hand-over.
      return (
        <QuestionCard
          node={node}
          onAnswer={onAnswer}
          onRevive={onRevive}
          collapsed={collapsedQuestion}
          pointer={questionPointer}
          t={t}
        />
      );
    case 'boundary':
      return <RunBoundary node={node} repeat={repeat} t={t} />;
    case 'compaction':
      return <CompactionDivider node={node} t={t} />;
    case 'course':
      // The tail of one exchange (question → answer): the classrooms it
      // produced or was pointed at, one card each, the rest behind a `+N`. The
      // row carries that answer's own ordered set; an empty one is the legacy
      // unbound row and SessionCourseLink falls back to the session's own stage.
      return <SessionCourseLink stageIds={node.stageIds} />;
    default:
      // The agent's own words are a text stream, with no container at all.
      // Tool cards keep their frame precisely because they are NOT speech —
      // they are operations — and the distinction is carried by the strongest
      // visual difference the rail has: prose floats, actions are boxed.
      // Streaming is quiet: no caret anywhere (PR walkthrough).
      return (
        <div className="text-[var(--wb-text)]">
          <TextBlock
            text={node.text}
            streaming={node.streaming}
            excludeCourseCards={excludeCourseCards}
          />
          {actions}
        </div>
      );
  }
}

/** The last text of each reply, once the agent has ended it. */
export function finishedReplies(
  chat: readonly ChatNode[],
  turnActive: boolean,
): ReadonlySet<ChatNode> {
  const ends = new Set<ChatNode>();
  let open = !turnActive;
  for (let i = chat.length - 1; i >= 0; i--) {
    const node = chat[i];
    if (node.kind === 'user') open = true;
    else if (open && node.kind === 'assistant' && node.messageId) {
      ends.add(node);
      open = false;
    }
  }
  return ends;
}

export function ChatTimeline({
  sessionId,
  chat,
  plan,
  onAnswer,
  dismissedQuestionKey,
  onReviveQuestion,
  takenOverQuestionKey,
  questionPointer = 'below',
  turnActive = false,
  t = defaultWorkbenchTranslator,
}: {
  /** The conversation that owns the displayed rows and their message actions. */
  sessionId?: string | null;
  chat: ChatNode[];
  plan: PlannedPage[];
  /**
   * The host's send path, handed to question cards so a clicked option travels
   * the SAME route as a typed message (optimistic STOP state included) instead
   * of a private POST beside it.
   */
  onAnswer?: ChatAnswerHandler;
  /**
   * The question whose composer form the user waved off, if any. That card — and
   * only that card — grows the way back to the form; every other question row is
   * unaware the form exists.
   */
  dismissedQuestionKey?: string | null;
  /** Bring a dismissed question's form back; `freeText` opens it on its text row. */
  onReviveQuestion?: (freeText?: boolean) => void;
  /**
   * The question whose form currently owns the composer. That row collapses to a
   * one-line pointer at the form, so the question and its options are on the
   * screen exactly once (see `question-card.tsx`).
   */
  takenOverQuestionKey?: string | null;
  /** Where the form that took the question over sits. */
  questionPointer?: QuestionPointer;
  /** The agent is still working, between events or not. */
  turnActive?: boolean;
  t?: WorkbenchTranslator;
}) {
  const rows = rowsForRender(chat);
  const exclusions = useMemo(() => courseCardExclusions(chat), [chat]);
  const { messageActions } = useWorkbenchShellExtensions();
  const replyEnds = useMemo(() => finishedReplies(chat, turnActive), [chat, turnActive]);
  // The row the live turn is still on. A compaction divider is a fact about the
  // conversation, not a step of the turn, and it lands before any model call —
  // including one that follows a tool stretch, when the waiting dots are not
  // reopened — so a trailing divider must not settle the stretch above it.
  const liveIndex = rows.findLastIndex((row) => row.node?.kind !== 'compaction');
  return (
    // Event IDs repeat across sessions. Keep stateful Markdown blocks with their transcript.
    <div key={sessionId} className={styles.timeline.root}>
      {rows.map((row, index) =>
        row.group || isActionBar(row.node!) ? (
          <ActionCluster
            key={row.key}
            nodes={row.group ?? [row.node!]}
            plan={plan}
            ongoing={turnActive && index === liveIndex}
            t={t}
          />
        ) : (
          <ChatNodeView
            key={row.key}
            node={row.node!}
            plan={plan}
            repeat={row.repeat}
            excludeCourseCards={exclusions.get(row.node!.key)}
            actions={
              sessionId && replyEnds.has(row.node!)
                ? messageActions?.(sessionId, {
                    id: row.node!.messageId!,
                    text: row.node!.text,
                  })
                : undefined
            }
            t={t}
            onAnswer={onAnswer}
            collapsedQuestion={
              Boolean(takenOverQuestionKey) && row.node!.key === takenOverQuestionKey
            }
            questionPointer={questionPointer}
            onRevive={
              row.node!.key === dismissedQuestionKey && onReviveQuestion
                ? onReviveQuestion
                : undefined
            }
          />
        ),
      )}
    </div>
  );
}
