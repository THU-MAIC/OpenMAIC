import { fromMarkdown } from 'mdast-util-from-markdown';
import {
  conversationScope,
  visibleThroughCursor,
  newLegacyDirections,
  orderedTeachingParts,
  type LearningBoardDisplay,
  type LearningConversationEntry,
  type ReplyDisplayCursor,
} from './conversation';
import { diagramDescription } from './lesson-diagram';
import { parseFileReference } from './file-reference';
import { synthesisText } from './narration-speech';

export { visibleThroughCursor } from './conversation';
export { synthesisText } from './narration-speech';

type Part = LearningConversationEntry['parts'][number];
export type ToolPart = Extract<Part, { kind: 'tool' }>;
export type NarrationTarget = NonNullable<LearningBoardDisplay['target']>;
type Point = { id: string; target: NarrationTarget };
type PointStep = Extract<NarrationStep, { kind: 'point' }>;

/**
 * One item of a reply as it is told. Each step is one part of the conversation stream, in
 * stream order: the bubble tells what the conversation lists. `part` is the step's place among
 * the reply's parts, which is what identifies it: a part's id changes when the stream finishes it.
 */
export type NarrationStep = { id: string; part: number } & (
  | {
      kind: 'say';
      text: string;
      /** Preserve code spans and link boundaries when comparing a legacy receipt. */
      markdown?: string;
      /** The reply acceptance and the optional button instruction can become ready separately. */
      acknowledgement?: { id: string; text: string; instruction?: string };
      streaming: boolean;
      /** A paragraph of a multi-location explanation, within the original Markdown part. */
      passage?: { from: number; to: number; point: Point | null };
    }
  /**
   * A whiteboard call: its elements appear when the performance reaches it, and the board
   * comes into view with it, or goes out of view when the role puts it away.
   */
  | {
      kind: 'board';
      ids: string[];
      /** Elements this call took off the board. */
      removes?: string[];
      show?: boolean;
      clear?: boolean;
      tool: ToolPart;
    }
  /** A pointer on code or the running application, held while what follows is said. */
  | { kind: 'point'; target: NarrationTarget; tool: ToolPart; untilSpeech?: Point }
  | { kind: 'tool'; tool: ToolPart }
);

/** Attempts can change while the learner is still hearing the same reply. */
export function narrationTurn(entry: LearningConversationEntry) {
  return entry.inputId === undefined ? entry.id : `${conversationScope(entry)}:${entry.inputId}`;
}

/** Both the transcript and the avatar reveal the same prefix of the original Markdown. */
export function revealedMarkdown(markdown: string, fraction: number) {
  return markdown.slice(0, Math.ceil(markdown.length * fraction));
}

/** Append-only text for the live playhead, while Markdown may still be incomplete. */
export function spokenText(text: string, streaming = false) {
  // Speak a teaching diagram's accessible description. Parsing fenced blocks keeps real
  // code examples (including literal Markdown inside longer fences) intact.
  if (text.includes('mermaid')) {
    function substituteDiagrams(node: ReturnType<typeof fromMarkdown> | MarkdownBlock) {
      if ('children' in node) {
        // Keep source offsets valid by replacing the last diagram first.
        node.children.slice().reverse().forEach(substituteDiagrams);
      } else if (node.type === 'code' && node.lang === 'mermaid') {
        const { start, end } = node.position!;
        text =
          text.slice(0, start.offset) +
          (diagramDescription(node.value) ?? '') +
          text.slice(end.offset);
      }
    }
    substituteDiagrams(fromMarkdown(text));
  }
  if (streaming) {
    // The language name can arrive a character at a time, before Markdown recognises a diagram.
    text = text.replace(/(?:^|\n) {0,3}(?:`{3,}|~{3,})(?:m|me|mer|merm|merma|mermai)?$/u, '');
  }
  // The playback buffer only appends. Consume complete links first and withhold a
  // possible final link (including an image's "!") until its label is stable.
  return text
    .replace(
      /!?\[([^\]]*)\]\([^)]*\)|!?\[[^\]]*(?:\](?:\([^)]*)?)?$|!$/gu,
      (match, label: string | undefined) => label ?? (streaming ? '' : match),
    )
    .replace(/[*_`#>]+/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** A legacy receipt can republish speech after it was voiced, then append a new direction. */
export function unspokenReceipt(text: string, delivered: Iterable<string>) {
  let rest = text;
  for (const previous of delivered) {
    if (rest === previous) return '';
    if (!previous) continue;
    if (!rest.startsWith(previous)) {
      // The old answer and formal receipt can share one complete sentence and then diverge.
      rest = newLegacyDirections(previous, rest);
      continue;
    }
    const suffix = rest.slice(previous.length);
    // A longer number, filename or unfinished word is a different statement.
    if (/^\s/u.test(suffix) || /[。！？]$/u.test(previous)) rest = suffix.trimStart();
  }
  return rest;
}

type MarkdownBlock = ReturnType<typeof fromMarkdown>['children'][number];

/** Resolve only locations the role actually pointed at before this explanation. */
function passagePoint(block: MarkdownBlock, points: readonly Point[]) {
  const links: string[] = [];
  function visit(node: MarkdownBlock) {
    if (node.type === 'link') links.push(node.url);
    else if ('children' in node) node.children.forEach(visit);
  }
  visit(block);
  let cited: Point | undefined;
  for (const href of links) {
    const ref = parseFileReference(href);
    if (!ref?.line) continue;
    const line = ref.line;
    const end = ref.end ?? line;
    const containing = points.filter(
      ({ target }) =>
        'path' in target &&
        target.path === ref.path &&
        target.line <= line &&
        (target.end ?? target.line) >= end,
    );
    const exact = containing.findLast(
      ({ target }) =>
        'path' in target && target.line === line && (target.end ?? target.line) === end,
    );
    const point = exact ?? (containing.length === 1 ? containing[0] : undefined);
    if (!point || (cited && point !== cited)) return null;
    cited = point;
  }
  return cited ?? points.at(-1)!;
}

// A receipt with a source frame may be all that fits on a history page. It is
// readable evidence of earlier speech, never a new utterance for the playhead.
function isSpokenReceipt(part: Extract<Part, { kind: 'text' }>) {
  return part.spokenAt !== undefined && part.id.startsWith('question-');
}

/** The confirmed tool owns one instruction in both the spoken turn and its transcript. */
export function completionHandoff(
  entry: LearningConversationEntry,
  instruction?: string,
  afterMention?: { label: string; confirmation: string },
) {
  if (!instruction) return;
  const index = entry.parts.findIndex(
    (part) =>
      part.kind === 'tool' &&
      part.action === 'complete' &&
      part.status === 'succeeded' &&
      part.readyForStudentConfirmation &&
      !part.projectCompleted,
  );
  if (index < 0) return;
  const mentioned =
    afterMention?.label &&
    entry.parts
      .slice(0, index)
      .some(
        (part) =>
          part.kind === 'text' &&
          !isSpokenReceipt(part) &&
          spokenText(part.text, part.streaming).includes(afterMention.label),
      );
  return { part: index, text: mentioned ? afterMention.confirmation : instruction };
}

/** The stream parts of one reply as steps; thinking is never told. */
export function narrationSteps(
  entry: LearningConversationEntry,
  nextInstruction?: string,
  afterMention?: { label: string; confirmation: string },
): NarrationStep[] {
  const handoff = completionHandoff(entry, nextInstruction, afterMention);
  let pendingPoints: PointStep[] = [];
  let explanationPoints: PointStep[] = [];
  // Later cues should not flash past the first location before its explanation starts.
  function holdForSpeech(points: PointStep[]) {
    for (const next of points.slice(1)) next.untilSpeech = points[0];
  }
  const steps = orderedTeachingParts(entry).flatMap(({ part, index }): NarrationStep[] => {
    const at = { id: part.id, part: index };
    if (part.kind === 'text') {
      if (isSpokenReceipt(part)) return [];
      const text = spokenText(part.text, part.streaming);
      if (!text) return [];
      // A model can explain one batch of cues in several consecutive text parts.
      // A new pointing sequence or a whiteboard change starts a new explanation.
      if (pendingPoints.length) {
        explanationPoints = pendingPoints;
        holdForSpeech(explanationPoints);
        pendingPoints = [];
      }
      if (explanationPoints.length < 2)
        return [{ ...at, kind: 'say', text, markdown: part.text, streaming: !!part.streaming }];

      // Each paragraph gets its own voice segment. Its target changes at the same playhead
      // as the words, including when muted or paused. Keep the transcript in source coordinates.
      const blocks = fromMarkdown(part.text).children.flatMap<MarkdownBlock>((block) =>
        block.type === 'list' ? block.children : [block],
      );
      const steps: NarrationStep[] = [];
      for (const block of blocks) {
        const start = block.position!.start.offset!;
        const end = block.position!.end.offset!;
        // The next delta may finish a link or its paragraph. Do not voice a partial cue.
        if (part.streaming && block === blocks.at(-1)) break;
        const words = spokenText(part.text.slice(start, end));
        if (!words) continue;
        steps.push({
          ...at,
          id: `${part.id}:passage-${start}`,
          kind: 'say',
          text: words,
          markdown: part.text.slice(start, end),
          streaming: false,
          passage: {
            from: start / part.text.length,
            to: end / part.text.length,
            point: passagePoint(block, explanationPoints),
          },
        });
      }
      return steps;
    }
    if (part.kind !== 'tool') return [];
    const display = (
      part.action === 'board' ? (part.display ?? {}) : {}
    ) as Partial<LearningBoardDisplay>;
    if (display.target && part.status === 'succeeded') {
      const point: PointStep = { ...at, kind: 'point', target: display.target, tool: part };
      explanationPoints = [];
      if ('path' in display.target) pendingPoints.push(point);
      else pendingPoints = [];
      return [point];
    }
    if (
      part.action === 'board' &&
      part.status === 'succeeded' &&
      display.op !== 'read' &&
      display.op !== 'close'
    ) {
      pendingPoints = [];
      explanationPoints = [];
    }
    if (part.action === 'board' && display.op !== 'read' && display.op !== 'point')
      return [
        {
          ...at,
          kind: 'board',
          ids: display.ids ?? [],
          // Wiping the board is not a reason to look at it: an empty board stays away.
          show: boardVisibility(display.op),
          ...(display.op === 'clear' && part.status === 'succeeded' ? { clear: true } : {}),
          ...(display.removes?.length ? { removes: display.removes } : {}),
          tool: part,
        },
      ];
    const tool: NarrationStep = { ...at, kind: 'tool', tool: part };
    if (handoff?.part === index) {
      return [
        tool,
        { ...at, kind: 'say', id: part.id + ':continue', text: handoff.text, streaming: false },
      ];
    }
    return [tool];
  });
  // While the stream is open there may still be speech. A finished, tool-only sequence
  // retains its individual actions, including its final location.
  if (entry.status === 'running') holdForSpeech(pendingPoints);
  return steps;
}

/** The worker has already produced the earlier parts. Only their unread prose
 * belongs ahead of the new output; requeueing their tools would replay effects. */
export function continuationSteps(
  entry: LearningConversationEntry,
  steps: NarrationStep[],
  context?: Parameters<typeof synthesisText>[1],
  cursor = entry.displayCursor,
) {
  const start = entry.continuationStart;
  if (start === undefined) return steps;
  if (!cursor || cursor.replyId !== entry.id) return steps.filter((step) => step.part >= start);
  const at = entry.parts.findIndex((part) => part.id === cursor.partId);
  if (cursor.partId !== null && at === -1) return steps.filter((step) => step.part >= start);
  return steps.flatMap((step): NarrationStep[] => {
    if (step.part >= start) return [step];
    const part = entry.parts[step.part];
    if (step.kind !== 'say' || part.kind !== 'text' || step.part < at) return [];
    const length = part.text.length;
    const from = Math.round((step.passage?.from ?? 0) * length);
    const end = Math.round((step.passage?.to ?? 1) * length);
    const begin = Math.max(from, step.part === at ? (cursor.offset ?? length) : 0);
    if (begin >= end || !length) return [];
    // A cursor may fall inside a link destination or teaching diagram. Project
    // the suffix of the parsed passage instead of reading the raw cut markup.
    const source = step.markdown ?? part.text.slice(from, end);
    const partial = begin > from;
    const text = partial ? synthesisText(source, context, begin - from) : step.text;
    return text
      ? [
          {
            ...step,
            markdown: partial ? undefined : source,
            text,
            streaming: false,
            passage: { from: begin / length, to: end / length, point: null },
          },
        ]
      : [];
  });
}

/** Reuse a successful completion's own speech slot so its button hint is still spoken once. */
export function acknowledgeSilentCompletion(steps: NarrationStep[], text: string): NarrationStep[] {
  const index = steps.findIndex((step) => step.kind === 'tool' && step.tool.acknowledgeResponse);
  if (index === -1) return steps;
  const receipt = steps[index];
  const hint = steps[index + 1];
  const result = steps.slice();
  const acknowledgement = { id: receipt.id + ':acknowledgement', text };
  if (hint?.kind === 'say' && hint.part === receipt.part) {
    result[index + 1] = {
      ...hint,
      text: text + ' ' + hint.text,
      acknowledgement: { ...acknowledgement, instruction: hint.text },
    };
  } else {
    result.splice(index + 1, 0, {
      id: acknowledgement.id,
      acknowledgement,
      part: receipt.part,
      kind: 'say',
      text,
      streaming: false,
    });
  }
  return result;
}

/** The pointer in force at a step: the last one set, until the board is written again. */
export function pointerAt(steps: readonly NarrationStep[], index: number) {
  let closed = false;
  for (let at = Math.min(index, steps.length - 1); at >= 0; at--) {
    const step = steps[at];
    if (step.kind === 'say' && step.passage) return step.passage.point ?? undefined;
    if (step.kind === 'point')
      return closed && !('path' in step.target) ? undefined : (step.untilSpeech ?? step);
    if (step.kind !== 'board' || step.tool.status !== 'succeeded') continue;
    if (step.show !== false) return undefined;
    closed = true;
  }
  return undefined;
}

/** Show the settled handoff, including any recovered guidance, without queuing speech again. */
export function recoveredReviewSpeech(entry?: LearningConversationEntry) {
  if (!entry || (entry.status !== undefined && entry.status !== 'succeeded')) return;
  if (entry.restingHandoff) return { id: entry.id, text: spokenText(entry.restingHandoff) };
  const closing = entry.parts.findLast((part) => part.kind === 'text' && part.text.trim());
  if (closing?.kind === 'text' && isSpokenReceipt(closing))
    return { id: closing.id, text: spokenText(closing.text) };
}

/**
 * What the learner just said, while it is the latest thing said: from the moment it is sent
 * until the role's reply has its first words. The bubble holds it so a send is seen to land.
 */
export function learnerTurn(
  conversation: readonly LearningConversationEntry[],
  pending: LearningConversationEntry | null,
  replyHasSpeech: boolean,
) {
  const text = (entry?: LearningConversationEntry | null) =>
    entry?.parts.flatMap((part) => (part.kind === 'text' ? [part.text] : [])).join('\n') ||
    undefined;
  if (pending) return text(pending);
  const turns = conversation.filter((entry) => !entry.boundary);
  const last = turns.at(-1);
  if (last?.speaker === 'user') return text(last);
  const before = turns.at(-2);
  return last?.status === 'running' && before?.speaker === 'user' && !replyHasSpeech
    ? text(before)
    : undefined;
}

/** The last write, close, or reachable teaching target owns the work area. */
export function boardAt(
  steps: readonly NarrationStep[],
  index: number,
  canPointAt?: (target: NarrationTarget, id: string) => boolean,
) {
  for (let at = Math.min(index, steps.length - 1); at >= 0; at--) {
    const step = steps[at];
    if (step.kind === 'point' && (canPointAt?.(step.target, step.id) ?? true))
      return { id: step.id, show: false };
    if (step.kind === 'board' && step.show !== undefined && step.tool.status === 'succeeded')
      return step;
  }
  return undefined;
}

function boardVisibility(op: LearningBoardDisplay['op'] | undefined) {
  if (op === 'clear' || op === 'read' || op === 'point') return undefined;
  return op !== 'close';
}

/** The last board the tutor left on screen in this stage. A live reply owns its
 * own playhead, so its tools (and any newer retry) are outside this history. */
export function settledBoardCue(
  conversation: readonly LearningConversationEntry[],
  beforeReply?: string,
  canPointAt?: (target: NarrationTarget) => boolean,
) {
  const boundary = beforeReply
    ? conversation.findIndex((entry) => entry.id === beforeReply)
    : conversation.length;
  for (let i = boundary - 1; i >= 0; i--) {
    const entry = conversation[i];
    if (entry.boundary) break;
    if (entry.speaker === 'user' || (entry.status && entry.status !== 'succeeded')) continue;
    const parts = orderedTeachingParts(entry);
    for (let p = parts.length - 1; p >= 0; p--) {
      const { part } = parts[p];
      if (part.kind !== 'tool' || part.action !== 'board' || part.status !== 'succeeded') continue;
      const display = part.display as Partial<LearningBoardDisplay> | undefined;
      // Let the learner keep working at the last teaching target until another board cue.
      const key = entry.id + '/' + part.id;
      if (display?.op === 'point' && display.target && (canPointAt?.(display.target) ?? true))
        return { key, show: false };
      const show = boardVisibility(display?.op);
      if (show !== undefined) return { key, show };
    }
  }
}

/**
 * Replies the role offered with its last word, for the learner to pick from: only while
 * that reply is the latest thing said and nothing is being produced.
 */
export function suggestedReplies(conversation: readonly LearningConversationEntry[]) {
  const last = conversation.filter((entry) => !entry.boundary).at(-1);
  if (!last || last.speaker === 'user' || last.status !== 'succeeded') return [];
  const cue = last.parts.findLast(
    (part) => part.kind === 'tool' && part.name === 'cue_user' && part.status === 'succeeded',
  );
  const options =
    (cue?.kind === 'tool' ? (cue.args as { options?: unknown })?.options : undefined) ?? [];
  return Array.isArray(options)
    ? options
        .flatMap((option) => (typeof option === 'string' && option.trim() ? [option.trim()] : []))
        .slice(0, 4)
    : [];
}

/**
 * A reply as the bubble shows it: one piece of text and the tool calls that follow it, until
 * the next piece of text begins the next bubble. Tool calls made before any text open the
 * reply as a segment with no text.
 */
export interface NarrationSegment {
  /** Step range in the reply, both ends included. */
  from: number;
  to: number;
  say?: Extract<NarrationStep, { kind: 'say' }>;
  tools: ToolPart[];
}

export function narrationSegments(steps: readonly NarrationStep[]): NarrationSegment[] {
  const segments: NarrationSegment[] = [];
  steps.forEach((step, index) => {
    if (step.kind === 'say' || !segments.length)
      segments.push({
        from: index,
        to: index,
        tools: [],
        ...(step.kind === 'say' ? { say: step } : {}),
      });
    const segment = segments.at(-1)!;
    segment.to = index;
    if (step.kind !== 'say') segment.tools.push(step.tool);
  });
  return segments;
}

/**
 * Whiteboard changes in the order they were made, each with the step that made it: what was
 * put on the board, or the board being wiped.
 */
export function boardWrites(steps: readonly NarrationStep[]) {
  return steps.flatMap((step, index) =>
    step.kind === 'board' && (step.ids.length || step.clear)
      ? [{ index, ids: step.ids, clear: !!step.clear }]
      : [],
  );
}

/** How far a reply has been told: the part the playhead is on, and how much of its text. */
export interface NarrationProgress {
  /** The reply. */
  id: string;
  /** The place, among the reply's parts, of the step being told. */
  part: number;
  /** How much of that part's text is out, from 0 to 1. */
  said: number;
  /** Live draft still playing after a formal receipt replaced it in history. */
  displaced?: string;
  /** Receipts distinguish consecutive attempts that share the same visible bubble. */
  retryCommandId?: string;
  /** Source position in the snapshot that was actually shown, independent of later deltas. */
  cursor?: ReplyDisplayCursor;
}

/** Freeze the screen's Markdown offset, never a percentage of an as-yet growing reply. */
export function replyDisplayCursor(
  entry: LearningConversationEntry,
  progress: Pick<NarrationProgress, 'part' | 'said' | 'cursor'>,
): ReplyDisplayCursor {
  if (progress.cursor?.replyId === entry.id) return progress.cursor;
  const part = entry.parts[progress.part];
  if (!part) return { replyId: entry.id, partId: null };
  return {
    replyId: entry.id,
    partId: part.id,
    ...(part.kind !== 'tool' && {
      offset:
        part.kind === 'text' ? revealedMarkdown(part.text, progress.said).length : part.text.length,
    }),
  };
}

/** Thinking has no playback step. Show only the cards immediately at the reading
 * boundary, stopping before any unread words, action or pending tool result. */
export function withAdjacentThinking(
  entry: LearningConversationEntry,
  cursor: ReplyDisplayCursor,
): ReplyDisplayCursor {
  if (cursor.replyId !== entry.id) return cursor;
  let next = 0;
  if (cursor.partId !== null) {
    const at = entry.parts.findIndex((part) => part.id === cursor.partId);
    const current = entry.parts[at];
    if (!current) return cursor;
    if (
      current.kind === 'tool' ? current.status === 'running' : cursor.offset !== current.text.length
    )
      return cursor;
    next = at + 1;
  }
  for (; next < entry.parts.length; next++) {
    const part = entry.parts[next]!;
    if (part.kind === 'text' && !part.text.trim()) {
      // Ordering moves received board calls ahead of the separator but keeps its IDs.
      if (part.afterBoardCalls?.length) {
        const shown = entry.parts
          .slice(0, next)
          .filter((p) => p.kind === 'tool' && p.status !== 'running');
        if (!part.afterBoardCalls.every((id) => shown.some((tool) => tool.id === id))) break;
      }
      continue;
    }
    if (part.kind !== 'thinking') break;
    if (part.text.trim()) cursor = { replyId: entry.id, partId: part.id, offset: part.text.length };
  }
  return cursor;
}

/** A stage exit waits only for opening prose still missing from the displayed transcript.
 * A trailing tool, pause or queued audio can outlive the last visible sentence. */
export function hasUnreadOpeningText(
  conversation: readonly LearningConversationEntry[] | undefined,
  displayed: readonly LearningConversationEntry[] | undefined,
) {
  if (!conversation || !displayed || conversation === displayed) return false;
  return conversation.some((entry, i) => {
    const shown = displayed[i];
    if (!entry.currentStage || !entry.stageOpening || entry === shown) return false;
    return entry.parts.some((part, j) => {
      if (part.kind !== 'text' || !part.text.trim()) return false;
      const visible = shown?.parts[j];
      return (
        visible?.kind !== 'text' ||
        visible.id !== part.id ||
        visible.text.length < part.text.trimEnd().length
      );
    });
  });
}

/**
 * The conversation as far as it has been told: the reply being told stops at the playhead,
 * with the text under it out as far as it has been said. Whatever shows the conversation
 * shows this, so going between the bubble and the pane never changes what has been said.
 */
export function toldConversation(
  conversation: readonly LearningConversationEntry[],
  told: NarrationProgress | null,
): readonly LearningConversationEntry[] {
  if (!told) return conversation;
  const active = conversation.find((entry) => entry.id === told.id);
  let afterHead = false;
  return conversation.map((entry) => {
    if (entry.id !== told.id) {
      // A retry can have finished already while its predecessor is still audible.
      if (
        afterHead &&
        active &&
        entry.speaker !== 'user' &&
        narrationTurn(entry) === narrationTurn(active)
      )
        return { ...entry, parts: [] };
      return entry;
    }
    afterHead = true;
    const shown = visibleThroughCursor(entry, replyDisplayCursor(entry, told), true);
    if (told.displaced)
      shown.parts.push({
        kind: 'text',
        id: told.id + ':playing',
        text: told.displaced,
        streaming: true,
      });
    return shown;
  });
}
