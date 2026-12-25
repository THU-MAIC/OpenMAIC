/**
 * What a host attached to the newest message of a conversation when it
 * admitted it (`authorizeSessionTurn`, `lib/server/generation-run-hooks/types.ts`).
 *
 * One row for a conversation, written in the transaction that posts the
 * message. It is not in the message's event, which the browser is sent. Only
 * the newest is kept: it is the one a run is started, or started again, for.
 *
 * Keyed by the conversation alone, so a claim of the owner moves nothing here:
 * read the owner from `agent_sessions`.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_session_turn_attributes (
  session_id TEXT PRIMARY KEY REFERENCES agent_sessions (id) ON DELETE CASCADE,
  -- The seq of the user_message event; 0 for a conversation started with its prompt alone.
  message_seq BIGINT NOT NULL,
  attributes JSONB NOT NULL CHECK (jsonb_typeof(attributes) = 'object')
);
`;

export const SESSION_TURN_ATTRIBUTE_MIGRATIONS: SchemaMigrationSet = {
  store: 'session-turn-attributes',
  migrations: [{ version: 1, name: 'baseline', up: SCHEMA, transaction: true }],
};

export async function ensureSessionTurnAttributeSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, SESSION_TURN_ATTRIBUTE_MIGRATIONS);
}

/** Keep the attributes of the message just posted, in place of those of the one before. */
export async function putSessionTurnAttributes(
  tx: Queryable,
  sessionId: string,
  messageSeq: number,
  attributes: Readonly<Record<string, string>>,
): Promise<void> {
  if (Object.keys(attributes).length === 0) return deleteSessionTurnAttributes(tx, sessionId);
  await tx.query(
    `INSERT INTO agent_session_turn_attributes (session_id, message_seq, attributes)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (session_id) DO UPDATE
       SET message_seq = EXCLUDED.message_seq, attributes = EXCLUDED.attributes`,
    [sessionId, messageSeq, JSON.stringify(attributes)],
  );
}

export async function deleteSessionTurnAttributes(tx: Queryable, sessionId: string): Promise<void> {
  await tx.query('DELETE FROM agent_session_turn_attributes WHERE session_id = $1', [sessionId]);
}

/**
 * The attributes of the newest message of a conversation; empty when it has
 * none. A row that is not of that message is ignored: messages the host is not
 * asked about write none.
 */
export async function readSessionTurnAttributes(
  sessionId: string,
): Promise<Readonly<Record<string, string>>> {
  const { getServerPersistenceProvider } = await import('./server-provider');
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const { rows } = await pool.query<{ attributes: Record<string, string> }>(
    `SELECT attributes FROM agent_session_turn_attributes AS kept
      WHERE session_id = $1 AND message_seq = COALESCE(
        (SELECT max(seq) FROM agent_session_events
          WHERE session_id = kept.session_id AND type = 'user_message'), 0)`,
    [sessionId],
  );
  return rows[0]?.attributes ?? {};
}
