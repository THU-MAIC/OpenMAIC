import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { RuntimeAppendConflictError } from '@openmaic/storage';
import { PgRuntimeStore, type Queryable } from '@openmaic/storage/runtime/pg';

import {
  NATIVE_CHAT_KIND,
  NATIVE_CHAT_PREFIX,
  readNativeChatPage,
} from '@/lib/persistence/native-chat-log';
import {
  fenceOwnerWrite,
  isLockContention,
  isOwnerBusyError,
  isOwnerRetiredError,
} from '@/lib/persistence/owner-merges';
import { runOwnerTransaction, type TransactionSource } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn } from '@/lib/persistence/runtime-commands';
import type { ServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { TurnExecution } from './execute-turn';

type Provider = Pick<ServerPersistenceProvider, 'pool' | 'withTransaction'>;
interface FirstTurn {
  stageId: string;
  learnerKey: string;
  commandId: string;
  question: string;
}

class Unavailable extends Error {
  constructor() {
    super('Native turn unavailable');
  }
}

async function lockCourse(tx: Queryable, { stageId }: FirstTurn) {
  const live = await tx.query(
    'SELECT 1 FROM stage_meta WHERE stage_id = $1 AND deleted_at IS NULL FOR SHARE',
    [stageId],
  );
  if (!live.rows.length) throw new Unavailable();
}

async function lockSession(tx: Queryable, command: FirstTurn, sessionId: string) {
  const { rows } = await tx.query<{ execution_id: string }>(
    `SELECT r.id AS execution_id FROM runtime_sessions s
       JOIN runtime_records r ON r.session_id = s.id AND r.seq = 0
      WHERE s.id = $1 AND s.stage_id = $2 AND s.learner_key = $3
        AND s.kind = $4 AND s.status = 'active'
      FOR UPDATE OF s`,
    [sessionId, command.stageId, command.learnerKey, NATIVE_CHAT_KIND],
  );
  if (!rows.length) throw new Unavailable();
  return rows[0].execution_id;
}

// Apply the bound to the encoded record, including the envelope.
function bounded<T>(record: T) {
  if (Buffer.byteLength(JSON.stringify({ ...record, seq: Number.MAX_SAFE_INTEGER })) > 64 * 1024)
    throw new RangeError('Native record too large');
  return record;
}

function outputWriter(
  provider: Provider,
  command: FirstTurn,
  sessionId: string,
  executionId: string,
): TurnExecution['append'] {
  // Only the accepting executor receives this closure. In this first-turn
  // path any intervening record ends our authority to append without review.
  let tail: number | undefined = 0;
  return async (group, signal) => {
    if (tail === undefined || signal.aborted) return { status: 'revoked' };
    const expectedLastSeq = tail;
    // Only a confirmed, non-terminal write allows another group.
    tail = undefined;
    function committed(seq: number) {
      if (group.events.at(-1)?.type !== 'generated') tail = seq;
      return { status: 'committed' as const, seq };
    }
    const record = bounded({
      id: group.id,
      sessionId,
      createdAt: new Date().toISOString(),
      payload: { version: 1, type: 'output', executionId, controlSeq: 0, events: group.events },
    });
    const authorize = async (tx: Queryable) => {
      await fenceOwnerWrite(tx, command.learnerKey, command.stageId);
      await lockCourse(tx, command);
      const current = await lockSession(tx, command, sessionId);
      if (current !== executionId) throw new Unavailable();
    };
    const store = new PgRuntimeStore(provider.pool, {
      withTransaction: (body) =>
        provider.withTransaction(async (tx) => {
          await authorize(tx);
          signal.throwIfAborted();
          const saved = await body(tx);
          signal.throwIfAborted();
          return saved;
        }),
    });
    try {
      const saved = await store.appendRecord(record, { expectedLastSeq });
      return committed(saved.seq);
    } catch (error) {
      if (
        error instanceof Unavailable ||
        isOwnerRetiredError(error) ||
        (signal.aborted && error === signal.reason)
      )
        return { status: 'revoked' };
      if (isOwnerBusyError(error) || isLockContention(error)) return { status: 'busy' };
      if (error instanceof RuntimeAppendConflictError) return { status: 'conflict' };
      // A commit acknowledgement can be lost. Never search by record ID
      // (not unique), advance past a different record, or infer rollback from absence.
      try {
        const actual = await provider.withTransaction(async (tx) => {
          await authorize(tx);
          const page = await readNativeChatPage(tx, {
            ...command,
            sessionId,
            afterSeq: expectedLastSeq,
            limit: 1,
          });
          return page?.records[0];
        });
        if (!actual) return { status: 'unknown' };
        if (!isDeepStrictEqual(actual, { ...record, seq: expectedLastSeq + 1 }))
          return { status: 'conflict' };
        return committed(actual.seq);
      } catch {
        return { status: 'unknown' };
      }
    }
  };
}

/** Internal, already authorized course scope. A new key starts a new conversation.
 * The server assigns its public id. Only the winning commit receives a writer. */
export async function acceptFirstTurn(provider: Provider, input: FirstTurn) {
  const { stageId, learnerKey, commandId, question } = input;
  const command = { stageId, learnerKey, commandId, question };
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(commandId) || !question.trim()) {
    throw new Error('Invalid Native first turn');
  }

  const executionId = randomUUID();
  const receipt = await runOwnerTransaction(
    provider.pool as unknown as TransactionSource,
    { source: 'background', ownerId: learnerKey },
    async (tx) => {
      const accepted = await acceptCommandIn(
        tx,
        {
          type: 'classroom_chat',
          action: 'start',
          key: commandId,
          request: { courseId: stageId, question },
        },
        async () => {
          await lockCourse(tx.db, command);
          const id = randomUUID();
          const sessionId = NATIVE_CHAT_PREFIX + id;
          const createdAt = new Date().toISOString();
          const record = bounded({
            sessionId,
            id: executionId,
            createdAt,
            payload: {
              version: 1,
              type: 'accepted',
              instanceId: id,
              commandId,
              question,
              executionId,
              controlSeq: 0,
            },
          });
          // Both writes share the command transaction. An aborted transaction
          // cannot be reused by an SDK retry.
          let used = false;
          const store = new PgRuntimeStore(tx.db, {
            withTransaction: async (body) => {
              if (used) throw new Error('Retry the whole Native command');
              used = true;
              return body(tx.db);
            },
          });
          await store.createSession({
            id: sessionId,
            stageId,
            learnerKey,
            kind: NATIVE_CHAT_KIND,
            status: 'active',
            createdAt,
            updatedAt: createdAt,
          });
          const first = await store.appendRecord(record, { expectedLastSeq: null });
          // Runtime cursor zero precedes the first event. The private log starts at zero.
          return { id, seq: first.seq + 1 };
        },
      );
      // Command receipts survive deletion. A retry must never recreate a session
      // or return one that has since been deleted or moved to another learner.
      if (accepted.duplicate) {
        await lockCourse(tx.db, command);
        await lockSession(tx.db, command, NATIVE_CHAT_PREFIX + accepted.id);
      }
      return accepted;
    },
    { courseId: stageId },
  );
  if (receipt.duplicate) return { ...receipt, duplicate: true as const };
  return {
    ...receipt,
    duplicate: false as const,
    acceptedSeq: receipt.seq - 1,
    append: outputWriter(provider, command, NATIVE_CHAT_PREFIX + receipt.id, executionId),
  };
}
