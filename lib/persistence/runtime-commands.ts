/**
 * The commands an owner's idempotency keys were accepted for: one table for
 * every resource of the Runtime contract, so a new resource needs neither a
 * table nor a lookup of its own.
 *
 * A row is written in the transaction that applies its command, so a key is
 * used up exactly when the command took effect: a refusal rolls both back.
 * Rows keep the owner they were written under. A lookup covers every owner
 * claimed into the reader, so a key still answers after a claim, and no claim
 * can collide with a key of the account.
 *
 * Generation commands keep their own table (`generation_run_commands`).
 */
import { createHash } from 'node:crypto';

import type { Queryable } from '@openmaic/storage/document/pg';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';

import type { OwnerTransaction } from './owner-transaction';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runtime_commands (
  owner_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  action TEXT NOT NULL,
  -- Set with seq once the command was applied: a create names its resource only then.
  resource_id TEXT,
  request_hash TEXT NOT NULL,
  seq BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, resource_type, idempotency_key)
);
`;

export const RUNTIME_COMMAND_MIGRATIONS: SchemaMigrationSet = {
  store: 'runtime-commands',
  migrations: [{ version: 1, name: 'baseline', up: SCHEMA, transaction: false }],
};

export async function ensureRuntimeCommandSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, RUNTIME_COMMAND_MIGRATIONS);
}

export interface KeyedCommand {
  /** The kind of resource, as the contract names it. A key is unique within it. */
  readonly type: string;
  readonly action: string;
  /** The resource the command changes; none for a create. */
  readonly target?: string;
  /** The `Idempotency-Key`. */
  readonly key: string;
  /** What the command asks for, in the normal form it is applied in. */
  readonly request?: unknown;
}

export interface AcceptedCommand {
  readonly id: string;
  /** The resource's seq right after the command was first applied. */
  readonly seq: number;
  /** The key had already been accepted: nothing was applied. */
  readonly duplicate: boolean;
}

/** The key was already accepted for another command on this kind of resource. */
export class CommandKeyReusedError extends Error {
  constructor() {
    super('The key was already used for another command');
    this.name = 'CommandKeyReusedError';
  }
}

/** A hash of a JSON value that does not depend on the order of its fields. */
export function hashRequest(value: unknown): string {
  const sorted = (_key: string, item: unknown): unknown =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item;
  return createHash('sha256').update(JSON.stringify(value, sorted)).digest('hex');
}

const hashOf = ({ action, target, request }: Pick<KeyedCommand, 'action' | 'target' | 'request'>) =>
  hashRequest([action, target ?? null, request ?? null]);

async function acceptedAs(
  db: Queryable,
  ownerId: string,
  { type, key }: Pick<KeyedCommand, 'type' | 'key'>,
  hash: string,
): Promise<AcceptedCommand | null> {
  const { rows } = await db.query<{ resource_id: string; seq: string; request_hash: string }>(
    `SELECT resource_id, seq, request_hash
       FROM runtime_commands
      WHERE owner_id = ANY(ARRAY(
              WITH RECURSIVE merged(id) AS (
                SELECT $1::text
                UNION
                SELECT m.from_owner_id
                  FROM owner_merges m JOIN merged ON m.to_owner_id = merged.id
              )
              SELECT id FROM merged))
        AND resource_type = $2 AND idempotency_key = $3
      ORDER BY created_at`,
    [ownerId, type, key],
  );
  if (rows.length === 0) return null;
  // Owners claimed into one account may each have used the key.
  const same = rows.find((row) => row.request_hash === hash);
  if (!same) throw new CommandKeyReusedError();
  return { id: same.resource_id, seq: Number(same.seq), duplicate: true };
}

/** What the command was accepted as before, if it was. One still being applied is not seen. */
export const findAcceptedCommand = (db: Queryable, ownerId: string, command: KeyedCommand) =>
  acceptedAs(db, ownerId, command, hashOf(command));

/**
 * Apply a command once per key, in the owner's open transaction: a repeat of
 * an accepted command answers what the first one did, and the key with
 * anything else is refused with {@link CommandKeyReusedError}.
 *
 * Call it before the transaction takes any lock but the owner's identity lock:
 * of two commands with one key, the second waits here until the first commits
 * or rolls back. `apply` makes the change on the same transaction and answers
 * the resource and its new seq; whatever refuses the command must throw, so
 * that the key is given back.
 */
export async function acceptCommandIn(
  tx: Pick<OwnerTransaction, 'db' | 'actor'>,
  { type, action, target, key, request }: KeyedCommand,
  apply: () => Promise<{ id: string; seq: number }>,
): Promise<AcceptedCommand> {
  const { ownerId } = tx.actor;
  const hash = hashOf({ action, target, request });

  const accepted = () => acceptedAs(tx.db, ownerId, { type, key }, hash);

  const earlier = await accepted();
  if (earlier) return earlier;
  const inserted = await tx.db.query(
    `INSERT INTO runtime_commands (owner_id, resource_type, idempotency_key, action, request_hash)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING
     RETURNING idempotency_key`,
    [ownerId, type, key, action, hash],
  );
  if (inserted.rows.length === 0) {
    // The insert waited for a command with this key, which has committed.
    const concurrent = await accepted();
    if (!concurrent) throw new Error('A recorded command disappeared');
    return concurrent;
  }
  const { id, seq } = await apply();
  await tx.db.query(
    `UPDATE runtime_commands SET resource_id = $4, seq = $5
      WHERE owner_id = $1 AND resource_type = $2 AND idempotency_key = $3`,
    [ownerId, type, key, id, seq],
  );
  return { id, seq, duplicate: false };
}
