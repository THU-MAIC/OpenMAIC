import type { Queryable } from '@openmaic/storage/runtime/pg';
import { guardedServerRuntimeStore } from '@/lib/persistence/runtime-tombstone-guard';
import { APP_RUNTIME_PAYLOAD_VALIDATORS } from '@/lib/runtime/payload-validators';
import {
  applyWhiteboardRuntimeOperation,
  foldWhiteboardRuntimeRecords,
} from '@/lib/whiteboard/runtime/fold';
import { whiteboardRuntimeSessionId } from '@/lib/whiteboard/runtime/store';
import {
  WHITEBOARD_RUNTIME_KIND,
  type Sha256Digest,
  type WhiteboardRuntimePayloadV1,
} from '@/lib/whiteboard/runtime/types';
import { assertWhiteboardRuntimePayload, sha256Canonical } from '@/lib/whiteboard/runtime/validate';
import { transactionStore, TurnConflict, type Provider, type Scope } from './turn-log';

export class PublicationConflict extends TurnConflict {
  constructor(readonly reason: 'board_base_changed' | 'stale_control') {
    super();
  }
}

export type BoardBase = {
  basePin: string | null;
  sessionId: string | null;
  lastSeq: number | null;
  digest: Sha256Digest;
};

// A delete and recreation can reuse both the session ID and the sequence.
// Bind the fold to the exact records read in its snapshot. Only the fixed-size
// record hashes are aggregated, without transferring the board again under lock.
export async function boardPrefix(tx: Queryable, id: string, through = Number.MAX_SAFE_INTEGER) {
  const { rows } = await tx.query<{ digest: string | null }>(
    `SELECT (SELECT created_at FROM runtime_sessions WHERE id=$1) || ':' ||
            COALESCE(encode(sha256(string_agg(sha256(convert_to(data::text, 'UTF8')), ''::bytea ORDER BY seq)), 'hex'), 'empty') AS digest
     FROM runtime_records WHERE session_id=$1 AND seq <= $2`,
    [id, through],
  );
  return rows[0].digest;
}

export async function prepareBoardEdit(
  provider: Provider,
  scope: Scope,
  base: BoardBase,
  payload: WhiteboardRuntimePayloadV1,
) {
  assertWhiteboardRuntimePayload(payload);
  if (payload.operation.kind === 'legacy_snapshot_imported') throw new TurnConflict();
  const { stageId, learnerKey } = scope;
  // With no real session, bind the first stroke to the current owner after
  // takeover. Never substitute a predicted ID for an existing session.
  const id = base.sessionId ?? whiteboardRuntimeSessionId(stageId, learnerKey);
  let pin: string | null = null;
  let board = null;
  if (base.sessionId !== null) {
    const snapshot = await provider.withTransaction(async (tx) => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const store = guardedServerRuntimeStore(transactionStore(tx), tx);
      const session = await store.getSession(id);
      if (!session) throw new PublicationConflict('board_base_changed');
      if (
        session.kind !== WHITEBOARD_RUNTIME_KIND ||
        session.stageId !== stageId ||
        session.learnerKey !== learnerKey ||
        session.status !== 'active'
      )
        throw new TurnConflict();
      return { records: await store.listRecords(id), pin: await boardPrefix(tx, id) };
    });
    const current = await foldWhiteboardRuntimeRecords(id, snapshot.records);
    if (current.lastSeq !== base.lastSeq) throw new PublicationConflict('board_base_changed');
    if (current.operations[payload.operationId]) throw new TurnConflict();
    pin = snapshot.pin;
    board = current.whiteboard;
  } else if (base.lastSeq !== null) throw new TurnConflict();
  // A recreated board can have the same drawing and sequence.
  if (base.basePin !== pin || (await sha256Canonical(board)) !== base.digest)
    throw new PublicationConflict('board_base_changed');
  const next = await applyWhiteboardRuntimeOperation(id, board, payload.operation);
  return { id, pin, base, payload, digest: await sha256Canonical(next) };
}

export async function commitBoardEdit(
  tx: Queryable,
  scope: Scope,
  edit: Awaited<ReturnType<typeof prepareBoardEdit>>,
) {
  const { stageId, learnerKey } = scope;
  const { id, base, pin, payload, digest } = edit;
  const { rows } = await tx.query<{ id: string; status: string; kind: string; created_at: string }>(
    `SELECT id,status,kind,created_at FROM runtime_sessions WHERE stage_id=$1 AND learner_key=$2
       AND (kind=$3 OR id=$4)
       ORDER BY id LIMIT 2 FOR UPDATE`,
    [stageId, learnerKey, WHITEBOARD_RUNTIME_KIND, whiteboardRuntimeSessionId(stageId, learnerKey)],
  );
  const store = guardedServerRuntimeStore(transactionStore(tx, APP_RUNTIME_PAYLOAD_VALIDATORS), tx);
  const now = new Date().toISOString();
  if (!rows.length) {
    if (base.sessionId !== null) throw new PublicationConflict('board_base_changed');
    // A concurrent creator wins the unique key. Never continue in an aborted
    // transaction or append to a row that appeared after the lock query.
    await store.createSession({
      id,
      stageId,
      learnerKey,
      kind: WHITEBOARD_RUNTIME_KIND,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
  } else if (
    rows.length !== 1 ||
    rows[0].id !== id ||
    rows[0].kind !== WHITEBOARD_RUNTIME_KIND ||
    rows[0].status !== 'active'
  ) {
    throw new TurnConflict();
  } else if ((await boardPrefix(tx, id)) !== (pin ?? rows[0].created_at + ':empty')) {
    // Only an initially absent board may bind to a newly created empty session.
    throw new PublicationConflict('board_base_changed');
  }
  const saved = await store.appendRecord(
    { id: payload.operationId, sessionId: id, createdAt: now, payload },
    { expectedLastSeq: base.lastSeq },
  );
  const framePin = await boardPrefix(tx, id);
  if (!framePin) throw new TurnConflict();
  return {
    sessionId: id,
    boardSeq: saved.seq,
    digest,
    framePin,
  };
}
