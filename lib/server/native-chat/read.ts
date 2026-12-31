import type {
  ClassroomChatAction,
  ClassroomChatEvent,
  ClassroomChatFragment,
  ClassroomChatOutcome,
  ClassroomChatSnapshot,
  ClassroomChatStreamFrame,
} from '@/runtime/contract';
import { NATIVE_CHAT_KIND, NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
import { normalizeCueUserOptions } from '@/lib/chat/cue-user-options';
import type { TurnEvent } from './events';
import { records, type Entry } from './revealed-history';
import { inspectTurn } from './turn-control';
import {
  turnExpired,
  Unavailable,
  type Provider,
  type Scope,
  type State,
  type Position,
} from './turn-log';

type Head = { seq: number; state: State; ms: number };
type Output = Extract<ClassroomChatEvent, { type: 'turn' }>;
type Opening = Extract<ClassroomChatEvent, { type: 'turn_started' }>;
export type Delivery = { frame: ClassroomChatStreamFrame; executionId?: string };

function position(p: Position | null) {
  return p && { seq: p.seq + 1, event: p.event, offset: p.offset };
}

function versions(state: State) {
  return { turnSeq: state.turnSeq + 1, controlSeq: state.controlSeq + 1 };
}

function topic(entry: Entry) {
  if (entry.type === 'accepted' && entry.selection?.discussionActionId) {
    const { sceneId, discussionActionId } = entry.selection;
    return { kind: 'discussion' as const, sceneId, discussionActionId };
  }
  if (entry.type !== 'accepted' && entry.type !== 'replace') throw new Unavailable();
  return {
    kind: 'question' as const,
    question: entry.type === 'accepted' ? entry.question : entry.command.question,
  };
}

function opening(
  entry: Entry,
  base: Pick<Opening, 'phase' | 'id' | 'seq' | 'turnSeq' | 'controlSeq'>,
): Opening {
  const content = topic(entry);
  if (content.kind === 'discussion')
    return { ...base, ...content, type: 'turn_started', previousPosition: null };
  return {
    ...base,
    ...content,
    type: 'turn_started',
    previousPosition: entry.type === 'replace' ? position(entry.command.position) : null,
  };
}

function playbackOutcome(
  event: Extract<TurnEvent, { type: 'generated' }>,
  source: { seq: number; event: number },
): ClassroomChatOutcome | undefined {
  const { endReason, teachingAgentFailedOrEmpty, agentHadContent, cue } = event;
  const base = { ...source, teachingAgentFailedOrEmpty };
  if (event.sessionClosed) {
    const known =
      endReason === 'user_goodbye' ||
      endReason === 'user_done' ||
      endReason === 'back_to_lesson' ||
      endReason === 'lesson_complete';
    return { ...base, kind: 'soft_close', ...(known ? { endReason } : {}) };
  }
  // A pre-outcome record does not indicate whether any agent answered.
  if (agentHadContent === undefined) return;
  if (!agentHadContent) return { ...base, kind: 'no_response' };
  if (!cue) return { ...base, kind: 'completed' };
  const options = normalizeCueUserOptions(cue.options);
  return {
    ...base,
    kind: 'wait',
    ...(cue.fromAgentId ? { fromAgentId: cue.fromAgentId } : {}),
    ...(options ? { options } : {}),
  };
}

// Publication and confirmation update the original action, not the SSE cursor
// of that action. Never expose a tool payload or a private board identifier.
function project(entry: Entry, seq: number) {
  const fragments: ClassroomChatFragment[] = [];
  const actions: ClassroomChatAction[] = [];
  let outcome: ClassroomChatOutcome | undefined;
  if (entry.type === 'output') {
    entry.events.forEach((e, event) => {
      const source = { seq: seq + 1, event };
      if (e.type === 'whiteboard_base' || e.type === 'whiteboard_edit')
        actions.push({ ...source, kind: e.type });
      if (e.type === 'whiteboard_panel')
        actions.push({ ...source, kind: e.type, effect: e.effect });
      if (e.type === 'generated') outcome = playbackOutcome(e, source);
      if (e.type === 'action' && e.data.actionName === 'spotlight' && e.sceneId) {
        const { elementId, dimOpacity } = e.data.params;
        if (typeof elementId === 'string' && elementId.length) {
          actions.push({
            ...source,
            kind: 'spotlight',
            sceneId: e.sceneId,
            elementId,
            ...(typeof dimOpacity === 'number' && Number.isFinite(dimOpacity)
              ? { dimOpacity }
              : {}),
          });
        }
      }
      if (e.type === 'text') {
        if (!e.agentId) throw new Unavailable();
        fragments.push({ ...source, messageId: e.messageId, agentId: e.agentId, text: e.text });
      }
    });
  } else if (entry.type === 'whiteboard_published') {
    const { seq: record, event } = entry.source;
    actions.push({
      kind: 'whiteboard_edit',
      seq: record + 1,
      event,
      publication: { publicationSeq: seq + 1 },
    });
  } else if (entry.type === 'progress' && entry.command.frame) {
    const source = entry.state.confirmedEdit;
    if (!source) throw new Unavailable();
    const { publicationSeq, kind: confirmation } = entry.command.frame;
    actions.push({
      kind: 'whiteboard_edit',
      seq: source.seq + 1,
      event: source.event,
      publication: { publicationSeq, confirmation },
    });
  }
  return { fragments, actions, outcome };
}

function retain(action: ClassroomChatAction, keepBase: boolean) {
  return (
    (action.kind === 'whiteboard_edit' && !!action.publication) ||
    (keepBase && action.kind === 'whiteboard_base')
  );
}

// Projected sequences are one-based, stored positions are zero-based.
function beforePosition(source: { seq: number; event: number }, p: Position) {
  return source.seq < p.seq + 1 || (source.seq === p.seq + 1 && source.event < p.event);
}

// Apply a confirmed display boundary in place. Offsets count UTF-16 code units.
function trim(text: ClassroomChatFragment[], p: Position | null) {
  while (text.length) {
    const f = text[text.length - 1]!;
    if (p) {
      if (beforePosition(f, p)) return;
      if (f.seq === p.seq + 1 && f.event === p.event && p.offset > 0) {
        f.text = f.text.slice(0, p.offset);
        return;
      }
    }
    text.pop();
  }
}

export function classroomReader(provider: Provider, scope: Scope) {
  const { stageId, learnerKey, instanceId: id } = scope;
  const sessionId = NATIVE_CHAT_PREFIX + id;
  const db = provider.pool;
  async function head(): Promise<Head> {
    const { rows } = await db.query<{ seq: string; state: State; ms: string }>(
      `SELECT r.seq,r.data->'payload'->'state' AS state,
              floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms
         FROM runtime_sessions s JOIN runtime_records r ON r.session_id=s.id
         JOIN stage_meta m ON m.stage_id=s.stage_id AND m.deleted_at IS NULL
        WHERE s.id=$1 AND s.learner_key=$2 AND s.stage_id=$3 AND s.kind=$4 AND s.status='active'
        ORDER BY r.seq DESC LIMIT 1`,
      [sessionId, learnerKey, stageId, NATIVE_CHAT_KIND],
    );
    if (!rows[0]?.state) throw new Unavailable();
    return { seq: Number(rows[0].seq), state: rows[0].state, ms: Number(rows[0].ms) };
  }
  async function current() {
    const tail = await head();
    if (turnExpired(tail.state, tail.ms, learnerKey)) {
      // Recheck under the existing lock only on suspected expiry.
      await inspectTurn(provider, scope);
      return head();
    }
    return tail;
  }
  async function snapshot(tail: Head, signal: AbortSignal): Promise<ClassroomChatSnapshot> {
    const { state, seq } = tail;
    let content: ReturnType<typeof topic> | undefined;
    const text: ClassroomChatFragment[] = [];
    let outcome: ClassroomChatOutcome | undefined;
    const bySource = new Map<string, ClassroomChatAction>();
    const clip = (keepBase: boolean) => {
      for (const [key, action] of bySource) if (!retain(action, keepBase)) bySource.delete(key);
    };
    let previous: State['status'] | undefined;
    for await (const item of records(db, scope, sessionId, state.turnSeq, seq, signal)) {
      const { entry } = item;
      if (!content) content = topic(entry);
      if (entry.type === 'continue' && previous === 'interrupted') {
        trim(text, entry.state.position);
        clip(false);
      }
      const { fragments, actions, outcome: result } = project(entry, item.seq);
      if (result && state.status === 'generated' && entry.state.executionId === state.executionId)
        outcome = result;
      text.push(...fragments);
      for (const action of actions) bySource.set(action.seq + ':' + action.event, action);
      previous = entry.state.status;
    }
    if (!content) throw new Unavailable();
    if (state.status === 'stopped') {
      trim(text, state.position);
      clip(true);
    }
    return {
      id,
      courseId: stageId,
      seq: seq + 1,
      ...versions(state),
      ...content,
      status: state.status,
      position: position(state.position),
      fragments: text,
      ...(outcome ? { outcome } : {}),
      ...(bySource.size ? { actions: [...bySource.values()] } : {}),
    };
  }

  // Pin the initial window until every public frame (including caught_up) fits. The
  // cursor counts consumed records, including gaps left by private entries.
  function follow(from: number, initial: Head, signal: AbortSignal) {
    let cursor = from,
      backlog = true;
    async function read(emit: (delivery: Delivery) => boolean): Promise<void> {
      const window = backlog ? initial : await current();
      const phase = backlog ? 'backlog' : 'live';
      for await (const { entry, seq } of records(
        db,
        scope,
        sessionId,
        cursor,
        window.seq,
        signal,
      )) {
        const { state, type } = entry;
        const base = { id, seq: seq + 1, ...versions(state), phase } as const;
        if (type === 'accepted' || type === 'replace') {
          if (!emit({ frame: opening(entry, base) })) return;
        } else if (type !== 'heartbeat' && type !== 'checkpoint') {
          const { fragments: text, actions, outcome } = project(entry, seq);
          if (
            type !== 'output' ||
            text.length ||
            actions.length ||
            entry.events.some((e) => e.type === 'generated')
          ) {
            const frame: Output = {
              ...base,
              type: 'turn',
              status: state.status,
              position: position(state.position),
              fragments: text,
              ...(outcome ? { outcome } : {}),
              ...(actions.length ? { actions } : {}),
            };
            if (!emit({ frame, executionId: state.executionId })) return;
          }
        }
        cursor = seq + 1;
      }
      if (backlog && !emit({ frame: { type: 'caught_up', from, seq: cursor } })) return;
      // A commit can precede LISTEN or race a full batch. Catch it without waiting for the poll.
      if (backlog) {
        backlog = false;
        await read(emit);
      }
    }
    return read;
  }

  // Pending output can be overtaken by a stop, replacement or resumed
  // execution while a slow socket drains. Only the first such cutoff matters.
  let boundary: { through: number; keepBase?: boolean; position?: Position | null } | undefined;
  async function deliver(
    { frame, executionId }: Delivery,
    signal: AbortSignal,
    check: () => Promise<void>,
    retry = true,
  ): Promise<{ frame: ClassroomChatStreamFrame; done: boolean }> {
    const tail = await head();
    // A trailing publication is now a public update, even after generation.
    const done =
      (frame.type === 'caught_up' || ('phase' in frame && frame.phase === 'live')) &&
      frame.seq === tail.seq + 1 &&
      tail.state.status !== 'running';
    if (
      frame.type !== 'turn' ||
      (!frame.fragments.length && !frame.actions?.length && !frame.outcome)
    )
      return { frame, done };
    if (
      !boundary ||
      boundary.through < frame.seq ||
      (boundary.position === undefined && boundary.through < tail.state.controlSeq)
    ) {
      const start = Math.max(frame.seq, (boundary?.through ?? -1) + 1);
      const through = tail.state.controlSeq;
      if (through < frame.seq) return { frame, done };
      boundary = { through };
      for await (const { entry, seq } of records(db, scope, sessionId, start, through, signal)) {
        if (
          entry.type === 'replace' ||
          entry.type === 'stop' ||
          entry.type === 'leave' ||
          (entry.type === 'continue' && entry.state.executionId !== executionId)
        ) {
          boundary = {
            through: seq,
            keepBase: entry.type === 'stop' || entry.type === 'leave',
            position: entry.type === 'replace' ? entry.command.position : entry.state.position,
          };
          break;
        }
      }
      // A long look-ahead can outlive the access check that released this frame.
      await check();
      if (boundary.position === undefined && (await head()).state.controlSeq > through) {
        // A handoff can be followed by a stop during the scan itself.
        if (!retry) throw new Unavailable();
        return deliver({ frame, executionId }, signal, check, false);
      }
    }
    const { position: cutoff, keepBase } = boundary;
    if (cutoff !== undefined) {
      delete frame.outcome;
      trim(frame.fragments, cutoff);
      if (frame.actions) {
        // Advancing the text cutoff requires confirmation of preceding edits.
        // Keep their coordinates in order, with publication and confirmation at their own cursors.
        frame.actions = frame.actions.filter(
          (a) =>
            retain(a, !!keepBase) ||
            (a.kind === 'whiteboard_edit' && cutoff !== null && beforePosition(a, cutoff)),
        );
        if (!frame.actions.length) delete frame.actions;
      }
    }
    return { frame, done };
  }
  return { current, head, snapshot, follow, deliver, sessionId };
}
