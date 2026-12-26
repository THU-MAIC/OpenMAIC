import type { TurnEvent } from './events';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { notifyDurableAgentEvent } from '@/lib/server/agent-runtime/event-notify-bus';
import { randomUUID } from 'node:crypto';
import {
  PgRuntimeStore,
  type PgRuntimeStoreOptions,
  type Queryable,
} from '@openmaic/storage/runtime/pg';
import {
  NATIVE_CHAT_KIND,
  NATIVE_CHAT_PREFIX,
  readNativeChatPage,
} from '@/lib/persistence/native-chat-log';
import { fenceOwnerWrite } from '@/lib/persistence/owner-merges';
import type { ServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { principalFromStoredOwner } from '@/lib/server/identity/stored-owner';
import { runOwnerTransaction, type TransactionSource } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn, type KeyedCommand } from '@/lib/persistence/runtime-commands';

export type Provider = Pick<
  ServerPersistenceProvider,
  'pool' | 'withTransaction' | 'runtimeStore'
> & {
  // Host reservations must use this transaction and roll back with the command.
  reserveGeneration?: (tx: Queryable, executionId: string) => Promise<void>;
  // Local fast path only. Remote writers still observe the durable fence.
  cancelExecution?: (executionId: string) => void;
};
export interface Scope {
  stageId: string;
  learnerKey: string;
  instanceId: string;
}

export class Unavailable extends Error {
  constructor() {
    super('Native turn unavailable');
  }
}

// The turn and its course exist and are accessible, but the current turn state
// or course material refuses this command. Existing Unavailable checks still apply.
export class TurnConflict extends Unavailable {}

// Only the bound on a complete encoded record. Other RangeErrors say nothing about size.
export class NativeRecordTooLarge extends RangeError {
  constructor() {
    super('Native record too large');
  }
}

type Course = Pick<Scope, 'stageId' | 'learnerKey'>;

export async function lockCourse(tx: Queryable, { stageId }: Course) {
  const live = await tx.query(
    'SELECT 1 FROM stage_meta WHERE stage_id = $1 AND deleted_at IS NULL FOR SHARE',
    [stageId],
  );
  if (!live.rows.length) throw new Unavailable();
}

async function lockSession(tx: Queryable, scope: Course, id: string) {
  const sessionId = NATIVE_CHAT_PREFIX + id;
  const result = await tx.query(
    `SELECT 1 FROM runtime_sessions s
    JOIN runtime_records r ON r.session_id=s.id AND r.seq=0
    WHERE s.id=$1 AND s.stage_id=$2 AND s.learner_key=$3
    AND s.kind=$4 AND s.status='active' FOR UPDATE OF s`,
    [sessionId, scope.stageId, scope.learnerKey, NATIVE_CHAT_KIND],
  );
  if (!result.rows.length) throw new Unavailable();
  return sessionId;
}

// The owner and command key must precede course and session locks.
// Private record zero corresponds to public cursor one.
export function acceptChatCommand(
  provider: Provider,
  scope: Course,
  command: Omit<KeyedCommand, 'type'>,
  apply: (tx: Queryable) => Promise<{ id: string; seq: number }>,
  principal?: OwnerPrincipal,
) {
  if (principal && principal.ownerId !== scope.learnerKey) throw new Unavailable();
  return runOwnerTransaction(
    provider.pool as unknown as TransactionSource,
    principal
      ? { source: 'request', principal, ownerId: scope.learnerKey }
      : { source: 'background', ownerId: scope.learnerKey },
    async (owner) => {
      const receipt = await acceptCommandIn(
        owner,
        { type: 'classroom_chat', ...command },
        async () => {
          const { id, seq } = await apply(owner.db);
          return { id, seq: seq + 1 };
        },
      );
      // A surviving key must not expose or re-create a deleted resource.
      if (receipt.duplicate) {
        await lockCourse(owner.db, scope);
        await lockSession(owner.db, scope, receipt.id);
      }
      return receipt;
    },
    { courseId: scope.stageId },
  );
}

// Apply the bound to the encoded record, including the envelope.
export function bounded<T extends { payload: { state: State } }>(record: T) {
  // Reserve the same space for a checkpoint reference before and after compaction.
  const data = JSON.stringify({ ...record, seq: Number.MAX_SAFE_INTEGER });
  const ref = record.payload.state.historySeq;
  if (
    Buffer.byteLength(data) + String(Number.MAX_SAFE_INTEGER).length - String(ref).length >
    64 * 1024
  )
    throw new NativeRecordTooLarge();
  return record;
}

export type Position = { seq: number; event: number; offset: number };
export type EditSource = Pick<Position, 'seq' | 'event'>;
export interface State {
  status: 'running' | 'stopped' | 'interrupted' | 'generated';
  turnSeq: number;
  controlSeq: number;
  controllerId: string;
  executionId: string;
  anonymous: boolean;
  activeAt: number;
  leaseMs: number;
  position: Position | null;
  pendingTools: string[];
  historySeq: number | null;
  lastEdit?: EditSource;
  /** Playback boundary only. The progress record distinguishes preparation from display. */
  confirmedEdit?: EditSource;
  /** Private publication record still awaiting frame confirmation, even across a resume. */
  pendingDisplay?: number;
  /** Latest publication and the cursor before its consecutive private records. */
  publication?: { seq: number; after: number };
}

export function initialState(
  scope: Scope,
  controllerId: string,
  executionId: string,
  seq: number,
  leaseMs: number,
  activeAt: number,
): State {
  return {
    status: 'running',
    turnSeq: seq,
    controlSeq: seq,
    controllerId,
    executionId,
    anonymous: principalFromStoredOwner(scope.learnerKey).kind === 'anonymous',
    activeAt,
    leaseMs,
    position: null,
    pendingTools: [],
    historySeq: null,
  };
}

export async function clock(tx: Queryable) {
  const result = await tx.query<{ ms: string }>(
    'SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms',
  );
  return Number(result.rows[0].ms);
}

export async function at(tx: Queryable, scope: Scope, sessionId: string, seq: number) {
  const page = await readNativeChatPage(tx, {
    ...scope,
    sessionId,
    afterSeq: seq === 0 ? null : seq - 1,
    limit: 1,
  });
  const record = page?.records[0];
  if (!record) throw new Unavailable();
  return record;
}

export async function lockedTurn(tx: Queryable, scope: Scope) {
  await fenceOwnerWrite(tx, scope.learnerKey, scope.stageId);
  return lockCommandTurn(tx, scope);
}

// The caller already holds the owner fence.
export async function lockCommandTurn(tx: Queryable, scope: Scope) {
  await lockCourse(tx, scope);
  const id = await lockSession(tx, scope, scope.instanceId);
  // A separate statement after the row lock sees a predecessor's committed tail.
  const { rows } = await tx.query<{ seq: string; ms: string }>(
    `SELECT max(seq) AS seq, floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms
       FROM runtime_records WHERE session_id=$1`,
    [id],
  );
  const seq = Number(rows[0].seq);
  const tail = await at(tx, scope, id, seq);
  const { version, state } = tail.payload as { version: number; state?: State };
  if (version !== 1 || !state) throw new Unavailable();
  const now = Number(rows[0].ms);
  return { id, seq, state, now, expired: turnExpired(state, now, scope.learnerKey) };
}

export function turnExpired(state: State, now: number, learnerKey: string) {
  return (
    state.status === 'running' &&
    (now - state.activeAt >= state.leaseMs ||
      state.anonymous !== (principalFromStoredOwner(learnerKey).kind === 'anonymous'))
  );
}

export type Locked = Awaited<ReturnType<typeof lockedTurn>>;

// The caller owns a fresh transaction including the lock, decision and receipt.
// Never let an SDK retry reuse an aborted transaction or an old decision.
export function transactionStore(
  tx: Queryable,
  payloadValidators?: PgRuntimeStoreOptions['payloadValidators'],
) {
  let used = false;
  return new PgRuntimeStore(tx, {
    payloadValidators,
    withTransaction: async (body) => {
      if (used) throw new Error('Native append requires a fresh decision');
      used = true;
      return body(tx);
    },
  });
}
export async function appendLocked(
  tx: Queryable,
  turn: Locked,
  id: string,
  detail: { type: string; [key: string]: unknown },
) {
  // Keep the preceding edit on batches containing an edit. Their end state
  // alone cannot tell which action precedes text earlier in the same batch.
  if (detail.type === 'output') {
    const events = detail.events as TurnEvent[];
    const event = events.findLastIndex((e) => e.type === 'whiteboard_edit');
    if (event >= 0) {
      if (turn.state.lastEdit) detail = { ...detail, priorEdit: turn.state.lastEdit };
      turn.state.lastEdit = { seq: turn.seq + 1, event };
    }
  }
  const record = bounded({
    id,
    sessionId: turn.id,
    createdAt: new Date(turn.now).toISOString(),
    payload: { version: 1, ...detail, controlSeq: turn.state.controlSeq, state: turn.state },
  });
  const saved = await transactionStore(tx).appendRecord(record, { expectedLastSeq: turn.seq });
  if (detail.type !== 'heartbeat' && detail.type !== 'checkpoint') {
    await notifyDurableAgentEvent(tx, { kind: 'classroom-chat', id: turn.id });
  }
  return saved;
}

export async function interrupt(tx: Queryable, turn: Locked) {
  turn.state.status = 'interrupted';
  turn.state.controlSeq = turn.seq + 1;
  await appendLocked(tx, turn, randomUUID(), { type: 'interrupted' });
}
