import { createLogger } from '@/lib/logger';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RuntimeRecord } from '@openmaic/dsl';
import { RuntimeAppendConflictError } from '@openmaic/storage';
import {
  isLockContention,
  isOwnerBusyError,
  isOwnerRetiredError,
} from '@/lib/persistence/owner-merges';
import { executionFailure } from './execution-failure';
import { readHistory, type HistoryModel } from './revealed-history';
import {
  appendLocked,
  interrupt,
  at,
  lockedTurn,
  Unavailable,
  type Provider,
  type Scope,
} from './turn-log';
import type { OutputGroup, TurnExecution } from './execute-turn';

const log = createLogger('NativeChatWriter');

export function outputWriter(
  provider: Provider,
  scope: Scope,
  acceptedSeq: number,
  executionId: string,
  leaseMs: number,
) {
  let closed = false;
  let generated = false;
  async function write(
    group?: OutputGroup,
    signal?: AbortSignal,
  ): ReturnType<TurnExecution['append']> {
    if (closed || signal?.aborted) return { status: 'revoked' };
    let attempted: RuntimeRecord | undefined;
    try {
      const seq = await provider.withTransaction(async (tx) => {
        const turn = await lockedTurn(tx, scope);
        const { state } = turn;
        if (state.status !== 'running' || turn.expired || state.executionId !== executionId)
          throw new Unavailable();
        signal?.throwIfAborted();
        state.activeAt = turn.now;
        for (const event of group?.events ?? []) {
          // Delegation alone has no external effect. The child reports its own
          // attempts. A blocked call never ran; abort alone proves no such thing.
          if (
            event.type === 'tool_start' ||
            event.type === 'tool_end' ||
            event.type === 'tool_blocked'
          ) {
            const key = JSON.stringify([
              event.stepKey.runId,
              event.stepKey.stepSeq,
              event.attemptSeq,
            ]);
            if (event.type === 'tool_start') {
              if (!('toolName' in event) || event.toolName !== 'call_agent')
                state.pendingTools.push(key);
            } else state.pendingTools = state.pendingTools.filter((item) => item !== key);
          }
          if (event.type === 'generated') state.status = 'generated';
        }
        const detail = group
          ? { type: 'output', executionId, events: group.events }
          : { type: 'heartbeat', executionId };
        attempted = await appendLocked(tx, turn, group?.id ?? randomUUID(), detail);
        signal?.throwIfAborted();
        return attempted.seq;
      });
      return { status: 'committed', seq };
    } catch (error) {
      if (
        error instanceof Unavailable ||
        isOwnerRetiredError(error) ||
        (signal?.aborted && error === signal.reason)
      )
        return { status: 'revoked' };
      if (isOwnerBusyError(error) || isLockContention(error)) return { status: 'busy' };
      if (error instanceof RuntimeAppendConflictError) return { status: 'conflict' };
      // Lost acknowledgement: compare the whole attempted record at its original
      // position, even if a subsequent control has already advanced the tail.
      const record = attempted;
      if (record) {
        try {
          const actual = await provider.withTransaction(async (tx) => {
            const turn = await lockedTurn(tx, scope);
            if (turn.seq < record.seq) return;
            return at(tx, scope, turn.id, record.seq);
          });
          if (actual)
            return isDeepStrictEqual(actual, record)
              ? { status: 'committed', seq: record.seq }
              : { status: 'conflict' };
        } catch {
          /* No proof of commit. */
        }
      }
      return { status: 'unknown' };
    }
  }

  // A heartbeat cannot overtake a pending output or revive a failed writer.
  let pending = Promise.resolve();
  function enqueue(group?: OutputGroup, signal?: AbortSignal) {
    const result = pending.then(() => write(group, signal));
    pending = result.then((value) => {
      if (value.status === 'committed' && group?.events.at(-1)?.type === 'generated')
        generated = true;
      if (value.status !== 'committed' || generated) closed = true;
    });
    return result;
  }
  const append: TurnExecution['append'] = (group, signal) => enqueue(group, signal);
  // A delayed failure may arrive after a stop, replacement or a new execution
  // of this same turn. Never derive the failing execution from the latest tail.
  async function interruptIfCurrent() {
    closed = true;
    await pending;
    if (generated) return;
    try {
      await provider.withTransaction(async (tx) => {
        const turn = await lockedTurn(tx, scope);
        if (turn.state.status === 'running' && turn.state.executionId === executionId)
          await interrupt(tx, turn);
      });
    } catch (error) {
      if (!(error instanceof Unavailable))
        log.warn(
          'Could not interrupt failed execution. Lease recovery may be needed.',
          executionFailure(executionId, error),
        );
    }
  }

  return {
    interruptIfCurrent,
    acceptedSeq,
    async readHistory(model: HistoryModel, signal: AbortSignal) {
      try {
        return await readHistory(provider, scope, acceptedSeq, executionId, model, signal);
      } catch (error) {
        // A newer checkpoint or a change in authority is not a failed model call.
        if (error instanceof Unavailable) throw error;
        await interruptIfCurrent();
        throw error;
      }
    },
    append,
    leaseMs,
    completed: () => generated,
    heartbeat: async (signal?: AbortSignal) =>
      (await enqueue(undefined, signal)).status === 'committed',
  };
}
