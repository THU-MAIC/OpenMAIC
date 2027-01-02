import {
  readFrames,
  type ClassroomChatAction as Action,
  type ClassroomChatEvent as Event,
  type ClassroomChatFragment as Fragment,
  type ClassroomChatPosition as Position,
  type ClassroomChatSnapshot as Snapshot,
  type ClassroomChatStreamFrame as Frame,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';

export type Source = Pick<Position, 'seq' | 'event'>;
export type Item = Action | Fragment;
export type Edit = Extract<Action, { kind: 'whiteboard_edit' }>;

export function order(a: Source, b: Source) {
  return a.seq - b.seq || a.event - b.event;
}

export function ahead(a: Position | null, b: Position | null) {
  return a !== null && (!b || (order(a, b) || a.offset - b.offset) > 0);
}

export function prefix(fragments: Fragment[], cutoff: Position | null) {
  const visible: Fragment[] = [];
  if (cutoff) {
    for (const f of fragments) {
      if (order(f, cutoff) < 0) visible.push(f);
      else {
        if (!order(f, cutoff) && cutoff.offset)
          visible.push({ ...f, text: f.text.slice(0, cutoff.offset) });
        break;
      }
    }
  }
  return visible;
}

// A publication or confirmation can be the first sight of an edit on a clipped
// replay. Receipt delivery and the public stream need not arrive in that order.
export function mergeAction(actions: Action[], action: Action) {
  const index = actions.findIndex((a) => !order(a, action));
  if (index < 0) {
    actions.push(action);
    return;
  }
  const previous = actions[index];
  if (
    previous.kind === 'whiteboard_edit' &&
    previous.publication &&
    (previous.publication.confirmation || action.kind !== 'whiteboard_edit' || !action.publication)
  )
    return;
  actions[index] = action;
}

export function applyChange(turn: Snapshot, change: Extract<Event, { type: 'turn' }>) {
  turn.status = change.status;
  turn.controlSeq = change.controlSeq;
  // A local progress receipt can already be ahead of this event.
  if (ahead(change.position, turn.position)) turn.position = change.position;
  if (change.outcome) turn.outcome = change.outcome;
  for (const f of change.fragments) turn.fragments.push(f);
  for (const action of change.actions ?? []) mergeAction((turn.actions ??= []), action);
  turn.seq = change.seq;
}

export function clip(turn: Snapshot, cutoff: Position | null, keepBase = true) {
  turn.fragments = prefix(turn.fragments, cutoff);
  turn.position = cutoff;
  turn.actions = turn.actions?.filter(
    (a) =>
      (keepBase && a.kind === 'whiteboard_base') || (a.kind === 'whiteboard_edit' && a.publication),
  );
  delete turn.outcome;
}

export type PastTurn = Pick<Snapshot, 'turnSeq' | 'fragments' | 'actions'> &
  (
    | { kind: 'question'; question: string }
    | { kind: 'discussion'; sceneId: string; discussionActionId: string }
  );

// A separate, on-demand read. Never feed historical cues or effects to the player.
export async function readEarlierTurns(
  client: RuntimeClient,
  current: Snapshot,
  signal: AbortSignal,
) {
  const past: PastTurn[] = [];
  if (current.turnSeq === 1) return past;
  const stream = await client.streamClassroomChatEvents(
    { id: current.id, afterSeq: 0 },
    { signal },
  );
  let turn: Snapshot | undefined;
  for await (const event of readFrames<Frame>(stream)) {
    if (event.type === 'caught_up' || event.type === 'resync' || event.id !== current.id) break;
    if (event.type === 'turn_started') {
      if (turn) {
        clip(turn, event.previousPosition, false);
        const { turnSeq, fragments, actions } = turn;
        const topic =
          turn.kind === 'question'
            ? { kind: turn.kind, question: turn.question }
            : {
                kind: turn.kind,
                sceneId: turn.sceneId,
                discussionActionId: turn.discussionActionId,
              };
        past.push({ ...topic, turnSeq, fragments, actions });
      }
      if (event.turnSeq === current.turnSeq) return past;
      turn = {
        ...event,
        courseId: current.courseId,
        position: null,
        status: 'running',
        fragments: [],
      };
    } else if (turn && turn.turnSeq === event.turnSeq && event.seq > turn.seq) {
      if (turn.status === 'interrupted' && event.status === 'running')
        clip(turn, event.position, false);
      applyChange(turn, event);
      if (event.status === 'stopped') clip(turn, event.position);
    }
  }
  throw new Error('Incomplete classroom history');
}
