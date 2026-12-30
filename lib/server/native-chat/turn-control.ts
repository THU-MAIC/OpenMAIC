import type { Admission } from './admission';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Queryable } from '@openmaic/storage/runtime/pg';
import { abortable } from '@/lib/server/agent-runtime/abortable';
import { confirmFrame, type FrameConfirmation } from './whiteboard-frame';
import type { Entry } from './revealed-history';
import {
  appendLocked,
  interrupt,
  acceptChatCommand,
  clock,
  lockCommandTurn,
  at,
  initialState,
  lockedTurn,
  TurnConflict,
  Unavailable,
  type Provider,
  type Scope,
  type Locked,
  type Position,
} from './turn-log';
import { outputWriter } from './turn-writer';

export type Command = {
  commandId: string;
  controllerId: string;
  turnSeq: number;
  controlSeq: number;
} & (
  | { type: 'continue' }
  | { type: 'progress'; position: Position | null; frame?: FrameConfirmation }
  | { type: 'leave' | 'stop'; position: Position | null }
  | { type: 'replace'; position: Position | null; question: string }
);

// Used on attach and during follow. Neither path grants control or restarts work.
export function inspectTurn(provider: Provider, scope: Scope) {
  return provider.withTransaction(async (tx) => {
    const turn = await lockedTurn(tx, scope);
    if (turn.expired) await interrupt(tx, turn);
    return turn.state;
  });
}

async function validatePosition(tx: Queryable, scope: Scope, turn: Locked, next: Position | null) {
  const { position, turnSeq } = turn.state;
  if (next === null) {
    if (position) throw new TurnConflict();
    return true;
  }
  const { seq, event, offset } = next;
  if (![seq, event, offset].every((n) => Number.isSafeInteger(n) && n >= 0))
    throw new Unavailable();
  if (
    seq <= turnSeq ||
    seq > turn.seq ||
    (position &&
      (seq < position.seq ||
        (seq === position.seq &&
          (event < position.event || (event === position.event && offset < position.offset)))))
  )
    throw new TurnConflict();
  const record = await at(tx, scope, turn.id, seq);
  const payload = record.payload as Entry;
  if (payload.type !== 'output') throw new TurnConflict();
  const source = payload.events[event];
  if (
    // A resumed execution inherits the saved cutoff, never the previous buffer.
    (payload.executionId !== turn.state.executionId && !isDeepStrictEqual(next, position)) ||
    source?.type !== 'text' ||
    offset > source.text.length ||
    (offset > 0 &&
      offset < source.text.length &&
      /[\uD800-\uDBFF]/.test(source.text[offset - 1]) &&
      /[\uDC00-\uDFFF]/.test(source.text[offset]))
  )
    throw new TurnConflict();

  if (isDeepStrictEqual(next, position)) return true;
  if (turn.state.pendingDisplay !== undefined) return false;
  const last = payload.state.lastEdit;
  if (!last) return true;
  let required = last;
  if (last.seq === seq && last.event > event) {
    const prior = payload.events.slice(0, event).findLastIndex((e) => e.type === 'whiteboard_edit');
    const earlier = prior >= 0 ? { seq, event: prior } : payload.priorEdit;
    if (!earlier) return true;
    required = earlier;
  }
  const confirmed = turn.state.confirmedEdit;
  return (
    !!confirmed &&
    (confirmed.seq > required.seq ||
      (confirmed.seq === required.seq && confirmed.event >= required.event))
  );
}

class Expired extends Error {
  constructor(readonly executionId: string) {
    super('Expired Native execution');
  }
}
type Receipt = {
  id: string;
  seq: number;
  duplicate: boolean;
  writer?: ReturnType<typeof outputWriter>;
};

// Internal authenticated scope only. The controller identity comes from the
// host, never from a replay cursor. One command and its effects share one record.
export async function controlTurn(
  provider: Provider,
  input: Scope,
  intent: Command,
  admission?: Admission,
): Promise<Receipt> {
  const { instanceId, learnerKey, stageId } = input;
  const scope = { instanceId, learnerKey, stageId };
  const command = structuredClone(intent);
  const { commandId, controllerId, type } = command;
  if (
    ![commandId, controllerId].every((id) => /^[A-Za-z0-9_.:-]{1,128}$/.test(id)) ||
    !['stop', 'leave', 'progress', 'continue', 'replace'].includes(type) ||
    (type === 'replace' && !command.question.trim())
  )
    throw new Unavailable();
  const { turnSeq, controlSeq } = command;
  // Authorize the page on first acceptance. A retry from another page only reads the receipt.
  const selected = admission && type === 'replace' ? { selection: admission.selection } : {};
  const request = {
    ...selected,
    courseId: stageId,
    turnSeq,
    controlSeq,
    ...(type !== 'continue' ? { position: command.position } : {}),
    ...(type === 'progress' && command.frame ? { frame: command.frame } : {}),
    ...(type === 'replace' ? { question: command.question } : {}),
  };
  let superseded: string | undefined;
  let start: { executionId: string; leaseMs: number } | undefined;
  try {
    const receipt = await acceptChatCommand(
      provider,
      scope,
      { key: commandId, action: type, target: instanceId, request },
      async (tx) => {
        const turn = await lockCommandTurn(tx, scope);
        if (turn.expired) throw new Expired(turn.state.executionId);
        const { state } = turn;
        if (command.turnSeq !== state.turnSeq || command.controlSeq !== state.controlSeq)
          throw new TurnConflict();
        // A new page can ask a fresh question without resuming uncertain work.
        // It cannot attest to playback beyond the previous page's saved cutoff.
        if (controllerId !== state.controllerId && type !== 'continue') {
          if (type !== 'replace' || (state.status !== 'interrupted' && state.status !== 'stopped'))
            throw new TurnConflict();
        }
        const seq = turn.seq + 1;
        const resume = type === 'continue' && state.status === 'interrupted';
        if (state.status === 'stopped' && type !== 'replace') throw new TurnConflict();
        if (type !== 'continue') {
          const allowed = await validatePosition(tx, scope, turn, command.position);
          if (!allowed) {
            if (type !== 'stop' && type !== 'leave') throw new TurnConflict();
            // Stop must remain available, but seal only the last trusted prefix.
            command.position = state.position;
          }
          if (type === 'progress' && command.frame) {
            if (!isDeepStrictEqual(command.position, state.position)) throw new TurnConflict();
            await confirmFrame(tx, scope, turn, command.frame);
          }
          if (
            (state.status === 'stopped' || controllerId !== state.controllerId) &&
            !isDeepStrictEqual(command.position, state.position)
          )
            throw new TurnConflict();
          state.position = command.position;
        }
        if (type !== 'progress') state.controlSeq = seq;
        state.controllerId = controllerId;
        if (
          state.status === 'running' &&
          (type === 'stop' || type === 'leave' || type === 'replace')
        )
          superseded = state.executionId;
        const starts = type === 'replace' || resume;
        if (starts) {
          // Only a resume may repeat an unfinished attempt. A replacement starts
          // fresh and leaves the prior attempts in the sealed turn. This path
          // cannot publish whiteboard effects.
          if (resume && state.pendingTools.length) throw new TurnConflict();
          const executionId = randomUUID();
          if (admission) {
            const selection = resume
              ? ((await at(tx, scope, turn.id, state.turnSeq)).payload as { selection?: unknown })
                  .selection
              : admission.selection;
            await admission.start(tx, executionId, selection);
          }
          await provider.reserveGeneration?.(tx, executionId);
          turn.state = initialState(
            scope,
            controllerId,
            executionId,
            seq,
            state.leaseMs,
            await clock(tx),
          );
          turn.state.historySeq = state.historySeq;
          start = { executionId, leaseMs: state.leaseMs };
          if (resume) {
            turn.state.turnSeq = state.turnSeq;
            turn.state.position = state.position;
            if (state.pendingDisplay !== undefined)
              turn.state.pendingDisplay = state.pendingDisplay;
          }
        } else if (type === 'stop' || type === 'leave') state.status = 'stopped';
        const saved = await appendLocked(tx, turn, randomUUID(), { type, command, ...selected });
        return { id: instanceId, seq: saved.seq };
      },
      admission?.principal,
    );
    // Only a committed command may stop the previous task. A replay must
    // never cancel the execution that now owns this session.
    if (superseded && !receipt.duplicate) provider.cancelExecution?.(superseded);
    if (!start || receipt.duplicate) return receipt;
    return {
      ...receipt,
      writer: outputWriter(provider, scope, receipt.seq - 1, start.executionId, start.leaseMs),
    };
  } catch (error) {
    if (!(error instanceof Expired)) throw error;
    // Rejecting the command rolls back its key. Mark interruption separately:
    // another page may already have resumed the same turn with a new execution.
    await provider.withTransaction(async (tx) => {
      const turn = await lockedTurn(tx, scope);
      if (turn.expired && turn.state.executionId === error.executionId) await interrupt(tx, turn);
    });
    throw new TurnConflict();
  }
}

// Only the task host owns shutdown. Remote revocation is observed even if
// the provider is silent and replica notifications are disabled.
export async function superviseTurn<T>(
  writer: ReturnType<typeof outputWriter>,
  shutdown: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
  authorize?: (signal: AbortSignal) => Promise<void>,
) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, shutdown]);
  signal.throwIfAborted();
  const delay = Math.max(1, Math.floor(writer.leaseMs / 3));
  let timer: ReturnType<typeof setTimeout>;
  let beating = false;
  async function tick() {
    if (signal.aborted || writer.completed()) return;
    try {
      await authorize?.(signal);
    } catch (error) {
      if (!writer.completed()) controller.abort(error);
      return;
    }
    if (signal.aborted || writer.completed()) return;
    // Keep checking access even while an append holds up the writer queue.
    // Never enqueue a second heartbeat behind one still waiting for the lock.
    timer = setTimeout(tick, delay);
    if (beating) return;
    beating = true;
    const alive = await writer.heartbeat(signal).catch(() => false);
    beating = false;
    // A heartbeat queued behind the final write observes a closed writer.
    if (writer.completed()) return;
    if (!alive) controller.abort();
  }
  timer = setTimeout(tick, delay);
  try {
    return await abortable(run(signal), signal);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
