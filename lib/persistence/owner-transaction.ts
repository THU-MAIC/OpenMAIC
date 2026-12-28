/**
 * One write transaction of one owner.
 *
 * Every write an owner makes to its courses, folders and conversations runs in
 * one of these: the owner's identity lock is its first lock
 * (`./owner-merges.ts`), so the write is ordered against a claim of the owner,
 * and what must happen only once the write is durable is registered with
 * `afterCommit`.
 *
 * Locks are taken in one order by every writer: the owner's identity lock, the
 * record of a command's key, the create lock of a course id, the course's
 * `stage_meta` row, folder rows, generation run rows, course and scene rows,
 * asset rows. A write to a conversation locks, after the key, the
 * `agent_sessions` row and then the rows of the materials it attaches. A write
 * to the material library locks, after the key, material folder rows, a source
 * before what was extracted from it, asset rows.
 */
import type { Queryable } from '@openmaic/storage/document/pg';

import { createLogger } from '@/lib/logger';
import { notifyDurableAgentEvent } from '@/lib/server/agent-runtime/event-notify-bus';
import type { DocumentActor } from '@/lib/server/persistence-hooks/types';

import { fenceOwnerWrite, forwardOwnerWrite } from './owner-merges';

const log = createLogger('OwnerTransaction');

export interface PoolClientLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  release(): void;
}

export interface TransactionSource {
  connect(): Promise<PoolClientLike>;
}

/** Handed to core code only: a host never receives the transaction. */
export interface OwnerTransaction {
  readonly actor: DocumentActor;
  readonly db: Queryable;
  /**
   * Run `task` once the transaction committed; a rollback drops it. Tasks run
   * in registration order and the write does not wait for them. A failure is
   * logged: the write stands.
   */
  afterCommit(task: () => void | Promise<void>): void;
}

export interface OwnerTransactionOptions {
  /** A background job that can continue after sign-in must use tx.actor.ownerId throughout. */
  followClaims?: boolean;
  /** Checked after the identity lock and again before COMMIT: an agent run's lease. */
  fence?: (db: Queryable) => Promise<void>;
  /** The course a refusal of a retired owner names. */
  courseId?: string;
}

export function queryableFor(connection: Pick<PoolClientLike, 'query'>): Queryable {
  return {
    async query<TRow extends Record<string, unknown>>(text: string, params?: unknown[]) {
      const result = await connection.query(text, params);
      return { rows: result.rows as TRow[] };
    },
  };
}

/** `body` in a READ COMMITTED transaction on a connection of its own, with no owner fence. */
export async function runTransaction<T>(
  source: TransactionSource,
  body: (db: Queryable) => Promise<T>,
): Promise<T> {
  const client = await source.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      const result = await body(queryableFor(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    client.release();
  }
}

/** {@link withOwnerTransaction} on a given pool. */
export async function runOwnerTransaction<T>(
  source: TransactionSource,
  actor: DocumentActor,
  body: (tx: OwnerTransaction) => Promise<T>,
  { fence, courseId, followClaims }: OwnerTransactionOptions = {},
): Promise<T> {
  const tasks: (() => void | Promise<void>)[] = [];
  const result = await runTransaction(source, async (db) => {
    // First, before any row lock: the identity lock orders this write against
    // a claim of its owner, and a retired owner writes nothing.
    if (actor.source === 'background' && followClaims) {
      actor = { ...actor, ownerId: await forwardOwnerWrite(db, actor.ownerId) };
    } else {
      await fenceOwnerWrite(db, actor.ownerId, courseId);
    }
    await fence?.(db);
    const value = await body({ actor, db, afterCommit: (task) => void tasks.push(task) });
    // Wakes the owner's notification streams once this commits.
    await notifyDurableAgentEvent(db, { kind: 'owner-resources', ownerId: actor.ownerId });
    await fence?.(db);
    return value;
  });
  void runCommitted(tasks);
  return result;
}

async function runCommitted(tasks: readonly (() => void | Promise<void>)[]): Promise<void> {
  for (const task of tasks) {
    try {
      await task();
    } catch (error) {
      log.error('A task registered to run after commit failed; the write stands', error);
    }
  }
}

/** Run `body` as one write of `actor`'s owner, on this deployment's database. */
export async function withOwnerTransaction<T>(
  actor: DocumentActor,
  body: (tx: OwnerTransaction) => Promise<T>,
  options?: OwnerTransactionOptions,
): Promise<T> {
  const { getServerPersistenceProvider } = await import('./server-provider');
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  return runOwnerTransaction(pool as unknown as TransactionSource, actor, body, options);
}
