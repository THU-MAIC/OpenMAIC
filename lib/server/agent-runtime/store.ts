import {
  PgAgentSessionStore,
  ensureAgentSessionSchema,
  type Queryable,
  type WithTransaction,
} from '@openmaic/storage/agent-session/pg';
import { AGENT_SESSION_LIFECYCLE, extractObservedUrls } from '@openmaic/storage';
import type { Pool } from 'pg';

import { isPBLRoleSession } from '@/lib/pbl/v3/session-kind';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { notifyDurableAgentEvent } from './event-notify-bus';
import type { ConnectableQueryable } from '@openmaic/storage/server/reference';
import { forwardOwnerWrite } from '@/lib/persistence/owner-merges';
import { withSchemaBootstrapLock } from '@/lib/persistence/schema-bootstrap-lock';

interface AgentSessionStoreState {
  connectionString?: string;
  storePromise?: Promise<PgAgentSessionStore>;
}

const AGENT_SESSION_STORE_STATE_KEY = Symbol.for('openmaic.agent-session.store');
const globalState = globalThis as typeof globalThis & {
  [AGENT_SESSION_STORE_STATE_KEY]?: AgentSessionStoreState;
};
const storeState = (globalState[AGENT_SESSION_STORE_STATE_KEY] ??= {});

/**
 * Adapt a node-postgres pool to the storage package's transaction contract.
 * Every transaction uses one checked-out client for its entire lifetime.
 */
export function nodePostgresTransaction(pool: Pool): WithTransaction {
  return async <T>(body: (queryable: Queryable) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      return await transactionOn(client, body);
    } finally {
      client.release();
    }
  };
}

async function transactionOn<T>(
  client: Queryable,
  body: (queryable: Queryable) => Promise<T>,
): Promise<T> {
  try {
    await client.query('BEGIN');
    const result = await body(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

function sessionStore(queryable: Queryable, withTransaction: WithTransaction): PgAgentSessionStore {
  // URL observations from user-authored prompt/message text are registered
  // inside the same business transaction that creates the session / posts the
  // message (reference session-store semantics), so they commit atomically and
  // a registration failure aborts the write. The hooks run only after the
  // store is constructed, so the closure reference is always assigned.
  const store: PgAgentSessionStore = new PgAgentSessionStore(queryable, {
    withTransaction,
    // Project-learning sessions share these tables but not the sessions the
    // Runtime serves, and their own readers of the log expect no such events.
    recordsSessionSummary: (sessionId) => !isPBLRoleSession(sessionId),
    // The owner a session write is for, under that owner's identity lock (the
    // transaction's first statement, as the package requires): a retired
    // anonymous owner resolves to the account it was claimed into. This is
    // what makes `readRetirement` tell a stale owner-events stream to
    // reconnect, and `postUserMessage` refuse a request that still presents
    // the retired identity. The owner's own commands refuse a retired
    // owner under the same lock before they get here
    // (`lib/server/sessions/commands.ts`).
    resolveFinalOwner: (transaction, ownerId) => forwardOwnerWrite(transaction, ownerId),
    onSessionCreated: async (transaction, meta): Promise<void> => {
      await store.registerSessionUrls(
        meta.id,
        extractObservedUrls(meta.prompt),
        'user',
        transaction,
      );
    },
    onUserMessagePosted: async (transaction, input): Promise<void> => {
      await store.registerSessionUrls(
        input.session.id,
        extractObservedUrls(input.text),
        'user',
        transaction,
      );
    },
    // Wake the per-session SSE tail (and the running session's runner) in the
    // SAME transaction as the durable append: PG emits NOTIFY only at commit,
    // so the reader wakes exactly when the row becomes visible. Lossy by
    // design — a dropped notification degrades only latency, never
    // correctness, because every stream keeps its fallback poll.
    onSessionEventAppended: async (transaction, event): Promise<void> => {
      await notifyDurableAgentEvent(transaction, { kind: 'session', sessionId: event.sessionId });
      // The summary is what the owner's notifications name. A run writes it
      // outside the owner transactions that wake them otherwise.
      if (event.type === AGENT_SESSION_LIFECYCLE.sessionUpdated) {
        const { rows } = await transaction.query<{ owner_id: string }>(
          'SELECT owner_id FROM agent_sessions WHERE id = $1',
          [event.sessionId],
        );
        const ownerId = rows[0]?.owner_id;
        if (ownerId)
          await notifyDurableAgentEvent(transaction, { kind: 'owner-resources', ownerId });
      }
    },
    onOwnerEventAppended: (transaction, event): Promise<void> =>
      notifyDurableAgentEvent(transaction, { kind: 'owner', ownerId: event.ownerId }),
    onCancelRequested: (transaction, sessionId): Promise<void> =>
      notifyDurableAgentEvent(transaction, { kind: 'session', sessionId }),
  });
  return store;
}

async function createAgentSessionStore(connectionString: string): Promise<PgAgentSessionStore> {
  const { pool } = await getServerPersistenceProvider(connectionString);
  await withSchemaBootstrapLock(pool as unknown as ConnectableQueryable, ensureAgentSessionSchema);
  return sessionStore(pool, nodePostgresTransaction(pool));
}

/**
 * The session store on the connection of a transaction that is already open:
 * its writes commit or roll back with that transaction. The schema must exist
 * (`getAgentSessionStore`).
 */
export function agentSessionStoreIn(transaction: Queryable): PgAgentSessionStore {
  return sessionStore(transaction, (body) => body(transaction));
}

/**
 * Keep a checked-out connection through claim admission and late-claim cleanup.
 * pool.end() waits for this connection; cleanup never needs to borrow from an
 * already ending pool. The callback hands normal work off without awaiting it.
 */
export async function withAgentSessionClaim<T>(
  operation: (store: PgAgentSessionStore) => Promise<T>,
): Promise<T> {
  await getAgentSessionStore();
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const client = await pool.connect();
  try {
    return await operation(sessionStore(client, (body) => transactionOn(client, body)));
  } finally {
    client.release();
  }
}

/**
 * Return the process-wide agent-session store, initializing its schema lazily.
 * Failed initialization is cleared so a later request can retry after the
 * database becomes available.
 */
export function getAgentSessionStore(): Promise<PgAgentSessionStore> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    return Promise.reject(new Error('Agent runtime requires DATABASE_URL'));
  }
  if (storeState.storePromise && storeState.connectionString === connectionString) {
    return storeState.storePromise;
  }

  storeState.connectionString = connectionString;
  const initialization = createAgentSessionStore(connectionString).catch((error) => {
    if (storeState.storePromise === initialization) {
      storeState.storePromise = undefined;
      storeState.connectionString = undefined;
    }
    throw error;
  });
  storeState.storePromise = initialization;
  return initialization;
}
