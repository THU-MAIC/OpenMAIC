/**
 * The conversation commands of the Runtime contract: `./commands.ts`, each
 * applied once per idempotency key. The key's record and the change share one
 * transaction (`lib/persistence/runtime-commands.ts`), so every refusal
 * throws, and gives the key back.
 *
 * What is checked before the transaction (the models, the skill, the course)
 * must not refuse the repeat of an accepted command, which is known only in the
 * transaction: those checks are made first and speak there ({@link checked}).
 *
 * Refusals: those of `./commands.ts`, `CommandKeyReusedError`, and
 * `DocumentNotFoundError` for a course the owner may not read.
 */
import type { Queryable } from '@openmaic/storage/document/pg';

import type { OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

import {
  answerQuestionIn,
  authorizeTurn,
  cancelSessionIn,
  createSessionIn,
  deleteSessionIn,
  prepareSession,
  renameSessionIn,
  sendMessageIn,
  withSessionTransaction,
  type QuestionReply,
  type SessionMessage,
} from './commands';

/** The first message of a conversation, and what the conversation is started with. */
export interface SessionStart extends Omit<SessionMessage, 'elementRefs' | 'questionAnswer'> {
  readonly skill?: string;
  readonly courseId?: string;
}

function once(
  principal: OwnerPrincipal,
  command: { action: string; target?: string; key: string; request?: unknown },
  apply: (tx: OwnerTransaction) => Promise<{ id: string; seq: number }>,
): Promise<AcceptedCommand> {
  return withSessionTransaction(principal, (tx) =>
    acceptCommandIn(tx, { type: 'session', ...command }, () => apply(tx)),
  );
}

/** Make the check now; its answer, or its refusal, comes when the result is called. */
async function checked<T>(check: () => Promise<T>): Promise<() => T> {
  try {
    const value = await check();
    return () => value;
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

/** The conversation, and the end of its log after this transaction's writes. */
async function receiptOf({ db }: OwnerTransaction, id: string) {
  const { rows } = await db.query<{ seq: number }>(
    'SELECT COALESCE(max(seq), 0) AS seq FROM agent_session_events WHERE session_id = $1',
    [id],
  );
  return { id, seq: Number(rows[0]!.seq) };
}

export async function createSessionOnce(
  principal: OwnerPrincipal,
  key: string,
  start: SessionStart,
): Promise<AcceptedCommand> {
  const { skill, courseId, ...opening } = start;
  const prepared = await checked(async () => {
    await authorizeTurn(principal);
    if (courseId !== undefined) {
      const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
      await authorizeCourseRead(pool as unknown as Queryable, principal, courseId);
    }
    return prepareSession(principal, {
      prompt: opening.text,
      ...(courseId === undefined ? {} : { stageId: courseId, existingCourse: true }),
      ...(skill === undefined ? {} : { skill }),
      ...(opening.locale ? { locale: opening.locale } : {}),
      // Always in the log, which is all a client reads of the messages.
      opening,
    });
  });
  return once(principal, { action: 'create', key, request: start }, async (tx) =>
    receiptOf(tx, (await createSessionIn(tx, prepared())).id),
  );
}

export async function sendMessageOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
  message: SessionMessage,
): Promise<AcceptedCommand> {
  const authorized = await checked(() => authorizeTurn(principal));
  return once(principal, { action: 'send', target: id, key, request: message }, async (tx) => {
    authorized();
    return { id, seq: (await sendMessageIn(tx, id, message)).seq };
  });
}

export async function answerQuestionOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
  reply: QuestionReply,
): Promise<AcceptedCommand> {
  const authorized = await checked(() => authorizeTurn(principal));
  return once(principal, { action: 'answer', target: id, key, request: reply }, async (tx) => {
    authorized();
    return { id, seq: (await answerQuestionIn(tx, id, reply)).seq };
  });
}

export function cancelSessionOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(principal, { action: 'cancel', target: id, key }, async (tx) => {
    await cancelSessionIn(tx, id);
    return receiptOf(tx, id);
  });
}

export function renameSessionOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
  title: string | null,
): Promise<AcceptedCommand> {
  return once(principal, { action: 'rename', target: id, key, request: { title } }, async (tx) => {
    await renameSessionIn(tx, id, title);
    return receiptOf(tx, id);
  });
}

export function deleteSessionOnce(
  principal: OwnerPrincipal,
  key: string,
  id: string,
): Promise<AcceptedCommand> {
  return once(principal, { action: 'delete', target: id, key }, async (tx) => {
    await deleteSessionIn(tx, id);
    return receiptOf(tx, id);
  });
}
