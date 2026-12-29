import type {
  ClassroomChatEvent,
  ClassroomChatFragment,
  ClassroomChatSnapshot,
  ClassroomChatStreamFrame,
} from '@/runtime/contract';
import { NATIVE_CHAT_KIND, NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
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

function fragments(entry: Entry, seq: number) {
  const visible: ClassroomChatFragment[] = [];
  if (entry.type === 'output')
    entry.events.forEach((e, event) => {
      if (e.type !== 'text') return;
      if (!e.agentId) throw new Unavailable();
      visible.push({
        seq: seq + 1,
        event,
        messageId: e.messageId,
        agentId: e.agentId,
        text: e.text,
      });
    });
  return visible;
}

// Apply a confirmed display boundary in place. Offsets count UTF-16 code units.
function trim(text: ClassroomChatFragment[], p: Position | null) {
  while (text.length) {
    const f = text[text.length - 1]!;
    if (p) {
      if (f.seq < p.seq + 1 || (f.seq === p.seq + 1 && f.event < p.event)) return;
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
    let previous: State['status'] | undefined;
    for await (const item of records(db, scope, sessionId, state.turnSeq, seq, signal)) {
      const { entry } = item;
      if (!content) content = topic(entry);
      if (entry.type === 'continue' && previous === 'interrupted') trim(text, entry.state.position);
      text.push(...fragments(entry, item.seq));
      previous = entry.state.status;
    }
    if (!content) throw new Unavailable();
    if (state.status === 'stopped') trim(text, state.position);
    return {
      id,
      courseId: stageId,
      seq: seq + 1,
      ...versions(state),
      ...content,
      status: state.status,
      position: position(state.position),
      fragments: text,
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
        } else if (
          type !== 'heartbeat' &&
          type !== 'checkpoint' &&
          type !== 'whiteboard_published'
        ) {
          const text = fragments(entry, seq);
          if (
            type !== 'output' ||
            text.length ||
            entry.events.some((e) => e.type === 'generated')
          ) {
            const frame: Output = {
              ...base,
              type: 'turn',
              status: state.status,
              position: position(state.position),
              fragments: text,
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
  let boundary: { through: number; position?: Position | null } | undefined;
  async function deliver(
    { frame, executionId }: Delivery,
    signal: AbortSignal,
    check: () => Promise<void>,
    retry = true,
  ): Promise<{ frame: ClassroomChatStreamFrame; done: boolean }> {
    const tail = await head();
    // Only trailing private publications may overtake the last public frame
    // without producing another frame to close the stream.
    const { publication } = tail.state;
    const through = publication?.seq === tail.seq ? publication.after : tail.seq;
    const done =
      (frame.type === 'caught_up' || ('phase' in frame && frame.phase === 'live')) &&
      frame.seq >= through + 1 &&
      tail.state.status !== 'running';
    if (frame.type !== 'turn' || !frame.fragments.length) return { frame, done };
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
    if (boundary.position !== undefined) trim(frame.fragments, boundary.position);
    return { frame, done };
  }
  return { current, head, snapshot, follow, deliver, sessionId };
}
