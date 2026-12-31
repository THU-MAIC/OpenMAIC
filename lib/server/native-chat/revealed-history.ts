import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Queryable } from '@openmaic/storage/runtime/pg';
import { readNativeChatPage } from '@/lib/persistence/native-chat-log';
import { summarizeRevealed } from '@/lib/chat/pi/director-compaction';
import { createCallLlmStreamFn } from '@/lib/agent/runtime/stream-fn';
import {
  appendLocked,
  at,
  lockedTurn,
  Unavailable,
  type Provider,
  type Scope,
  type State,
  type EditSource,
  type Position,
} from './turn-log';
import { historicalTools, type Marker } from './tool-history';
import type { FrameConfirmation } from './whiteboard-frame';
import type { TurnEvent } from './events';
import type { PreparedTurn } from './execute-turn';

// Match toHistoryMessages' default window for children. Keep the model's
// summary out of that list even when the Director needs a much shorter tail.
const CHILD_WINDOW = 12;
const PAGE = 64;
const INLINE_BYTES = 24 * 1024;

type Source =
  | { role: 'user'; turnSeq: number }
  | {
      role: 'assistant';
      turnSeq: number;
      executionId: string;
      agentId: string;
      messageId: string;
      tools?: string;
      spans: [number, number][];
      offset: number;
      length: number;
    };
type Message = Source & { text: string };
type Checkpoint = {
  // This admission is the first record NOT covered, not the checkpoint's own seq.
  replayFrom: number;
  summary?: string;
  summarized: number;
  recent: (Source & { text?: string })[];
};
export type Entry = { version: 1; state: State } & (
  | {
      type: 'accepted';
      question: string;
      instanceId: string;
      selection?: { sceneId: string; discussionActionId?: string };
    }
  | { type: 'replace'; command: { question: string; position: Position | null; turnSeq: number } }
  | { type: 'output'; executionId: string; events: TurnEvent[]; priorEdit?: State['lastEdit'] }
  | { type: 'checkpoint'; history: Checkpoint }
  | { type: 'whiteboard_published'; source: EditSource }
  | { type: 'progress'; command: { frame?: FrameConfirmation } }
  | { type: 'continue' | 'interrupted' | 'heartbeat' | 'leave' | 'stop' }
);
function valid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid Native text history');
}

export async function* records(
  db: Queryable,
  scope: Scope,
  id: string,
  from: number,
  to: number,
  signal: AbortSignal,
  reverse = false,
) {
  for (
    let cursor = reverse ? to : from;
    cursor >= from && cursor <= to;
    cursor += reverse ? -PAGE : PAGE
  ) {
    signal.throwIfAborted();
    const start = reverse ? Math.max(from, cursor - PAGE + 1) : cursor;
    const end = reverse ? cursor : Math.min(to, cursor + PAGE - 1);
    const page = await readNativeChatPage(db, {
      ...scope,
      sessionId: id,
      afterSeq: start === 0 ? null : start - 1,
      throughSeq: end,
      limit: PAGE,
    });
    if (page?.records.length !== end - start + 1) throw new Unavailable();
    for (const record of reverse ? page.records.reverse() : page.records) {
      const entry = record.payload as Entry;
      valid(entry.version === 1 && entry.state?.executionId);
      yield { seq: record.seq, entry };
    }
  }
}

// Large recent messages stay in the source log. Rehydrate exactly their confirmed
// slices for the child's existing history window, never a buffered suffix.
async function restore(
  db: Queryable,
  scope: Scope,
  id: string,
  source: Checkpoint['recent'][number],
  signal: AbortSignal,
): Promise<Message> {
  if (typeof source.text === 'string') return { ...source, text: source.text };
  if (source.role === 'user') {
    const entry = (await at(db, scope, id, source.turnSeq)).payload as Entry;
    valid(entry.type === 'accepted' || entry.type === 'replace');
    return { ...source, text: entry.type === 'accepted' ? entry.question : entry.command.question };
  }
  let text = '';
  for (const [from, to] of source.spans) {
    for await (const { entry } of records(db, scope, id, from, to, signal)) {
      valid(entry.type === 'output' && entry.executionId === source.executionId);
      for (const e of entry.events) {
        if (e.type !== 'text' || e.messageId !== source.messageId || e.offset < source.offset)
          continue;
        valid(e.offset === source.offset + text.length);
        text += e.text.slice(0, source.length - text.length);
        if (text.length === source.length) return { ...source, text };
      }
    }
  }
  throw new Unavailable();
}

// A discussion opening has no learner message. Its turn begins with agents.
const opensDiscussion = (entry: Entry) =>
  entry.type === 'accepted' &&
  entry.question === '' &&
  typeof entry.selection?.discussionActionId === 'string';

type Speech = Extract<TurnEvent, { type: 'agent_start' | 'text' }>;
function project(
  start: Entry,
  groups: { seq: number; events: Speech[] }[],
  markers: Marker[],
): Message[] {
  const { turnSeq, executionId } = start.state;
  const messages: Message[] = [];
  if (opensDiscussion(start)) valid(start.state.turnSeq === 0);
  else if (start.type === 'accepted' || start.type === 'replace') {
    const text = start.type === 'accepted' ? start.question : start.command.question;
    valid(typeof text === 'string' && text);
    messages.push({ role: 'user', turnSeq, text });
  }
  const speakers = new Map<string, { agentId: string; length: number }>();
  for (const { seq, events } of groups.reverse())
    for (const e of events) {
      if (e.type === 'agent_start') {
        const { messageId, agentId } = e.data;
        valid(messageId && agentId && !speakers.has(messageId));
        speakers.set(messageId, { agentId, length: 0 });
        continue;
      }
      const { messageId, text, offset } = e;
      const speaker = speakers.get(messageId);
      valid(
        speaker &&
          offset === speaker.length &&
          typeof text === 'string' &&
          !/[\uD800-\uDBFF]$/.test(text),
      );
      if (!text) continue;
      speaker.length += text.length;
      const prev = messages.at(-1);
      if (prev?.role === 'assistant' && prev.messageId === messageId) {
        prev.text += text;
        const last = prev.spans.at(-1)!;
        if (seq <= last[1] + 1) last[1] = seq;
        else prev.spans.push([seq, seq]);
        prev.length += text.length;
      } else
        messages.push({
          role: 'assistant',
          turnSeq,
          executionId,
          messageId,
          agentId: speaker.agentId,
          text,
          spans: [[seq, seq]],
          offset,
          length: text.length,
        });
    }
  const notes = historicalTools(markers.reverse());
  for (const m of messages) {
    if (m.role !== 'assistant' || m.offset || m.length !== speakers.get(m.messageId)?.length)
      continue;
    const note = notes.get(m.messageId);
    if (note) m.tools = note;
  }
  return messages;
}

// Walk back from the immutable acceptance. Only a replacement or a resumed
// attempt seals its predecessor. A handoff within an execution never does.
async function tail(
  db: Queryable,
  scope: Scope,
  id: string,
  from: number,
  to: number,
  executionId: string,
  signal: AbortSignal,
) {
  const segments: Message[][] = [];
  let markers: Marker[] = [];
  let groups: { seq: number; events: Speech[] }[] = [];
  let later: Entry | undefined;
  let cutoff: Position | null = null;
  for await (const { seq, entry } of records(db, scope, id, from, to, signal, true)) {
    const state = entry.state;
    if (!later) {
      valid(
        state.executionId === executionId &&
          ['accepted', 'replace', 'continue'].includes(entry.type),
      );
    } else if (later.state.executionId !== state.executionId) {
      if (later.type === 'replace') {
        valid(later.command.turnSeq === state.turnSeq && later.state.turnSeq === seq + 1);
      } else
        valid(
          later.type === 'continue' &&
            state.status === 'interrupted' &&
            later.state.turnSeq === state.turnSeq &&
            isDeepStrictEqual(later.state.position, state.position),
        );
      valid(
        seq + 1 === to ||
          !cutoff ||
          cutoff.seq > seq + 1 ||
          isDeepStrictEqual(cutoff, later.state.position),
      );
      segments.push(project(later, groups, markers));
      markers = [];
      groups = [];
      cutoff = later.type === 'replace' ? later.command.position : state.position;
      valid(!cutoff || cutoff.seq <= seq);
    } else
      valid(later.state.turnSeq === state.turnSeq && later.type !== 'replace' && seq + 1 !== to);
    if (seq === from) {
      valid(
        from === 0
          ? entry.type === 'accepted' && entry.instanceId === scope.instanceId
          : entry.type === 'replace' || entry.type === 'continue',
      );
      valid(!cutoff || cutoff.seq > from || isDeepStrictEqual(cutoff, state.position));
      segments.push(project(entry, groups, markers));
    } else if (cutoff) {
      if (seq === cutoff.seq) valid(entry.type === 'output');
      if (entry.type === 'output') {
        valid(entry.executionId === state.executionId);
        // Settlements may follow the last displayed character. Keep only
        // correlation markers beyond the cutoff, never text or action data.
        for (let i = entry.events.length - 1; i >= 0; i--) {
          const e = entry.events[i];
          if (e.type === 'text') {
            const displayed =
              seq < cutoff.seq ||
              (seq === cutoff.seq &&
                (i < cutoff.event || (i === cutoff.event && cutoff.offset === e.text.length)));
            if (e.text) markers.push({ type: 'text', messageId: e.messageId, displayed });
          } else if (
            e.type !== 'action' &&
            e.type !== 'whiteboard_base' &&
            e.type !== 'whiteboard_edit' &&
            e.type !== 'whiteboard_panel' &&
            e.type !== 'cue_user' &&
            e.type !== 'generated' &&
            e.type !== 'step_end'
          )
            markers.push(e);
        }
        let events = seq <= cutoff.seq ? entry.events : [];
        if (seq === cutoff.seq) {
          const { event, offset } = cutoff;
          const last = events[event];
          valid(
            last?.type === 'text' &&
              Number.isSafeInteger(offset) &&
              offset >= 0 &&
              offset <= last.text.length,
          );
          events = [...events.slice(0, event), { ...last, text: last.text.slice(0, offset) }];
        }
        const speech = events.filter(
          (e): e is Speech => e.type === 'text' || e.type === 'agent_start',
        );
        if (speech.length) groups.push({ seq, events: speech });
      }
    }
    later = entry;
  }
  return segments.reverse().flat();
}

function forSummary(m: Message) {
  return m.role === 'assistant' && m.tools ? m.text + '\n' + m.tools : m.text;
}

export type HistoryModel = Pick<
  PreparedTurn,
  'languageModel' | 'contextWindow' | 'maxOutputTokens' | 'thinkingConfig'
>;

// Keep the last twelve original messages independently of the Director cut.
// The cut is an index in the sealed projection, never a Pi session UUID.
async function compact(
  messages: Message[],
  current: Message[],
  prior: Checkpoint | undefined,
  model: HistoryModel,
  signal: AbortSignal,
) {
  const window = model.contextWindow ?? 128_000;
  valid(Number.isSafeInteger(window) && window > 0);
  // Soft batching target vs conservative room for raw text. Leave at
  // least half the context for prompts, tools and generation.
  const room = Math.min(Math.floor(window / 2), window - (model.maxOutputTokens ?? 0));
  const budget = Math.min(32 * 1024, Math.floor(window / 2));
  const start = prior?.summarized ?? 0;
  let cut = start;
  let size = 0;
  for (let i = messages.length - 1; i >= start; i--) {
    size += Buffer.byteLength(forSummary(messages[i]));
    if (size > budget) {
      cut = i + 1;
      break;
    }
  }
  let summary = prior?.summary;
  if (cut > start) {
    // Amortize summarization across subsequent admissions.
    cut = Math.max(cut, messages.length - CHILD_WINDOW);
    const stream = createCallLlmStreamFn({
      languageModel: model.languageModel,
      thinkingConfig: model.thinkingConfig,
      maxOutputTokens: model.maxOutputTokens,
      abortSignal: signal,
      source: 'pi-chat-director',
    });
    let batch = '';
    async function flush() {
      signal.throwIfAborted();
      summary = await summarizeRevealed(
        stream,
        window,
        [{ role: 'user', content: batch, timestamp: Date.now() }],
        summary,
        signal,
      );
      batch = '';
    }
    try {
      for (const message of messages.slice(start, cut)) {
        const speaker = message.role === 'user' ? 'Learner' : 'Speaker ' + message.agentId;
        const text = message.text;
        // Split long individual replies too. A successful Pi cut can otherwise
        // leave the entire oversized final message in the retained context.
        for (let i = 0; i < text.length; ) {
          let end = Math.min(text.length, i + Math.max(1, Math.floor(budget / 4)));
          if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end++;
          const part = speaker + ': ' + text.slice(i, end) + '\n';
          if (batch && Buffer.byteLength(batch + part) > budget) await flush();
          batch += part;
          i = end;
        }
        if (message.role === 'assistant' && message.tools) {
          // Never split a call from its result across summary requests.
          const note = speaker + ': ' + message.tools + '\n';
          if (batch && Buffer.byteLength(batch + note) > budget) await flush();
          batch += note;
        }
      }
      if (batch) await flush();
    } catch (error) {
      signal.throwIfAborted();
      const raw = messages
        .slice(start)
        .concat(current)
        .reduce(
          (total, m) => total + Buffer.byteLength(forSummary(m)),
          Buffer.byteLength(prior?.summary ?? ''),
        );
      if (raw > room || error instanceof Unavailable) throw error;
      // Discard even successful partial batches. The existing summary still
      // covers exactly the old prefix, and authorization is checked again below.
      summary = prior?.summary;
      cut = start;
    }
  }
  const drop = Math.min(cut, Math.max(0, messages.length - CHILD_WINDOW));
  return { summary, summarized: cut - drop, recent: messages.slice(drop), changed: cut > start };
}

export async function readHistory(
  provider: Provider,
  scope: Scope,
  acceptedSeq: number,
  executionId: string,
  model: HistoryModel,
  signal: AbortSignal,
): Promise<Pick<PreparedTurn, 'messages' | 'confirmedSummary' | 'currentQuestionId'>> {
  async function authorize(tx: Queryable) {
    const turn = await lockedTurn(tx, scope);
    if (turn.expired || turn.state.status !== 'running' || turn.state.executionId !== executionId)
      throw new Unavailable();
    return turn;
  }
  signal.throwIfAborted();
  const { id, state } = await provider.withTransaction(authorize);
  const ref = state.historySeq;
  let prior: Checkpoint | undefined;
  const messages: Message[] = [];
  if (ref != null) {
    const entry = (await at(provider.pool, scope, id, ref)).payload as Entry;
    valid(entry.type === 'checkpoint' && entry.state.historySeq === ref && entry.version === 1);
    prior = entry.history;
    valid(
      Number.isSafeInteger(prior.replayFrom) &&
        prior.replayFrom >= 0 &&
        prior.replayFrom <= acceptedSeq &&
        prior.replayFrom < ref &&
        Number.isSafeInteger(prior.summarized) &&
        prior.summarized >= 0 &&
        prior.summarized <= prior.recent.length &&
        (prior.summarized === 0 || !!prior.summary),
    );
    for (const source of prior.recent) {
      valid(
        Number.isSafeInteger(source.turnSeq) &&
          source.turnSeq >= 0 &&
          source.turnSeq < prior.replayFrom &&
          (source.role === 'user' ||
            (source.role === 'assistant' &&
              source.spans.length > 0 &&
              source.spans.every(
                ([lo, hi]) =>
                  Number.isSafeInteger(lo) &&
                  Number.isSafeInteger(hi) &&
                  lo > source.turnSeq &&
                  hi >= lo &&
                  hi < prior!.replayFrom,
              ))),
      );
      messages.push(await restore(provider.pool, scope, id, source, signal));
    }
  }
  const from = prior?.replayFrom ?? 0;
  const fresh = await tail(provider.pool, scope, id, from, acceptedSeq, executionId, signal);
  // A continue has a new acceptance seq but still belongs to the original
  // question. Replay that open turn intact, outside the sealed prefix.
  // The first turn may be a discussion without a learner message.
  const boundary =
    state.turnSeq === 0
      ? 0
      : fresh.findIndex((m) => m.role === 'user' && m.turnSeq === state.turnSeq);
  valid(boundary >= 0);
  const current = fresh.splice(boundary);
  const result = await compact(messages.concat(fresh), current, prior, model, signal);
  const { summary, summarized, recent } = result;
  await provider.withTransaction(async (tx) => {
    signal.throwIfAborted();
    const turn = await authorize(tx);
    if (turn.state.historySeq !== ref) throw new Unavailable();
    if (result.changed || state.turnSeq - from >= PAGE) {
      let bytes = 0;
      const history: Checkpoint = {
        replayFrom: state.turnSeq,
        ...(summary ? { summary } : {}),
        summarized,
        recent: recent.map((m) => {
          const { text, ...source } = m;
          const length = Buffer.byteLength(JSON.stringify(text));
          if (bytes + length > INLINE_BYTES) return source;
          bytes += length;
          return m;
        }),
      };
      // A checkpoint is optional. Many tiny messages or fragmented spans
      // can exceed the record limit even when no summary is warranted.
      if (Buffer.byteLength(JSON.stringify(history)) > 60 * 1024) return;
      turn.state.historySeq = turn.seq + 1;
      await appendLocked(tx, turn, randomUUID(), { type: 'checkpoint', history });
      signal.throwIfAborted();
    }
  });
  recent.push(...current);
  return {
    currentQuestionId: current.some((m) => m.role === 'user') ? 'turn-' + state.turnSeq : null,
    messages: recent.map((m) => ({
      id: m.role === 'user' ? 'turn-' + m.turnSeq : m.executionId + '-' + m.messageId,
      role: m.role,
      ...(m.role === 'assistant' ? { metadata: { agentId: m.agentId } } : {}),
      parts: [
        { type: 'text', text: m.text },
        ...(m.role === 'assistant' && m.tools ? [{ type: 'text' as const, text: m.tools }] : []),
      ],
    })),
    confirmedSummary: summary ? { text: summary, skip: summarized } : undefined,
  };
}
