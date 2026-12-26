import type { RuntimeRecord } from '@openmaic/dsl';
import type { Queryable } from '@openmaic/storage/runtime/pg';
import { NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
import { isOwnerRetired } from '@/lib/persistence/owner-merges';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { foldWhiteboardRuntimeRecords } from '@/lib/whiteboard/runtime/fold';
import { WHITEBOARD_RUNTIME_KIND } from '@/lib/whiteboard/runtime/types';
import { sha256Canonical } from '@/lib/whiteboard/runtime/validate';
import { boardPrefix } from './publication-board';
import type { Published } from './publish-whiteboard';
import {
  at,
  clock,
  turnExpired,
  TurnConflict,
  Unavailable,
  type Locked,
  type Provider,
  type Scope,
} from './turn-log';

// The caller names a publication receipt. Only the private chat log identifies the board.
// Only an explicit manual close permits 'prepared': the exact frame is ready to reopen.
// A hidden panel or failed frame restore alone never qualifies.
export type FrameConfirmation = {
  kind: 'displayed' | 'prepared';
  publicationSeq: number;
  digest: string;
};

async function publication(tx: Queryable, scope: Scope, seq: number, lock: boolean) {
  const chatId = NATIVE_CHAT_PREFIX + scope.instanceId;
  // Confirmation already holds the active chat lock with a server-owned sequence.
  if (!lock) {
    const chat = await tx.query(
      `SELECT 1 FROM runtime_sessions s JOIN runtime_records r ON r.session_id=s.id
       WHERE s.id=$1 AND s.status='active' AND r.seq=$2`,
      [chatId, seq],
    );
    if (!chat.rows.length) throw new Unavailable();
  }
  const record = await at(tx, scope, chatId, seq);
  const frame = record.payload as Published;
  if (frame.type !== 'whiteboard_published') throw new TurnConflict();
  const { rows } = await tx.query(
    `SELECT 1 FROM runtime_sessions WHERE id=$1 AND stage_id=$2 AND learner_key=$3
       AND kind=$4 AND status='active' ${lock ? 'FOR SHARE' : ''}`,
    [frame.sessionId, scope.stageId, scope.learnerKey, WHITEBOARD_RUNTIME_KIND],
  );
  if (!rows.length || (await boardPrefix(tx, frame.sessionId, frame.boardSeq)) !== frame.framePin)
    throw new TurnConflict();
  return { id: record.id, frame };
}

export async function confirmFrame(
  tx: Queryable,
  scope: Scope,
  turn: Locked,
  confirmation: FrameConfirmation,
) {
  const { state } = turn;
  const seq = state.pendingDisplay;
  if (
    seq === undefined ||
    (confirmation.kind !== 'displayed' && confirmation.kind !== 'prepared') ||
    confirmation.publicationSeq !== seq + 1 ||
    (state.status !== 'running' && state.status !== 'generated')
  )
    throw new TurnConflict();
  const { frame } = await publication(tx, scope, seq, true);
  if (frame.digest !== confirmation.digest || turnExpired(state, await clock(tx), scope.learnerKey))
    throw new TurnConflict();
  state.confirmedEdit = frame.source;
  delete state.pendingDisplay;
}

export async function readPublishedWhiteboard(
  provider: Provider,
  principal: OwnerPrincipal,
  input: { stageId: string; instanceId: string; publicationSeq: number },
) {
  const { stageId, instanceId, publicationSeq } = input;
  if (!Number.isSafeInteger(publicationSeq) || publicationSeq < 2) throw new Unavailable();
  const scope = { stageId, instanceId, learnerKey: principal.ownerId };
  const seq = publicationSeq - 1;
  const authorize = () => authorizeCourseRead(provider.pool, principal, stageId);
  await authorize();
  const snapshot = await provider.withTransaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const { id, frame } = await publication(tx, scope, seq, false);
    const { rows } = await tx.query<{ data: RuntimeRecord }>(
      'SELECT data FROM runtime_records WHERE session_id=$1 AND seq <= $2 ORDER BY seq',
      [frame.sessionId, frame.boardSeq],
    );
    return { id, frame, records: rows.map((r) => r.data) };
  });
  const { frame, records } = snapshot;
  const { whiteboard, lastSeq } = await foldWhiteboardRuntimeRecords(frame.sessionId, records);
  if (
    !whiteboard ||
    lastSeq !== frame.boardSeq ||
    records.at(-1)?.id !== frame.operationId ||
    (await sha256Canonical(whiteboard)) !== frame.digest
  )
    throw new TurnConflict();

  // Recheck the same immutable prefix after folding, allowing later appends.
  await authorize();
  await provider.withTransaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const current = await publication(tx, scope, seq, false);
    if (current.id !== snapshot.id || current.frame.framePin !== frame.framePin)
      throw new TurnConflict();
    if (await isOwnerRetired(tx, scope.learnerKey)) throw new Unavailable();
  });
  return { whiteboard, digest: frame.digest };
}
