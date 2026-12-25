import { fromMarkdown } from 'mdast-util-from-markdown';
import type { AgentRole } from './domain/project/project-schema';

export type LearningRunFailure =
  | 'authentication'
  | 'timeout'
  | 'incomplete'
  | 'unavailable'
  | 'contextCapacity'
  | 'contextTurnCapacity'
  | 'contextPreparation';

/**
 * How a whiteboard or pointer call shows in the conversation: what it did, and what the telling
 * of the reply needs to show it at the right moment. Both kinds of call share the `board`
 * action: they are what the role does beside what it says.
 */
export interface LearningBoardDisplay {
  op:
    | 'text'
    | 'table'
    | 'code'
    | 'shape'
    | 'line'
    | 'latex'
    | 'chart'
    | 'edit'
    | 'delete'
    | 'clear'
    | 'read'
    | 'point'
    | 'open'
    | 'close';
  label: string;
  seq: number | null;
  /** Elements this change put on the board, shown when the telling of the reply reaches it. */
  ids?: string[];
  /** Elements this change took off the board, gone when the telling of the reply reaches it. */
  removes?: string[];
  /** What the role points at while speaking. */
  target?: CodePointer | PreviewPointer;
}

/** Lines of a project file, in a spotlight or under a laser dot. */
export interface CodePointer {
  path: string;
  line: number;
  end?: number;
  pointer: 'spotlight' | 'laser';
}

/** Code readers point by selector; a discussion tutor uses the learner-visible label. */
export type PreviewPointer = { pointer: 'spotlight' | 'laser' } & (
  | { selector: string; label?: never }
  | { label: string; selector?: never }
);

/** Where this learner stopped the display. Offsets count UTF-16 units of the source text. */
export interface ReplyDisplayCursor {
  replyId: string;
  partId: string | null;
  offset?: number;
}

/** Learner-owned conversation with OpenPBL thinking and full tool activity. */
export interface LearningConversationEntry {
  id: string;
  at?: number;
  /** Durable learner input owning this reply, independent of worker attempts and history pages. */
  inputId?: number;
  /** A host-initiated explanation opening a learning stage. */
  stageOpening?: true;
  /** Host-graded passing submission delivered by the mentor. */
  quizClosingId?: string;
  /** Learner send command, used to reconcile its local acknowledgement with HTTP/SSE. */
  commandId?: string;
  /** Explicit teaching retry that produced this reply. Playback requires a matching local request. */
  retryCommandId?: string;
  /** First new part of this explicitly continued reply in the returned projection. */
  continuationStart?: number;
  /** Only an accepted learner stop for this input and attempt can set this. */
  pausedByLearner?: true;
  /** Last verified learner stop on this reply, retained through that stop's continuation. */
  displayCursor?: ReplyDisplayCursor;
  /** This turn belongs to the active role and step in the live study view. */
  currentStage?: true;
  status?: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  failure?: LearningRunFailure;
  /** Words to keep in the resting bubble, including guidance delivered with the pending question. */
  restingHandoff?: string;
  omitted?: boolean;
  speaker: 'user' | AgentRole;
  boundary?: {
    milestoneId: string;
    milestoneTitle: string;
    milestoneIndex: number;
    stageIndex: number;
    step: string;
    total: number;
  };
  parts: (
    | {
        kind: 'text';
        id: string;
        messageId?: number;
        text: string;
        /** Board calls preceding this text in the model message, before execution receipts. */
        afterBoardCalls?: string[];
        streaming?: boolean;
        canonical?: true;
        /** The legacy review receipt requested in the very same assistant message. */
        reviewReceiptId?: string;
        /** Original question's speech timestamp; early recordings only carry the attempted receipt ID. */
        supplementsReview?: number | string;
        /** A finished prose-only stop can be registered by the next legacy tool-only call. */
        reviewStop?: true;
        /** Original assistant frame, also referenced by a spoken review receipt. */
        spokenAt?: number;
      }
    | {
        kind: 'thinking';
        /** Sole tool call in this model message. Only its visible receipt can label this card. */
        actionTool?: { id: string; name: string };
        id: string;
        messageId?: number;
        text: string;
        streaming?: boolean;
        startedAt?: number;
        endedAt?: number;
      }
    | {
        kind: 'tool';
        id: string;
        /** First execution event seen for this board call, in the same session sequence as messageId. */
        boardEventId?: number;
        action:
          | 'read'
          | 'write'
          | 'build'
          | 'collect'
          | 'review'
          | 'complete'
          | 'list'
          | 'manage'
          | 'skill'
          | 'tool'
          | 'board';
        name?: string;
        omitted?: boolean;
        args?: unknown;
        result?: unknown;
        display?: unknown;
        progress?: { kind?: string; text?: string; percent?: number; data?: unknown };
        projectCompleted?: boolean;
        readyForStudentConfirmation?: boolean;
        /** A real learner reply was accepted without any learner-visible tutor text. */
        acknowledgeResponse?: true;
        /** A later successful teaching-control call recovered this failure for the same input. */
        recovered?: boolean;
        startedAt?: number;
        endedAt?: number;
        status: 'running' | 'succeeded' | 'failed' | 'interrupted';
      }
  )[];
}

/** Replayed calls can share an ID with a tool kept at its first position, even
 * across history pages. Only the next receipt after the card can identify its action. */
export function thinkingReceipts(parts: LearningConversationEntry['parts']) {
  type Part = (typeof parts)[number];
  const receipts = new Map<string, Extract<Part, { kind: 'tool' }>>();
  let thought: Extract<Part, { kind: 'thinking' }> | undefined;
  for (const part of parts) {
    if (part.kind === 'thinking') thought = part;
    if (part.kind !== 'tool') continue;
    const call = thought?.actionTool;
    if (thought && call && call.id === part.id && call.name === part.name)
      receipts.set(thought.id, part);
    thought = undefined;
  }
  return receipts;
}

/** Model order within a reply. A board receipt can arrive after the words that follow its call. */
export function orderedTeachingParts(
  entry: LearningConversationEntry,
  waitForReceipts = entry.status === 'running',
) {
  const parts = entry.parts.map((part, index) => ({ part, index }));
  const pending = new Map<string, number>();
  for (const { part } of parts) {
    if (part.kind !== 'text') continue;
    for (const id of part.afterBoardCalls ?? [])
      if (!pending.has(id)) pending.set(id, part.messageId ?? 0);
  }
  if (!pending.size) return parts;
  const calls = new Map<string, (typeof parts)[number]>();
  for (const item of parts) {
    const { part } = item;
    if (part.kind !== 'tool') continue;
    const messageId = pending.get(part.id);
    if (messageId === undefined) continue;
    // Prose from a later model message cannot move a call that already ran.
    if (part.boardEventId !== undefined && part.boardEventId < messageId) pending.delete(part.id);
    else calls.set(part.id, item);
  }
  const ordered: typeof parts = [];
  for (const item of parts) {
    const { part } = item;
    if (part.kind === 'tool' && calls.has(part.id)) continue;
    if (part.kind === 'text') {
      for (const id of part.afterBoardCalls ?? []) {
        if (!pending.delete(id)) continue;
        const call = calls.get(id);
        if (call) ordered.push(call);
        else if (waitForReceipts) return ordered;
      }
    }
    ordered.push(item);
  }
  return ordered;
}

/** Keep the bubble and its display cursor in the same source order as the reading buffer.
 * Missing receipts do not remove already generated text from the durable conversation. */
export function withBoardCallOrder(entry: LearningConversationEntry): LearningConversationEntry {
  if (!entry.parts.some((part) => part.kind === 'text' && part.afterBoardCalls?.length))
    return entry;
  const ordered = orderedTeachingParts(entry, false);
  if (ordered.length === entry.parts.length && ordered.every(({ index }, at) => index === at))
    return entry;
  return { ...entry, parts: ordered.map(({ part }) => part) };
}

export function visibleThroughCursor(
  entry: LearningConversationEntry,
  cursor: ReplyDisplayCursor,
  streaming = false,
): LearningConversationEntry {
  if (entry.id !== cursor.replyId) return entry;
  const at = entry.parts.findIndex((part) => part.id === cursor.partId);
  const parts = entry.parts.slice(0, at + 1);
  const last = parts.at(-1);
  if (last && last.kind !== 'tool' && cursor.offset !== undefined)
    parts[at] = {
      ...last,
      text: last.text.slice(0, cursor.offset),
      // Keep the same incomplete Markdown formatting at the click boundary.
      streaming:
        last.kind === 'text'
          ? streaming || cursor.offset < last.text.length
          : streaming && !!last.streaming,
    };
  return { ...entry, parts, restingHandoff: undefined };
}

/** Keep the continuation offset relative to the parts that survived filtering or a byte limit. */
export function continuationOffset(
  entry: LearningConversationEntry,
  parts: LearningConversationEntry['parts'],
) {
  if (entry.continuationStart === undefined) return {};
  const prefix = new Set(entry.parts.slice(0, entry.continuationStart).map((part) => part.id));
  return { continuationStart: parts.filter((part) => prefix.has(part.id)).length };
}

export function conversationScope(entry: LearningConversationEntry): string {
  return entry.id.startsWith('pbl-role-') && entry.id.includes(':')
    ? entry.id.slice(0, entry.id.indexOf(':'))
    : entry.speaker;
}

/** Join fragments sharing a host-proven reply ID, retaining the first position of each part. */
export function joinConversationFragments(entries: readonly LearningConversationEntry[]) {
  const result: LearningConversationEntry[] = [];
  const byReply = new Map<string, LearningConversationEntry>();
  const parts = new Map<string, LearningConversationEntry['parts'][number]>();
  for (const entry of entries) {
    const scope = conversationScope(entry);
    const key = `${scope}:${entry.id}`;
    const previous = byReply.get(key);
    const merged = previous ?? { ...entry, parts: [] };
    let start = previous?.continuationStart;
    const nextAttempt =
      entry.continuationStart !== undefined &&
      (start === undefined || entry.retryCommandId !== previous?.retryCommandId);
    for (const [index, part] of entry.parts.entries()) {
      if (nextAttempt && index === entry.continuationStart) start = merged.parts.length;
      const identity = `${scope}:${entry.inputId}:${part.kind}:${part.id}`;
      const known = parts.get(identity);
      if (known?.kind === 'tool' && known.boardEventId !== undefined)
        Object.assign(known, part, { boardEventId: known.boardEventId });
      else if (known) Object.assign(known, part);
      else {
        const copy = { ...part };
        parts.set(identity, copy);
        merged.parts.push(copy);
      }
    }
    if (nextAttempt && entry.continuationStart === entry.parts.length) start = merged.parts.length;
    if (!previous && entry.parts.length && !merged.parts.length) continue;
    if (previous) {
      merged.status = entry.status;
      merged.failure = entry.failure;
      merged.pausedByLearner = entry.pausedByLearner;
      merged.displayCursor = entry.displayCursor;
      if (entry.retryCommandId) merged.retryCommandId = entry.retryCommandId;
      if (entry.omitted) merged.omitted = true;
    } else {
      result.push(merged);
      byReply.set(key, merged);
    }
    if (start !== undefined) merged.continuationStart = start;
  }
  return result;
}

/** Pages are fetched newest first and folded chronologically without touching the cached data. */
export function mergeConversationHistory(pages: readonly (readonly LearningConversationEntry[])[]) {
  return deduplicateHandoffs(joinConversationFragments(pages.flat())).map(withBoardCallOrder);
}

/** Only Markdown emphasis may differ. Keep link destinations and literal code significant. */
function sameLegacyWords(a: string, b: string) {
  if (a === b) return true;
  if (a.replace(/[*_]/g, '') !== b.replace(/[*_]/g, '')) return false;
  const unstyled = (markdown: string) => {
    const characters = markdown.split('');
    function visit(
      node: ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>['children'][number],
    ) {
      if (node.type === 'strong' || node.type === 'emphasis') {
        const width = node.type === 'strong' ? 2 : 1;
        const { start, end } = node.position!;
        characters.fill('', start.offset!, start.offset! + width);
        characters.fill('', end.offset! - width, end.offset!);
      }
      if ('children' in node) node.children.forEach(visit);
    }
    visit(fromMarkdown(markdown));
    return characters.join('');
  };
  return unstyled(a) === unstyled(b);
}

/** A known legacy review can repeat exactly the same final question after new directions. */
function closingQuestion(text: string) {
  const end = /[?？][*_`"'”’）)\s]*$/u.exec(text);
  if (!end) return;
  let start = 0;
  for (const boundary of text.slice(0, end.index).matchAll(/[。！？!?]|\.[ \t]+|\n/gu))
    start = boundary.index + boundary[0].length;
  return { before: text.slice(0, start).trim(), question: text.slice(start).trim() };
}

/** Only cut at a shared sentence or block boundary, never inside a reference or code span. */
export function newLegacyDirections(previous: string, recorded: string) {
  let shared = 0;
  while (shared < recorded.length && previous[shared] === recorded[shared]) shared++;
  if (!shared) return recorded;
  function boundaries(text: string) {
    const ends = new Set<number>();
    for (const block of fromMarkdown(text).children) {
      ends.add(block.position!.end.offset!);
      if (block.type !== 'paragraph') continue;
      for (const inline of block.children) {
        if (inline.type !== 'text') continue;
        const start = inline.position!.start.offset!;
        const raw = text.slice(start, inline.position!.end.offset!);
        for (const match of raw.matchAll(/[。！？.!?]/gu)) {
          const end = start + match.index + 1;
          if (/[。！？]/u.test(match[0]) || !text[end] || /\s/u.test(text[end])) ends.add(end);
        }
      }
    }
    return ends;
  }
  const ends = boundaries(previous);
  let cut = 0;
  for (const end of boundaries(recorded))
    if (end <= shared && ends.has(end)) cut = Math.max(cut, end);
  return recorded.slice(cut).trimStart();
}

/** Resolve committed response delivery and legacy exact echoes without changing durable records. */
export function handoffEchoes<
  T extends {
    scope: string;
    inputId?: number;
    messageId?: number;
    text: string;
    handoff: boolean;
    canonical?: boolean;
    spokenAt?: number;
  },
>(replies: readonly T[]): Set<T> {
  const originals = new Map<string, Map<number, string[]>>();
  const canonical = new Map<string, T>();
  const speech = new Map<string, string[]>();
  const key = (reply: T) => `${reply.scope}:${reply.inputId}`;
  for (const reply of replies) {
    if (reply.canonical && reply.inputId !== undefined) canonical.set(key(reply), reply);
    if (reply.handoff || reply.inputId === undefined || reply.messageId === undefined) continue;
    if (reply.spokenAt !== undefined) {
      const frame = `${key(reply)}:${reply.spokenAt}`;
      const words = speech.get(frame) ?? [];
      words.push(reply.text);
      speech.set(frame, words);
    }
    const messages = originals.get(key(reply)) ?? new Map<number, string[]>();
    const blocks = messages.get(reply.messageId) ?? [];
    blocks.push(reply.text);
    messages.set(reply.messageId, blocks);
    originals.set(key(reply), messages);
  }
  const text = new Map(
    [...originals].map(([id, messages]) => [
      id,
      [...messages]
        .sort(([a], [b]) => a - b)
        .map(([, blocks]) => blocks.join('\n'))
        .join('\n\n'),
    ]),
  );
  // Evaluate a canonical replacement once per turn, including across history pages.
  const replacements = new Map(canonical);
  for (const [turn, receipt] of canonical) {
    const original = text.get(turn);
    if (original !== undefined && sameLegacyWords(original, receipt.text))
      replacements.delete(turn);
  }
  return new Set(
    replies.filter((reply) => {
      // A spoken receipt only supplies fallback text when its source is outside the loaded page.
      if (reply.handoff && reply.spokenAt !== undefined)
        return (
          speech
            .get(`${key(reply)}:${reply.spokenAt}`)
            ?.some((part) => part.trimEnd().endsWith(reply.text)) ?? false
        );
      const committed = reply.inputId === undefined ? undefined : replacements.get(key(reply));
      const original = text.get(key(reply));
      if (committed) return reply !== committed && (reply.handoff || reply.messageId !== undefined);
      return (
        reply.handoff &&
        reply.inputId !== undefined &&
        !!reply.text &&
        original !== undefined &&
        (original.includes(reply.text) || sameLegacyWords(original, reply.text))
      );
    }),
  );
}

/** Derive presentation state after live projection or paginated history has been merged. */
export function markRecoveredTeachingTools(entries: readonly LearningConversationEntry[]) {
  const successful = new Set<string>();
  const recovered = new Set<LearningConversationEntry['parts'][number]>();
  for (const entry of [...entries].reverse()) {
    if (entry.inputId === undefined) continue;
    for (const part of [...entry.parts].reverse()) {
      if (part.kind !== 'tool' || !['skill', 'review', 'complete'].includes(part.action)) continue;
      let operation: string = part.action;
      if (part.action === 'skill') {
        // A successful reread does not prove that a failed advancement recovered.
        // Missing legacy arguments cannot establish which operation succeeded.
        if (!part.args || typeof part.args !== 'object' || Array.isArray(part.args)) continue;
        const { studentFeedback } = part.args as { studentFeedback?: unknown };
        // Execution may coerce non-string values; recorded arguments stay original.
        if (studentFeedback !== undefined && typeof studentFeedback !== 'string') continue;
        operation += studentFeedback ? ':advance' : ':read';
      }
      const key = `${conversationScope(entry)}:${entry.inputId}:${operation}`;
      if (part.status === 'succeeded') successful.add(key);
      else if (part.status === 'failed' && successful.has(key)) recovered.add(part);
    }
  }
  return entries.map((entry) => ({
    ...entry,
    parts: entry.parts.map((part) =>
      part.kind === 'tool' ? { ...part, recovered: recovered.has(part) } : part,
    ),
  }));
}

/** Also used after paginated fragments merge, when the original may arrive on an older page. */
export function deduplicateHandoffs(entries: readonly LearningConversationEntry[]) {
  const replies = entries.flatMap((entry) =>
    entry.parts.flatMap((part) =>
      entry.speaker !== 'user' && part.kind === 'text'
        ? [
            {
              scope: conversationScope(entry),
              inputId: entry.inputId,
              messageId: part.messageId,
              text: part.text,
              handoff: part.id.startsWith('question-'),
              canonical: part.canonical,
              spokenAt: part.spokenAt,
              part,
            },
          ]
        : [],
    ),
  );
  // At a whiteboard the role speaks between its board calls and records only the closing in
  // the review tool. Keep the teaching steps at their original positions.
  const boardTurns = new Set(
    entries
      .filter(
        (entry) =>
          entry.inputId !== undefined &&
          entry.parts.some(
            (part) => part.kind === 'tool' && (part.action === 'board' || part.name === 'cue_user'),
          ),
      )
      .map((entry) => `${conversationScope(entry)}:${entry.inputId}`),
  );
  const spoken = new Set(
    replies
      .filter(
        (reply) =>
          !reply.handoff &&
          reply.inputId !== undefined &&
          boardTurns.has(`${reply.scope}:${reply.inputId}`),
      )
      .map((reply) => reply.part),
  );
  // Both the new hint and its receipt can span history pages.
  const reviewHints = new Map<string, string[]>();
  // Link a legacy recovery call only to the preceding completed stop for this input,
  // never across a file/board operation or user turn.
  const legacySources = new Map<
    string,
    Extract<LearningConversationEntry['parts'][number], { kind: 'text' }>
  >();
  const stops = new Map<
    string,
    Extract<LearningConversationEntry['parts'][number], { kind: 'text' }>
  >();
  for (const entry of entries) {
    if (entry.inputId === undefined || entry.speaker === 'user') continue;
    const turn = `${conversationScope(entry)}:${entry.inputId}`;
    for (const part of entry.parts) {
      if (part.kind === 'text' && !part.id.startsWith('question-')) {
        if (part.supplementsReview !== undefined) {
          const key = `${turn}:${part.supplementsReview}`;
          // A legacy hint identified only its own call. Link it across retries only if the
          // preceding uninterrupted stop is visible, including after history pages are folded.
          const prior =
            typeof part.supplementsReview === 'string' ? stops.get(turn)?.spokenAt : undefined;
          const source = prior !== undefined ? `${turn}:${prior}` : key;
          const hints = reviewHints.get(source) ?? reviewHints.get(key) ?? [];
          hints.push(part.text);
          reviewHints.set(key, hints);
          if (source !== key) reviewHints.set(source, hints);
        }
        if (part.reviewReceiptId) legacySources.set(`${turn}:${part.reviewReceiptId}`, part);
        if (part.reviewStop) stops.set(turn, part);
        else stops.delete(turn);
      } else if (part.kind === 'tool' && part.name !== 'cue_user') {
        const stop = stops.get(turn);
        if (stop && part.action === 'review' && part.status === 'succeeded')
          legacySources.set(`${turn}:${part.id.replace(/^tool-/, 'question-')}`, stop);
        stops.delete(turn);
      }
    }
  }
  const recorded = replies.filter((reply) => reply.handoff && reply.spokenAt === undefined);
  const duplicates = new Set<LearningConversationEntry['parts'][number]>();
  const revised = new Map<LearningConversationEntry['parts'][number], string>();
  const boardReceipts = new Set<(typeof replies)[number]>();
  const resting = new Map<LearningConversationEntry['parts'][number], string>();
  for (const receipt of recorded) {
    if (receipt.inputId === undefined) continue;
    const source = legacySources.get(`${receipt.scope}:${receipt.inputId}:${receipt.part.id}`);
    if (!receipt.canonical && !source) continue;
    // A classic review also pairs a response argument with text from the same frame.
    // Its canonical receipt replaces that draft; only old spoken reviews need this fallback.
    if (source && !receipt.canonical) spoken.add(source);
    const speech = replies.filter(
      (reply) =>
        spoken.has(reply.part) &&
        reply.scope === receipt.scope &&
        reply.inputId === receipt.inputId &&
        !reply.handoff,
    );
    if (!speech.length) continue;
    boardReceipts.add(receipt);
    // Keep the original stream position when a recovery receipt copies already spoken words.
    if (
      speech.some(
        (reply) =>
          reply.text.trimEnd().endsWith(receipt.text.trim()) ||
          sameLegacyWords(reply.text.trim(), receipt.text.trim()),
      )
    ) {
      duplicates.add(receipt.part);
      continue;
    }
    // A full legacy receipt may also prefix its closing with entire earlier paragraphs.
    let remaining = receipt.text.trim();
    for (const reply of speech) {
      const prefix = reply.text.trim();
      if (prefix && remaining.startsWith(prefix + '\n'))
        remaining = remaining.slice(prefix.length).trimStart();
    }
    if (!remaining) {
      duplicates.add(receipt.part);
      continue;
    }
    if (remaining !== receipt.text.trim()) revised.set(receipt.part, remaining);
    if (!source) continue;
    // Different old questions can contain the only instruction. Keep both unless their
    // entire closing question matches, then append only the directions the learner has not heard.
    const previous = closingQuestion(source.text);
    const recordedQuestion = closingQuestion(remaining);
    if (
      !previous ||
      !recordedQuestion ||
      !sameLegacyWords(previous.question, recordedQuestion.question)
    )
      continue;
    const directions = sameLegacyWords(previous.before, recordedQuestion.before)
      ? ''
      : newLegacyDirections(previous.before, recordedQuestion.before);
    if (!directions) {
      duplicates.add(receipt.part);
    } else {
      revised.set(receipt.part, directions);
      resting.set(receipt.part, receipt.text);
    }
  }
  for (const echo of handoffEchoes(replies)) {
    if (!spoken.has(echo.part) && !boardReceipts.has(echo)) duplicates.add(echo.part);
  }
  const deduplicated = entries.flatMap((entry) => {
    const parts = entry.parts
      .filter((part) => !duplicates.has(part))
      .map((part) => {
        const text = revised.get(part);
        return text !== undefined && part.kind === 'text' ? { ...part, text } : part;
      });
    const latestText = entry.parts.findLast((p) => p.kind === 'text');
    const turn = `${conversationScope(entry)}:${entry.inputId}`;
    const hints =
      latestText?.spokenAt !== undefined &&
      latestText.id.startsWith('question-') &&
      entry.inputId !== undefined
        ? (reviewHints.get(`${turn}:${latestText.spokenAt}`) ??
          reviewHints.get(`${turn}:${latestText.id}`))
        : undefined;
    const restingHandoff =
      hints && latestText
        ? [...hints, latestText.text].join('\n\n')
        : latestText && resting.get(latestText);
    const visible = { ...entry, ...continuationOffset(entry, parts), parts };
    if (restingHandoff) return [{ ...visible, restingHandoff }];
    // The durable handoff owns the resting bubble, even when the worker never wrote a tool card.
    const closing =
      entry.status === 'succeeded' && !parts.some((part) => part.kind === 'text')
        ? entry.parts.findLast((part) => duplicates.has(part) && part.id.startsWith('question-'))
        : undefined;
    if (closing?.kind === 'text') return [{ ...visible, restingHandoff: closing.text }];
    if (
      entry.parts.length &&
      !parts.length &&
      !entry.boundary &&
      !entry.omitted &&
      !['running', 'cancelled', 'interrupted'].includes(entry.status ?? '')
    )
      return [];
    return [visible];
  });
  // A retry or an older history page can own the tutor's words. Only supply an
  // acknowledgement when the actual input and its silent completion are both in view.
  const unanswered = new Set<string>();
  return markRecoveredTeachingTools(deduplicated).map((entry) => {
    if (entry.inputId === undefined) return entry;
    const key = entry.id.slice(0, entry.id.indexOf(':') + 1) + entry.inputId;
    if (entry.speaker === 'user') {
      unanswered.add(key);
      return entry;
    }
    if (entry.omitted || entry.parts.some((part) => part.kind === 'text' && part.text.trim()))
      unanswered.delete(key);
    for (const part of entry.parts) {
      if (part.kind !== 'tool' || part.action !== 'complete') continue;
      delete part.acknowledgeResponse;
      if (
        part.status === 'succeeded' &&
        (part.readyForStudentConfirmation || part.projectCompleted) &&
        unanswered.delete(key)
      )
        part.acknowledgeResponse = true;
    }
    return entry;
  });
}
