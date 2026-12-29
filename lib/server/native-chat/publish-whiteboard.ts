import { randomUUID } from 'node:crypto';
import { RuntimeSessionExistsError } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/runtime/pg';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { withRuntimeStorageSharedLock } from '@/lib/utils/chat-storage-lock';
import {
  commitBoardEdit,
  prepareBoardEdit,
  PublicationConflict,
  type BoardBase,
} from './publication-board';
import type { TurnEvent } from './events';
import { records, type Entry } from './revealed-history';
import {
  acceptChatCommand,
  appendLocked,
  at,
  lockCommandTurn,
  clock,
  turnExpired,
  TurnConflict,
  Unavailable,
  type Provider,
  type Scope,
  type Locked,
} from './turn-log';

type Source = { seq: number; event: number };
type Publish = Source & {
  instanceId: string;
  stageId: string;
  controllerId: string;
  commandId: string;
  turnSeq: number;
  controlSeq: number;
};
export type Published = {
  framePin: string;
  boardSeq: number;
  sessionId: string;
  digest: BoardBase['digest'];
  source: Source;
  operationId: string;
  executionId: string;
  type: 'whiteboard_published';
};

type Candidate = {
  edit: Extract<TurnEvent, { type: 'whiteboard_edit' }>;
  previous?: Published;
  turn: Locked;
  source: Source;
};

async function lookup(
  tx: Queryable,
  scope: Scope,
  turn: Locked,
  source: Source,
): Promise<Candidate | { replay: number }> {
  const { state, id } = turn;
  const { seq, event } = source;
  if (seq <= state.turnSeq || seq > turn.seq) throw new TurnConflict();
  const output = (await at(tx, scope, id, seq)).payload as Entry;
  if (output.type !== 'output' || output.executionId !== state.executionId)
    throw new TurnConflict();
  const edit = output.events[event];
  if (edit?.type !== 'whiteboard_edit') throw new TurnConflict();

  let previous: Published | undefined;
  const last = state.publication?.seq;
  if (last !== undefined) {
    previous = (await at(tx, scope, id, last)).payload as Published;
    if (previous.type !== 'whiteboard_published' || previous.executionId !== state.executionId)
      throw new TurnConflict();
    if (previous.source.seq === seq && previous.source.event === event) {
      if (previous.operationId !== edit.payload.operationId) throw new TurnConflict();
      return { replay: last };
    }
    if (
      previous.source.seq > seq ||
      (previous.source.seq === seq && previous.source.event > event)
    ) {
      // Another key can request an already committed edit after the board has
      // moved on. Recover that exact receipt without applying the payload again.
      const { rows } = await tx.query<{ seq: string }>(
        `SELECT seq FROM runtime_records WHERE session_id=$1 AND seq>$2 AND seq<=$3
          AND data->'payload' @> $4::jsonb LIMIT 1`,
        [
          id,
          seq,
          last,
          JSON.stringify({
            type: 'whiteboard_published',
            executionId: state.executionId,
            source,
            operationId: edit.payload.operationId,
          }),
        ],
      );
      if (!rows.length) throw new TurnConflict();
      return { replay: Number(rows[0].seq) };
    }
  }
  if (state.pendingDisplay !== undefined) throw new TurnConflict();
  return { edit, previous, turn, source };
}

// Read just the gap since the last published edit. An execution that resumed
// the same turn owns its own base and never inherits unpublished edits.
async function prepare(provider: Provider, scope: Scope, candidate: Candidate) {
  const { turn, source, edit, previous } = candidate;
  let base: BoardBase | undefined = previous && {
    basePin: previous.framePin,
    sessionId: previous.sessionId,
    lastSeq: previous.boardSeq,
    digest: previous.digest,
  };
  const start = previous?.source.seq ?? turn.state.turnSeq + 1;
  let reachedText = false;
  for await (const { entry, seq } of records(
    provider.pool,
    scope,
    turn.id,
    start,
    source.seq,
    new AbortController().signal,
    true,
  )) {
    if (entry.state.executionId !== turn.state.executionId) break;
    if (entry.type !== 'output') continue;
    const begin = seq === previous?.source.seq ? previous.source.event + 1 : 0;
    const end = seq === source.seq ? source.event : entry.events.length;
    for (let event = end - 1; event >= begin; event--) {
      const e = entry.events[event];
      if (!reachedText && e.type === 'text' && e.text.length) {
        const p = turn.state.position;
        if (p?.seq !== seq || p.event !== event || p.offset !== e.text.length)
          throw new TurnConflict();
        reachedText = true;
      }
      if (e.type === 'whiteboard_edit') throw new TurnConflict();
      if (e.type === 'whiteboard_base') {
        if (base) throw new TurnConflict();
        base = e;
      }
    }
    if (!previous && base && reachedText) break;
  }
  if (!base) throw new TurnConflict();
  return prepareBoardEdit(provider, scope, base, edit.payload);
}

// Internal publication only. A committed edit identifies a frame, not a
// playback acknowledgement. No drawing data comes from the caller.
export async function publishWhiteboardEdit(
  provider: Provider,
  principal: OwnerPrincipal,
  input: Publish,
) {
  const { stageId, instanceId, commandId, controllerId, turnSeq, controlSeq, seq, event } = input;
  if (
    ![commandId, controllerId].every(
      (id) => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id),
    ) ||
    ![seq, event, turnSeq, controlSeq].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    throw new Unavailable();
  const source = { seq, event };
  const scope = { stageId, learnerKey: principal.ownerId, instanceId };
  const command = {
    key: commandId,
    action: 'publish_whiteboard',
    target: instanceId,
    request: { courseId: stageId, turnSeq, controlSeq, source },
  };
  const authorize = () => authorizeCourseRead(provider.pool, principal, stageId);
  const need = new Error('Prepare whiteboard outside the write transaction');
  let candidate: Candidate | undefined;
  let ready: Awaited<ReturnType<typeof prepare>> | TurnConflict | undefined;

  async function apply(tx: Queryable) {
    const turn = await lockCommandTurn(tx, scope);
    const { state } = turn;
    if (
      state.controllerId !== controllerId ||
      state.controlSeq !== controlSeq ||
      state.turnSeq !== turnSeq
    )
      throw new PublicationConflict('stale_control');
    if (turn.expired || !['running', 'generated'].includes(state.status)) throw new TurnConflict();
    const item = await lookup(tx, scope, turn, source);
    if ('replay' in item) return { id: instanceId, seq: item.replay };
    if (!candidate) {
      candidate = item;
      throw need;
    }
    if (
      !ready ||
      state.executionId !== candidate.turn.state.executionId ||
      state.publication?.seq !== candidate.turn.state.publication?.seq ||
      item.edit.payload.operationId !== candidate.edit.payload.operationId
    )
      throw new TurnConflict();
    if (ready instanceof TurnConflict) throw ready;
    const result = await commitBoardEdit(tx, scope, ready);
    // The board lock can outlast a running writer's lease. Roll back both
    // effects if it expired while this transaction held the chat lock.
    if (state.status === 'running' && turnExpired(state, await clock(tx), scope.learnerKey))
      throw new TurnConflict();
    state.pendingDisplay = turn.seq + 1;
    state.publication = {
      seq: turn.seq + 1,
      after: state.publication?.seq === turn.seq ? state.publication.after : turn.seq,
    };
    const saved = await appendLocked(tx, turn, randomUUID(), {
      type: 'whiteboard_published',
      executionId: state.executionId,
      source,
      operationId: ready.payload.operationId,
      ...result,
    });
    return { id: instanceId, seq: saved.seq };
  }

  let raced = false;
  for (;;) {
    await authorize();
    try {
      const receipt = await withRuntimeStorageSharedLock(() =>
        acceptChatCommand(provider, scope, command, apply, principal),
      );
      await authorize();
      return receipt;
    } catch (error) {
      if (error === need && candidate) {
        // A concurrent publication may have advanced the board while we
        // prepared it. Recheck both kinds of replay before refusing a conflict.
        try {
          ready = await prepare(provider, scope, candidate);
        } catch (cause) {
          if (!(cause instanceof TurnConflict)) throw cause;
          // Report the original cause only if the same unpublished edit still wins the checks.
          ready = cause;
        }
        continue;
      }
      if (error instanceof RuntimeSessionExistsError) {
        if (raced) throw new TurnConflict();
        raced = true;
        continue;
      }
      throw error;
    }
  }
}
