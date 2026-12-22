import 'server-only';
import type { PersistedAgentSessionEvent } from '@openmaic/storage';
import type { AgentRole } from '@/lib/pbl/v3/domain/project/project-schema';
import type {
  LearningConversationEntry,
  LearningRunFailure,
  LearningBoardDisplay,
  ReplyDisplayCursor,
} from '@/lib/pbl/v3/conversation';
import {
  continuationOffset,
  deduplicateHandoffs,
  joinConversationFragments,
  visibleThroughCursor,
  withBoardCallOrder,
} from '@/lib/pbl/v3/conversation';
import {
  LEARNER_HANDOFF_EVENT,
  RETAINED_REVIEW,
  REVIEW_SOURCE_AT,
  reviewQuestions,
} from './review-question';
import { CONVERSATION_BYTES } from './conversation-history';
import {
  executionFailureCode,
  AGENT_EXECUTION_IDLE_TIMEOUT,
  MODEL_REQUEST_IDLE_TIMEOUT,
} from '@/lib/agent/runtime/request-failure';
import { SESSION_INTERRUPT_REASONS } from '@/lib/agent-runtime/lifecycle';

/** Never send provider diagnostics, addresses or credentials to a learner. */
export function learningRunFailure(error: unknown): LearningRunFailure {
  const message = typeof error === 'string' ? error : '';
  if (message.includes('PBL_CONTEXT_ACTIVE_TURN_CAPACITY:')) return 'contextTurnCapacity';
  if (message.includes('PBL_CONTEXT_CAPACITY:')) return 'contextCapacity';
  if (message.includes('PBL_CONTEXT_COMPACTION_FAILED:')) return 'contextPreparation';
  if (
    [MODEL_REQUEST_IDLE_TIMEOUT, AGENT_EXECUTION_IDLE_TIMEOUT].includes(
      executionFailureCode(message) ?? '',
    )
  )
    return 'timeout';
  // Only a turn that showed the learner nothing; one that spoke but was not recorded is
  // reported as unfinished, since its reply is on screen.
  if (message.startsWith('Teaching turn ended without a reply')) return 'incomplete';
  return /\b(401|403)\b|unauthori[sz]ed|authentication|api.?key/i.test(message)
    ? 'authentication'
    : /timed?\s*out|timeout|deadline/i.test(message)
      ? 'timeout'
      : 'unavailable';
}

type Part = LearningConversationEntry['parts'][number];
type ToolPart = Extract<Part, { kind: 'tool' }>;
const visibleTools = {
  read_file: 'read',
  write_file: 'write',
  run_build: 'build',
  collect_build: 'collect',
  request_skill_review: 'review',
  complete_stage: 'complete',
  list_files: 'list',
  manage_file: 'manage',
  read_next_skill: 'skill',
} as const;
const boardOps: Record<string, LearningBoardDisplay['op']> = {
  wb_draw_text: 'text',
  wb_draw_table: 'table',
  wb_draw_code: 'code',
  wb_draw_shape: 'shape',
  wb_draw_line: 'line',
  wb_draw_latex: 'latex',
  wb_draw_chart: 'chart',
  wb_edit_code: 'edit',
  wb_delete: 'delete',
  wb_clear: 'clear',
  wb_read: 'read',
  wb_open: 'open',
  wb_close: 'close',
  point_at_code: 'point',
  point_at_preview: 'point',
};
function boardDisplay(
  name: string,
  args: unknown,
  result?: unknown,
  failed = false,
): LearningBoardDisplay {
  const input = record(args);
  const details = record(record(result).details);
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const label =
    name === 'wb_draw_text'
      ? text(input.content)
      : name === 'wb_draw_table' && Array.isArray(input.data) && Array.isArray(input.data[0])
        ? input.data[0].map(text).join(' / ')
        : name === 'wb_draw_code'
          ? text(input.fileName) || text(input.code).split('\n')[0]
          : name === 'point_at_code'
            ? `${text(input.path)}:${input.startLine}`
            : name === 'point_at_preview'
              ? text(input.selector) || text(input.label)
              : '';
  const seq = Object.hasOwn(details, 'committedSeq') ? details.committedSeq : details.lastSeq;
  const ids = Array.isArray(details.elements)
    ? details.elements.flatMap((element) => {
        const id = record(element).id;
        return typeof id === 'string' ? [id] : [];
      })
    : [];
  return {
    ...(name.startsWith('wb_draw_') && ids.length ? { ids } : {}),
    ...(name === 'wb_delete' && !failed && text(input.elementId)
      ? { removes: [text(input.elementId)] }
      : {}),
    ...(name === 'point_at_code' && typeof input.startLine === 'number' && text(input.path)
      ? {
          target: {
            path: text(input.path),
            line: input.startLine,
            ...(typeof input.endLine === 'number' ? { end: input.endLine } : {}),
            pointer: input.pointer === 'laser' ? ('laser' as const) : ('spotlight' as const),
          },
        }
      : {}),
    ...(name === 'point_at_preview' && (text(input.selector) || text(input.label))
      ? {
          target: {
            ...(text(input.selector)
              ? { selector: text(input.selector) }
              : { label: text(input.label) }),
            pointer: input.pointer === 'laser' ? ('laser' as const) : ('spotlight' as const),
          },
        }
      : {}),
    op: boardOps[name],
    label: name === 'wb_draw_text' ? Array.from(label).slice(0, 24).join('') : label,
    seq: !failed && details.ok !== false && typeof seq === 'number' ? seq : null,
  };
}
const runEvents = new Set([
  'session_start',
  'session_resumed',
  'session_end',
  'session_interrupted',
  'thinking_end',
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  LEARNER_HANDOFF_EVENT,
]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function sourceReplyId(value: unknown, inputId: number | undefined, through: number) {
  if (typeof value !== 'string' || !/^turn-[1-9]\d*$/.test(value) || inputId === undefined) return;
  const seq = Number(value.slice(5));
  if (seq >= inputId && seq <= through) return value;
}

export function mentorQuizClosing(
  quizId: string,
  at: number,
  text: string,
): LearningConversationEntry {
  const id = `quiz-${quizId}`;
  return {
    id,
    at,
    quizClosingId: quizId,
    speaker: 'mentor',
    status: 'succeeded',
    parts: [{ kind: 'text', id, text }],
  };
}

/** Fold durable Pi snapshots in content order, sharing the host's presentation components. */
export function projectConversation(
  events: PersistedAgentSessionEvent[],
  role: AgentRole,
  running: boolean,
  terminalStatus?: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'missing',
  history = false,
): LearningConversationEntry[] {
  const entries: LearningConversationEntry[] = [];
  let assistant: LearningConversationEntry | undefined;
  let attempt: number | undefined;
  let messageId: number | undefined;
  let inputId: number | undefined;
  let openingInput: number | undefined;
  let retryCommandId: string | undefined;
  let continuation: string | undefined;
  let awaitingContinuation = false;
  let sourceReply: string | undefined;
  let pausedByLearner = false;
  let displayCursor: ReplyDisplayCursor | undefined;
  let turnSeq: number | undefined;
  const blocks = new Map<number, Extract<Part, { kind: 'text' | 'thinking' }>>();
  const tools = new Map<string, ToolPart>();
  const supersededCursors = new Map<number, ReplyDisplayCursor>();
  const visiblePartIds = new Map<number, Set<string>>();
  const questions = reviewQuestions(events);
  const settleThinking = (ts: number) => {
    for (const part of blocks.values())
      if (part.kind === 'thinking') {
        part.streaming = false;
        part.endedAt ??= ts;
      }
  };
  const settle = (ts: number) => {
    settleThinking(ts);
    for (const part of blocks.values()) part.streaming = false;
    for (const tool of tools.values())
      if (tool.status === 'running') {
        tool.status = 'interrupted';
        tool.endedAt ??= ts;
      }
    blocks.clear();
    tools.clear();
    messageId = undefined;
  };
  const getAssistant = (event: Pick<PersistedAgentSessionEvent, 'id' | 'ts'>) => {
    if (!assistant) {
      assistant = {
        id: continuation ?? sourceReply ?? `turn-${event.id}`,
        at: event.ts,
        inputId,
        ...(openingInput !== undefined && inputId === openingInput && { stageOpening: true }),
        ...(retryCommandId && { retryCommandId }),
        ...(continuation && { continuationStart: 0 }),
        ...(pausedByLearner && { pausedByLearner: true }),
        ...(displayCursor && { displayCursor }),
        speaker: role,
        status: 'running',
        parts: [],
      };
      entries.push(assistant);
    }
    return assistant;
  };
  const appendQuestion = (event: PersistedAgentSessionEvent) => {
    const receipt = questions.get(event.id);
    if (!receipt) return;
    const question = receipt.text;
    if (
      receipt.spokenAt !== undefined ||
      receipt.canonical ||
      !getAssistant(event).parts.some(
        (part) => part.kind === 'text' && part.text.includes(question),
      )
    )
      getAssistant(event).parts.push({
        kind: 'text',
        id:
          typeof record(event.data).toolCallId === 'string'
            ? `question-${event.attempt}-${record(event.data).toolCallId}`
            : `question-${event.id}`,
        text: question,
        ...(receipt.canonical ? { canonical: true } : {}),
        ...(receipt.spokenAt !== undefined ? { spokenAt: receipt.spokenAt } : {}),
      });
  };
  for (const event of events) {
    const data = record(event.data);
    if (
      typeof data.pblInputId === 'number' &&
      Number.isSafeInteger(data.pblInputId) &&
      data.pblInputId > 0
    )
      inputId = data.pblInputId;
    if (inputId !== undefined && data.pblSupersededCursor) {
      supersededCursors.set(inputId, data.pblSupersededCursor as ReplyDisplayCursor);
      if (Array.isArray(data.pblVisibleParts))
        visiblePartIds.set(inputId, new Set(data.pblVisibleParts));
    }
    if (
      typeof data.pblHiddenFrom === 'number' &&
      event.id >= data.pblHiddenFrom &&
      runEvents.has(event.type)
    )
      continue;
    // History pages can start on either side of the control event. The query supplies
    // only the surrounding retry from this input; earlier worker attempts keep their IDs.
    sourceReply = sourceReplyId(data.pblSourceReply, inputId, event.id);
    const receipt = record(data.pblContinuation);
    const resumed = sourceReplyId(receipt.replyId, inputId, event.id);
    if (resumed && typeof receipt.commandId === 'string' && receipt.commandId) {
      continuation = resumed;
      retryCommandId = receipt.commandId;
      displayCursor = (receipt.displayCursor as ReplyDisplayCursor | null) ?? undefined;
    }
    if (typeof data.pblPausedTurn === 'number') {
      pausedByLearner = true;
      displayCursor = (data.pblDisplayCursor as ReplyDisplayCursor | null) ?? undefined;
    }
    if (
      event.type === 'pbl_quiz_passed' &&
      typeof data.text === 'string' &&
      typeof data.quizId === 'string'
    ) {
      entries.push(mentorQuizClosing(data.quizId, event.ts, data.text));
      continue;
    }
    if (event.type === 'pbl_stage_entered') {
      settle(event.ts);
      assistant = undefined;
      attempt = undefined;
      inputId = undefined;
      retryCommandId = undefined;
      continuation = undefined;
      awaitingContinuation = false;
      pausedByLearner = false;
      displayCursor = undefined;
      turnSeq = undefined;
      entries.push({
        id: `stage-${event.id}`,
        at: event.ts,
        speaker: role,
        parts: [],
        boundary: event.data as LearningConversationEntry['boundary'],
      });
      continue;
    }
    if (event.type === 'pbl_turn_paused') {
      if (
        (data.inputSeq === inputId && data.turnSeq === turnSeq && inputId !== undefined) ||
        typeof data.pblPausedTurn === 'number'
      ) {
        pausedByLearner = true;
        displayCursor = (data.pblDisplayCursor ?? data.displayCursor ?? undefined) as
          | ReplyDisplayCursor
          | undefined;
        const stopped =
          assistant ??
          entries.findLast(
            (entry) => entry.speaker === role && entry.inputId === inputId && !entry.boundary,
          );
        if (stopped) {
          stopped.pausedByLearner = true;
          stopped.displayCursor = displayCursor;
        }
      }
      continue;
    }
    if (event.type === 'pbl_turn_retried') {
      turnSeq = event.id;
      retryCommandId =
        typeof data.pblRetryCommandId === 'string' ? data.pblRetryCommandId : undefined;
      continuation =
        retryCommandId && data.pblContinueInputId === inputId
          ? sourceReplyId(data.pblContinueReplyId, inputId, event.id)
          : undefined;
      awaitingContinuation = !!continuation;
      pausedByLearner = false;
      displayCursor = continuation
        ? ((data.displayCursor ?? receipt.displayCursor ?? undefined) as
            | ReplyDisplayCursor
            | undefined)
        : undefined;
      if (!retryCommandId) continue;
      // Requeue can reset the worker's attempt counter. The durable control event
      // separates the replies even if the prior worker left no session_end frame.
      settle(event.ts);
      if (assistant?.status === 'running')
        assistant.status = data.previousStatus === 'cancelled' ? 'cancelled' : 'failed';
      assistant = undefined;
      attempt = undefined;
      continue;
    }
    if (event.type === 'user_message') {
      inputId = event.id;
      openingInput = data.pblOpening === true ? event.id : undefined;
      turnSeq = event.id;
      continuation = undefined;
      awaitingContinuation = false;
      pausedByLearner = false;
      displayCursor = undefined;
      retryCommandId =
        typeof data.pblRetryCommandId === 'string' ? data.pblRetryCommandId : undefined;
      settle(event.ts);
      if (assistant?.status === 'running') assistant.status = 'succeeded';
      assistant = undefined;
      attempt = undefined;
      if (!data.pblOpening && !data.pblRepairEvaluationId && typeof data.text === 'string')
        entries.push({
          id: `user-${event.id}`,
          inputId: event.id,
          commandId: typeof data.pblCommandId === 'string' ? data.pblCommandId : undefined,
          at: event.ts,
          speaker: 'user',
          parts: [{ kind: 'text', id: `${event.id}`, text: data.text }],
        });
      const reply = getAssistant(event);
      if (data.pblContentOmitted) reply.omitted = true;
      continue;
    }
    // Control-plane messages have attempt 0 (or the previous generation for
    // automatic openings). Their waiting turn belongs to the NEXT worker run.
    // Only run events can establish or interrupt an execution attempt.
    if (!runEvents.has(event.type)) continue;
    awaitingContinuation = false;
    if (attempt !== undefined && event.attempt !== attempt) {
      settle(event.ts);
      if (assistant?.status === 'running') assistant.status = 'interrupted';
      assistant = undefined;
    }
    attempt = event.attempt;
    if (data.pblContentOmitted) getAssistant(event).omitted = true;
    if (event.type === LEARNER_HANDOFF_EVENT) {
      appendQuestion(event);
      continue;
    }
    if (event.type === 'session_start' || event.type === 'session_resumed') {
      getAssistant(event);
      continue;
    }
    if (event.type === 'session_end' || event.type === 'session_interrupted') {
      // A clean step-boundary handoff is not a failure: the previous step
      // finished normally and another instance will continue. Keep the current
      // assistant entry open so the continuation lands in the same reply.
      if (
        event.type === 'session_interrupted' &&
        (data as { reason?: string }).reason === SESSION_INTERRUPT_REASONS.cleanHandoff
      ) {
        continue;
      }
      settle(event.ts);
      getAssistant(event).status =
        event.type === 'session_interrupted'
          ? 'interrupted'
          : data.status === 'failed' || data.status === 'cancelled'
            ? data.status
            : 'succeeded';
      if (data.status === 'cancelled' && pausedByLearner)
        getAssistant(event).pausedByLearner = true;
      if (data.status === 'failed') getAssistant(event).failure = learningRunFailure(data.error);
      assistant = undefined;
      continue;
    }
    if (event.type === 'thinking_end') {
      settleThinking(event.ts);
      continue;
    }
    const message = record(data.message);
    if (
      ['message_start', 'message_update', 'message_end'].includes(event.type) &&
      message.role === 'assistant'
    ) {
      const anchor =
        typeof data.pblMessageId === 'number' && data.pblMessageId > 0
          ? data.pblMessageId
          : undefined;
      if (event.type === 'message_start' || (anchor !== undefined && anchor !== messageId)) {
        settleThinking(event.ts);
        for (const part of blocks.values()) part.streaming = false;
        blocks.clear();
        messageId = anchor ?? event.id;
      }
      messageId ??= event.id;
      const content = Array.isArray(message.content) ? message.content : [];
      const reviewCall = content.find(
        (block) => block?.type === 'toolCall' && block.name === 'request_skill_review',
      );
      const closingIndex = content.findLastIndex(
        (block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim(),
      );
      const reviewStop =
        event.type === 'message_end' &&
        message.stopReason === 'stop' &&
        !content.some((block) => block?.type === 'toolCall');
      let precedingBoardCalls: string[] = [];
      for (const [index, raw] of content.entries()) {
        const block = record(raw);
        if (
          block.type === 'toolCall' &&
          typeof block.id === 'string' &&
          typeof block.name === 'string' &&
          Object.hasOwn(boardOps, block.name)
        ) {
          precedingBoardCalls.push(`tool-${event.attempt}-${block.id}`);
        }
        if (block.type !== 'text' && block.type !== 'thinking') continue;
        const text = block.type === 'thinking' ? block.thinking : block.text;
        if (typeof text !== 'string' || !text) continue;
        let part = blocks.get(index);
        if (!part) {
          if (block.type === 'text') settleThinking(event.ts);
          part =
            block.type === 'thinking'
              ? {
                  kind: 'thinking',
                  id: `thinking-${messageId}-${index}`,
                  messageId,
                  text,
                  startedAt: event.ts,
                }
              : { kind: 'text', id: `text-${messageId}-${index}`, messageId, text };
          blocks.set(index, part);
          getAssistant(event).parts.push(part);
        }
        if (part.kind === 'text' && precedingBoardCalls.length) {
          part.afterBoardCalls = precedingBoardCalls;
          precedingBoardCalls = [];
        }
        if (part.kind === 'thinking') {
          const timing = record(record(data.pblThinkingTimings)[index]);
          if (typeof timing.startedAt === 'number') part.startedAt = timing.startedAt;
          if (typeof timing.endedAt === 'number') part.endedAt = timing.endedAt;
        }
        if (part.kind === 'text' && typeof message.timestamp === 'number')
          part.spokenAt = message.timestamp;
        if (part.kind === 'text' && index === closingIndex && reviewStop) part.reviewStop = true;
        if (part.kind === 'text' && typeof reviewCall?.id === 'string') {
          const receiptId = `question-${event.attempt}-${reviewCall.id}`;
          if (index === closingIndex) part.reviewReceiptId = receiptId;
          if (message[RETAINED_REVIEW] === true)
            part.supplementsReview =
              typeof message[REVIEW_SOURCE_AT] === 'number' ? message[REVIEW_SOURCE_AT] : receiptId;
        }
        part.text = text;
        part.streaming =
          event.type !== 'message_end' && (part.kind !== 'thinking' || part.endedAt === undefined);
      }
      if (event.type === 'message_end') {
        // A reply may join several model messages. Match the call in this
        // message only, never the next tool in the displayed transcript.
        const steps = content.filter(
          (block) => block?.type === 'thinking' || block?.type === 'toolCall',
        );
        const [reasoning, call] = steps;
        if (
          steps.length === 2 &&
          reasoning.type === 'thinking' &&
          call.type === 'toolCall' &&
          typeof call.id === 'string' &&
          call.id &&
          typeof call.name === 'string' &&
          call.name
        ) {
          const thought = blocks.get(content.indexOf(reasoning));
          if (thought?.kind === 'thinking')
            thought.actionTool = { id: `tool-${event.attempt}-${call.id}`, name: call.name };
        }
        settleThinking(event.ts);
        for (const part of blocks.values()) part.streaming = false;
        blocks.clear();
        messageId = undefined;
      }
    }
    if (
      ['tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(event.type)
    ) {
      settleThinking(event.ts);
      const name = String(data.toolName ?? '');
      const action = boardOps[name]
        ? 'board'
        : (visibleTools[name as keyof typeof visibleTools] ?? 'tool');
      if (name && typeof data.toolCallId === 'string') {
        let tool = tools.get(data.toolCallId);
        if (!tool) {
          tool = {
            kind: 'tool',
            id: `tool-${event.attempt}-${data.toolCallId}`,
            ...(action === 'board' && { boardEventId: event.id }),
            name,
            action,
            status: 'running',
            ...(event.type === 'tool_execution_start' ? { startedAt: event.ts } : {}),
          };
          tools.set(data.toolCallId, tool);
          getAssistant(event).parts.push(tool);
        }
        if (data.pblContentOmitted) tool.omitted = true;
        if (data.args !== undefined) tool.args = data.args;
        if (boardOps[name]) tool.display = boardDisplay(name, tool.args);
        if (event.type === 'tool_execution_update') {
          tool.progress =
            data.progress !== undefined
              ? record(data.progress)
              : { kind: 'custom', data: data.partialResult };
        } else if (event.type === 'tool_execution_end') {
          // A board read may also deliver the platform's layout guide to the model.
          // The learner-facing tool card shows the saved board data.
          const result = record(data.result);
          tool.result =
            name === 'wb_read' && !data.isError && record(result.details).ok === true
              ? result.details
              : data.result;
          tool.display = boardOps[name]
            ? boardDisplay(name, tool.args, data.result, !!data.isError)
            : (data.display ?? record(data.result).details);
          tool.status = data.isError ? 'failed' : 'succeeded';
          tool.endedAt = event.ts;
          if (!data.isError) {
            if (name === 'complete_stage') {
              const content = record(data.result).content;
              if (Array.isArray(content))
                for (const block of content) {
                  if (block?.type !== 'text') continue;
                  try {
                    const result = JSON.parse(block.text);
                    if (result.projectCompleted === true) tool.projectCompleted = true;
                    if (result.readyForStudentConfirmation === true)
                      tool.readyForStudentConfirmation = true;
                  } catch {
                    /* Ignore malformed display content. */
                  }
                }
            }
          }
        }
      }
      appendQuestion(event);
    }
  }
  if (!running) {
    settle(events.at(-1)?.ts ?? 0);
    if (assistant)
      assistant.status =
        terminalStatus === 'failed' || terminalStatus === 'cancelled'
          ? terminalStatus
          : 'succeeded';
  } else if (
    !assistant &&
    (awaitingContinuation || terminalStatus === 'queued' || !entries.length)
  ) {
    // A worker can claim a continuation before its first frame is visible at this read cursor.
    // Its waiting state belongs to the same reply, including during that running snapshot.
    const last = events.at(-1);
    getAssistant({ id: (last?.id ?? 0) + 1, ts: (last?.ts ?? 0) + 1 });
  }
  // History pages are cached independently. Keep canonical receipts until the
  // client merges pages, or an exact echo on this page can resurrect older drafts.
  const joined = entries.some((entry) => entry.continuationStart !== undefined)
    ? joinConversationFragments(entries)
    : entries;
  // Display cursors refer to the board call's place in the explanation. Its tool
  // receipt can arrive after later prose, even when both share a single snapshot.
  const ordered = joined.map(withBoardCallOrder);
  const presented = ordered.flatMap((entry): LearningConversationEntry[] => {
    if (entry.inputId === undefined || !entry.id.startsWith('turn-')) return [entry];
    const cursor = supersededCursors.get(entry.inputId);
    if (!cursor) return [entry];
    const target = cursor.replyId.slice(cursor.replyId.lastIndexOf(':') + 1);
    const admitted = visiblePartIds.get(entry.inputId);
    // A page starting mid-reply temporarily names it after its first returned event.
    // Earlier independent worker replies keep their identity and their full contents.
    if (entry.id !== target && (!admitted || Number(entry.id.slice(5)) < Number(target.slice(5))))
      return [entry];
    const fragment = {
      ...entry,
      id: target,
      pausedByLearner: true as const,
      restingHandoff: undefined,
      parts: admitted ? entry.parts.filter((part) => admitted.has(part.id)) : entry.parts,
    };
    if (
      admitted &&
      cursor.partId !== null &&
      !fragment.parts.some((part) => part.id === cursor.partId)
    ) {
      // An earlier page can have wholly visible parts. A later page can be wholly unread.
      return fragment.parts.length ? [{ ...fragment, displayCursor: undefined }] : [];
    }
    return [
      { ...visibleThroughCursor(fragment, { ...cursor, replyId: target }), displayCursor: cursor },
    ];
  });
  const visible = (history ? presented : deduplicateHandoffs(presented)).filter(
    (e) =>
      e.boundary ||
      e.omitted ||
      e.parts.length ||
      e.restingHandoff ||
      // Empty failures belong in the run banner, not in fabricated replies.
      // Retain partial replies, active waiters and cancellation history.
      e.status === 'running' ||
      e.status === 'cancelled' ||
      e.status === 'interrupted',
  );
  if (events.some((event) => record(event.data).pblHistoryBefore) && visible.length)
    visible[0].omitted = true;
  return history ? visible : boundConversation(visible.slice(-60));
}

/** One model message, rather than the whole multi-call Agent turn. */
export function latestMessagePartIds(entries: LearningConversationEntry[]) {
  const modelEntry = entries.findLast((item) =>
    item.parts.some(
      (part) => (part.kind === 'text' || part.kind === 'thinking') && part.messageId !== undefined,
    ),
  );
  const entry =
    modelEntry ??
    entries.findLast((item) =>
      item.parts.some((part) => part.kind === 'text' || part.kind === 'thinking'),
    );
  const message = entry?.parts.findLast(
    (part) =>
      (part.kind === 'text' || part.kind === 'thinking') &&
      (!modelEntry || part.messageId !== undefined),
  );
  return new Set(
    entry?.parts
      .filter(
        (part) =>
          (part.kind === 'text' || part.kind === 'thinking') &&
          part.messageId === (message && 'messageId' in message ? message.messageId : undefined),
      )
      .map((part) => `${entry.id}:${part.id}`),
  );
}

/** Keep recent content whole, including nested tool data; omit older payloads at the shared byte boundary. */
export function boundConversation(
  entries: LearningConversationEntry[],
  budget = CONVERSATION_BYTES,
  currentPartIds = latestMessagePartIds(entries),
) {
  let remaining = budget;
  for (const entry of entries.toReversed()) {
    if (entry.restingHandoff) {
      const size = Buffer.byteLength(JSON.stringify(entry.restingHandoff));
      if (size <= remaining) remaining -= size;
      else {
        entry.omitted = true;
        delete entry.restingHandoff;
      }
    }
    const kept: Part[] = [];
    for (const part of entry.parts.toReversed()) {
      const size = Buffer.byteLength(JSON.stringify(part));
      if (
        currentPartIds.has(`${entry.id}:${part.id}`) &&
        (part.kind === 'text' || part.kind === 'thinking')
      ) {
        kept.push(part);
      } else if (size <= remaining) {
        kept.push(part);
        remaining -= size;
      } else {
        entry.omitted = true;
        if (part.kind === 'tool') {
          const summary = { ...part };
          delete summary.args;
          delete summary.result;
          delete summary.display;
          delete summary.progress;
          summary.omitted = true;
          const bytes = Buffer.byteLength(JSON.stringify(summary));
          if (bytes <= remaining) {
            kept.push(summary);
            remaining -= bytes;
          }
        }
      }
    }
    kept.reverse();
    Object.assign(entry, continuationOffset(entry, kept));
    entry.parts = kept;
  }
  return entries;
}
