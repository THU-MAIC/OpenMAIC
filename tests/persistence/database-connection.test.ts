import { connect } from 'node:net';

import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  databaseConnected,
  isDatabaseConnectionError,
  survivingPool,
} from '@/lib/persistence/database-connection';

import { closedPort } from '../helpers/loopback-servers';

const rejection = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe('a lost database connection', () => {
  let logged: ReturnType<typeof vi.spyOn>;
  let restored: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    restored = vi.spyOn(console, 'log').mockImplementation(() => {});
    databaseConnected();
    restored.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is logged once until there is a connection again', async () => {
    const pool = survivingPool(
      new Pool({ connectionString: `postgres://u:p@127.0.0.1:${await closedPort()}/db` }),
    );
    try {
      const errors = [
        await rejection(pool.query('SELECT 1')),
        await rejection(pool.connect()),
        await rejection(pool.query('SELECT 1')),
      ];
      expect(errors.map(isDatabaseConnectionError)).toEqual([true, true, true]);
      expect(logged).toHaveBeenCalledTimes(1);
      databaseConnected();
      databaseConnected();
      expect(restored).toHaveBeenCalledTimes(1);
      await rejection(pool.query('SELECT 1'));
      expect(logged).toHaveBeenCalledTimes(2);
    } finally {
      await pool.end();
    }
  });

  it('is not the same failure of another server', async () => {
    const port = await closedPort();
    const refused = await new Promise<Error>((resolve) =>
      connect(port, '127.0.0.1').on('error', resolve),
    );
    expect((refused as NodeJS.ErrnoException).code).toBe('ECONNREFUSED');
    expect(isDatabaseConnectionError(refused)).toBe(false);
    expect(isDatabaseConnectionError(new Error('fetch failed', { cause: refused }))).toBe(false);
  });

  it('is known by what the server or pg says, also as the cause of another error', () => {
    const shutdown = Object.assign(new Error('terminating connection'), {
      severity: 'FATAL',
      code: '57P01',
    });
    const constraint = Object.assign(new Error('duplicate key'), {
      severity: 'ERROR',
      code: '23505',
    });
    expect(isDatabaseConnectionError(shutdown)).toBe(true);
    expect(isDatabaseConnectionError(new Error('step failed', { cause: shutdown }))).toBe(true);
    expect(isDatabaseConnectionError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isDatabaseConnectionError(constraint)).toBe(false);
    expect(isDatabaseConnectionError(new Error('unexpected'))).toBe(false);
  });

  it('is not a pool with every connection in use', async () => {
    const pool = new Pool();
    pool.connect = () => Promise.reject(new Error('timeout exceeded when trying to connect'));
    survivingPool(pool);
    expect(isDatabaseConnectionError(await rejection(pool.connect()))).toBe(false);
    expect(logged).not.toHaveBeenCalled();
    await pool.end();
  });
});
