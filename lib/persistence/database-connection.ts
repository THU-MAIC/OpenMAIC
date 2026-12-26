/**
 * What this process does when PostgreSQL goes away (a restart, a failover, a
 * proxy that cuts connections): it stays up, says so once, and connects again.
 *
 * `pg` reports a lost connection as an `error` event on the pool while the
 * connection is idle, and on the client while it is checked out. An `error`
 * event nobody listens to ends the process, so every pool that lives as long
 * as the process goes through {@link survivingPool}. The pool drops the lost
 * connection by itself and opens a new one for the next query.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { Pool, PoolClient } from 'pg';

import { createLogger } from '@/lib/logger';

const log = createLogger('Database');

interface ConnectionState {
  /** When the connection was lost, until one is made again. */
  lostAt?: number;
  /** Failures to connect and socket errors: by their code alone they could be any other server's. */
  failures: WeakSet<object>;
  /** Clients whose connection is gone. */
  lostClients: WeakSet<object>;
  /** The connections whose locks the work under way relies on. */
  locks: AsyncLocalStorage<LockHolder>;
}

interface LockHolder {
  /** Undefined once the work is over. */
  client?: object;
  outer?: LockHolder;
}

const STATE_KEY = Symbol.for('openmaic.database.connection');
const globalState = globalThis as typeof globalThis & { [STATE_KEY]?: ConnectionState };
const state = (globalState[STATE_KEY] ??= {
  failures: new WeakSet(),
  lostClients: new WeakSet(),
  locks: new AsyncLocalStorage(),
});

/** A connection was lost or refused. Logged once, until {@link databaseConnected}. */
export function databaseConnectionLost(error: unknown): void {
  if (error && typeof error === 'object') state.failures.add(error);
  if (state.lostAt !== undefined) return;
  state.lostAt = Date.now();
  log.error('No connection to the database; trying again until there is one', error);
}

/** A connection was made. */
export function databaseConnected(): void {
  if (state.lostAt === undefined) return;
  const seconds = Math.round((Date.now() - state.lostAt) / 1000);
  state.lostAt = undefined;
  log.info(`Connected to the database again after ${seconds} s`);
}

/** Admin shutdown, crash shutdown, starting up or shutting down; and connection exceptions. */
const CONNECTION_SQLSTATE = /^(57P0[123]|08...)$/;
/** What `pg` says of a query on a connection that is gone; it gives these no code. */
const CONNECTION_MESSAGE =
  /^Connection terminated|^Client (has encountered a connection error|was closed) and is not queryable$/;

/**
 * Whether `error`, or what caused it, is the loss of the database connection:
 * already logged, and over once the database is back. The same failure of
 * another server (a model provider that refuses connections) is not.
 */
export function isDatabaseConnectionError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current = error;
  while (current && typeof current === 'object' && !visited.has(current)) {
    if (state.failures.has(current)) return true;
    const { code, severity, message, cause } = current as Record<string, unknown>;
    if (severity !== undefined && CONNECTION_SQLSTATE.test(String(code))) return true;
    if (current instanceof Error && CONNECTION_MESSAGE.test(String(message))) return true;
    visited.add(current);
    current = cause;
  }
  return false;
}

/**
 * Do `work` under a session lock that `client` holds. PostgreSQL gives the lock
 * to someone else once that connection is gone, so from then on `work` gets no
 * connection from a {@link survivingPool}: it fails at its next query instead
 * of writing over what the new holder did.
 */
export async function underLockOf<T>(client: object, work: () => Promise<T>): Promise<T> {
  const holder: LockHolder = { client, outer: state.locks.getStore() };
  try {
    return await state.locks.run(holder, work);
  } finally {
    // What the work started and left running relies on the lock no longer.
    holder.client = undefined;
  }
}

function lostLock(inner: LockHolder | undefined): Error | undefined {
  for (let holder = inner; holder; holder = holder.outer) {
    if (holder.client && state.lostClients.has(holder.client)) {
      return new Error('Connection terminated while it held the lock of this operation');
    }
  }
  return undefined;
}

/** `pool`, whose lost connections are reported here instead of ending the process. */
export function survivingPool(pool: Pool): Pool {
  pool.on('error', databaseConnectionLost);
  pool.on('connect', (client) => {
    databaseConnected();
    // Also while it is checked out, when the pool does not listen.
    client.on('error', (error) => {
      state.lostClients.add(client);
      databaseConnectionLost(error);
    });
  });
  const failed = (error: unknown) => {
    if (pool.ending) return;
    // Every connection is in use, unless the database is known to be gone.
    const busy = error instanceof Error && error.message.startsWith('timeout exceeded');
    if (!busy || state.lostAt !== undefined) databaseConnectionLost(error);
  };
  // `query` connects through this as well.
  const connect = pool.connect.bind(pool) as {
    (): Promise<PoolClient>;
    (callback: ConnectCallback): void;
  };
  pool.connect = ((callback?: ConnectCallback) => {
    // Read here: a caller that waits in line is called back from someone else's context.
    const holder = state.locks.getStore();
    if (callback) {
      return connect((error, client, release) => {
        if (error) failed(error);
        const refusal = error ? undefined : lostLock(holder);
        if (refusal) {
          release();
          return callback(refusal, undefined, () => {});
        }
        callback(error, client, release);
      });
    }
    return connect().then(
      (client) => {
        const refusal = lostLock(holder);
        if (!refusal) return client;
        client.release();
        throw refusal;
      },
      (error: unknown) => {
        failed(error);
        throw error;
      },
    );
  }) as Pool['connect'];
  return pool;
}

type ConnectCallback = (
  error: Error | undefined,
  client: PoolClient | undefined,
  release: (release?: unknown) => void,
) => void;
